// Clash REST/WS 后端的代理「组装逻辑」:从 /proxies、/providers/proxies 拉取并
// 组装视图状态,以及选择/测速等动作。写入门面 index.ts 的共享状态。
import {
  deleteFixedProxyAPI,
  fetchProxiesAPI,
  fetchProxyGroupLatencyAPI,
  fetchProxyLatencyAPI,
  fetchProxyProviderAPI,
  fetchProxyProviderLatencyAPI,
  selectProxyAPI,
} from '@/api/clash'
import type { ProxyMetricsSample } from '@/api/metricsHelper'
import { activeConnections, disconnectById } from '@/assembly/connections'
import {
  getSmartFallbackSource,
  getSmartLeaf,
  getUnmonitoredSmart,
} from '@/components/proxies/smartOutbound'
import { GLOBAL, IPV6_TEST_URL, NOT_CONNECTED, PROXY_TYPE, SPEEDTEST_MODE } from '@/constant'
import { getConnectionChains, isProxyGroup } from '@/helper'
import { showNotification } from '@/helper/notification'
import { isLockableAutoProxyGroup } from '@/helper/proxyGroupBrowse'
import { canStoreProxyMetrics } from '@/helper/proxyMetricsCandidates'
import { saveProxyMetricsProbeSamples } from '@/store/proxyMetrics'
import {
  automaticDisconnection,
  iconReflectList,
  independentLatencyTest,
  IPv6test,
  speedtestMode,
  speedtestTimeout,
} from '@/store/settings'
import type { Proxy } from '@/types'
import pLimit from 'p-limit'
import {
  isIpv6ProbeUrl,
  normalizeProxyType,
} from '../../../packages/metrics-helper/src/proxyMonitoring.ts'
import { initSmartWeights } from './smart'
import {
  getNowProxyNodeName,
  getProviderNameByProxy,
  getTestUrl,
  healthCheckedSmartGroups,
  IPv6Map,
  isProxyAvailabilityTracked,
  proxyGroupList,
  proxyMap,
  proxyProviederList,
  recordProxyLatency,
  speedtestUrlWithDefault,
} from './state'

let latestFetch = 0

export const fetchProxies = async () => {
  const requestId = ++latestFetch

  const [proxyRes, providerRes] = await Promise.all([fetchProxiesAPI(), fetchProxyProviderAPI()])
  const proxyData = proxyRes.data
  const providerData = providerRes.data

  if (latestFetch !== requestId) {
    return
  }

  const sortIndex = proxyData.proxies[GLOBAL]?.all ?? []
  const allProviderProxies: Record<string, Proxy> = {}
  const providers = Object.values(providerData.providers).filter(
    (provider) => provider.name !== 'default' && provider.vehicleType !== 'Compatible',
  )

  for (const provider of providers) {
    for (const proxy of provider.proxies) {
      proxy['provider-name'] ||= provider.name
      allProviderProxies[proxy.name] = proxy
    }
  }

  proxyMap.value = {
    ...allProviderProxies,
    ...proxyData.proxies,
  }
  proxyGroupList.value = Object.values(proxyData.proxies)
    .filter((proxy) => proxy.all?.length && proxy.name !== GLOBAL)
    .sort((prev, next) => {
      const prevIndex = sortIndex.indexOf(prev.name)
      const nextIndex = sortIndex.indexOf(next.name)

      if (prevIndex === -1 && nextIndex === -1) {
        return 0
      }
      if (prevIndex === -1) {
        return 1
      }
      if (nextIndex === -1) {
        return -1
      }
      // 都在 sortIndex 中，按索引排序
      return prevIndex - nextIndex
    })
    .map((proxy) => proxy.name)

  proxyProviederList.value = providers

  const smartGroups: string[] = []

  Object.entries(proxyMap.value).forEach(([name, proxy]) => {
    const iconReflect = iconReflectList.value.find((icon) => icon.name === name)

    if (iconReflect) {
      proxyMap.value[name].icon = iconReflect.icon
    }
    if (IPv6test.value && getIPv6FromExtra(proxy)) {
      IPv6Map.value[name] = true
    }

    if (proxy.type.toLowerCase() === PROXY_TYPE.Smart) {
      smartGroups.push(name)
    }
  })

  if (smartGroups.length > 0) {
    void initSmartWeights(smartGroups)
  }
}

export const handlerProxySelect = async (proxyGroupName: string, proxyName: string) => {
  const proxyGroup = proxyMap.value[proxyGroupName]
  if (!proxyGroup || normalizeProxyType(proxyGroup.type) === PROXY_TYPE.LoadBalance) return
  const locksMember = isLockableAutoProxyGroup(proxyGroup.type)
  const isAlreadySelected = (group?: Proxy) =>
    (locksMember ? group?.fixed : group?.now) === proxyName

  if (isAlreadySelected(proxyGroup)) {
    await fetchProxies()
    const currentGroup = proxyMap.value[proxyGroupName]
    if (!currentGroup || isAlreadySelected(currentGroup)) return
  }

  const previousName = proxyMap.value[proxyGroupName].now
  await selectProxyAPI(proxyGroupName, proxyName)
  if (locksMember) {
    await fetchProxies()
  } else {
    proxyMap.value[proxyGroupName].now = proxyName
  }

  const changedToRequestedMember =
    previousName !== proxyName && proxyMap.value[proxyGroupName]?.now === proxyName
  if (automaticDisconnection.value && (!locksMember || changedToRequestedMember)) {
    activeConnections.value
      .filter((c) => getConnectionChains(c).includes(proxyGroupName))
      .forEach((c) => disconnectById(c.id))
  }
  if (!locksMember) void fetchProxies()
}

// provider 节点走 provider 作用域的 healthcheck 端点,避免节点不在
// 全局 /proxies 映射(或同名冲突)导致测速失败
const fetchNodeLatency = (proxyName: string, url: string, timeout: number) => {
  const providerName = getProviderNameByProxy(proxyName)

  if (providerName) {
    return fetchProxyProviderLatencyAPI(providerName, proxyName, url, timeout)
  }

  return fetchProxyLatencyAPI(proxyName, url, timeout)
}

const getBorrowedTestTarget = (name: string, groupName?: string) => {
  if (!getUnmonitoredSmart(name)) return
  // Use the same leaf as the long-term strip when it already has a source.
  return (
    getSmartFallbackSource(name)?.name ??
    getSmartFallbackSource(name, groupName)?.name ??
    getSmartLeaf(name)
  )
}

const testIPv6 = async (nodeName: string) => {
  try {
    const { data } = await fetchNodeLatency(nodeName, IPV6_TEST_URL, 2000)
    IPv6Map.value[nodeName] = data.delay > NOT_CONNECTED
  } catch {
    IPv6Map.value[nodeName] = false
  }
}

const latencyTestForSingle = async (
  name: string,
  url: string,
  timeout: number,
  groupName?: string,
  checkIPv6 = IPv6test.value,
) => {
  const now = getNowProxyNodeName(name)
  const borrowed = getUnmonitoredSmart(name)
  const nodeName = borrowed
    ? getBorrowedTestTarget(name, groupName)
    : independentLatencyTest.value
      ? name
      : now
  if (!nodeName) return

  if (checkIPv6 && !isIpv6ProbeUrl(url)) {
    await testIPv6(borrowed ? nodeName : now)
  }

  const startedAt = Date.now()
  const delay = await fetchNodeLatency(nodeName, url, timeout)
    .then(({ status, data }) =>
      status === 200 && data.delay > NOT_CONNECTED ? data.delay : NOT_CONNECTED,
    )
    .catch(() => NOT_CONNECTED)

  return { nodeName, delay, startedAt, timestamp: new Date().toISOString() }
}

const toMetricsSample = (
  nodeName: string,
  delay: number,
  testUrl: string,
  timestamp: string,
): ProxyMetricsSample[] => {
  if (
    !Object.hasOwn(proxyMap.value, nodeName) ||
    !isProxyAvailabilityTracked(nodeName) ||
    !canStoreProxyMetrics(nodeName, proxyMap.value, healthCheckedSmartGroups.value) ||
    isIpv6ProbeUrl(testUrl)
  )
    return []

  const success = delay > NOT_CONNECTED
  return [
    {
      nodeName,
      testUrl,
      timestamp,
      success,
      delay: success ? delay : null,
      ...(success ? {} : { errorType: 'frontend_failed' }),
    },
  ]
}

const getMihomoProbeTimestamp = (
  nodeName: string,
  url: string,
  delay: number,
  startedAt: number,
  finishedAt: string,
) => {
  const proxy = proxyMap.value[nodeName]
  const providerName = getProviderNameByProxy(nodeName)
  const provider = proxyProviederList.value.find(({ name }) => name === providerName)
  const providerNode = provider?.proxies.find(({ name }) => name === nodeName)
  const history = providerNode?.extra?.[url]?.history ?? proxy?.extra?.[url]?.history ?? []
  const upperBound = Date.parse(finishedAt)
  for (let index = history.length - 1; index >= 0; index--) {
    const { time, delay: measured } = history[index]
    const timestamp = Date.parse(time)
    if (measured === delay && timestamp >= startedAt && timestamp <= upperBound) {
      return new Date(timestamp).toISOString()
    }
  }
}

type SingleLatencyResult = NonNullable<Awaited<ReturnType<typeof latencyTestForSingle>>>

const recordManualProbe = (result: SingleLatencyResult, url: string, groupName?: string) => {
  const { nodeName, delay, startedAt, timestamp } = result
  const observed = getMihomoProbeTimestamp(nodeName, url, delay, startedAt, timestamp)
  if (!isIpv6ProbeUrl(url))
    recordProxyLatency(nodeName, delay, observed ?? timestamp, url, groupName, nodeName)
  return toMetricsSample(nodeName, delay, url, observed ?? timestamp)
}

const getNameForNotification = (name: string, url: string) => {
  if (independentLatencyTest.value) {
    return `${name}\n@${url}`
  }

  return name
}

export const proxyLatencyTest = async (
  proxyName: string,
  {
    groupName,
    url = getTestUrl(groupName),
    timeout = speedtestTimeout.value,
  }: {
    groupName?: string
    url?: string
    timeout?: number
  } = {},
) => {
  const result = await latencyTestForSingle(proxyName, url, timeout, groupName)
  if (result) {
    await fetchProxies().catch(() => undefined)
    await saveProxyMetricsProbeSamples(recordManualProbe(result, url, groupName))
  }
  if (!result || result.delay === NOT_CONNECTED) {
    showNotification({
      content: 'testFailedTip',
      params: {
        name: getNameForNotification(proxyName, url),
      },
      type: 'alert-error',
    })
  }
}

const TIP_KEY = 'testLatencyOneByOneWithTip'
const limiter = pLimit(5)
const testLatencyOneByOneWithTip = async (
  proxyGroupName: string,
  nodes: string[],
  url = speedtestUrlWithDefault.value,
  groupName?: string,
) => {
  const total = nodes.length
  let testDone = 0
  let testFailed = 0

  const results: SingleLatencyResult[] = []
  await Promise.allSettled(
    nodes.map((name) =>
      limiter(async () => {
        const result = await latencyTestForSingle(
          name,
          url,
          Math.min(2000, speedtestTimeout.value),
          groupName,
        )
        if (!result || result.delay === NOT_CONNECTED) testFailed++
        if (result && !isIpv6ProbeUrl(url)) {
          const { nodeName, delay, timestamp } = result
          recordProxyLatency(name, delay, timestamp, url, groupName, nodeName)
          results.push(result)
        }
        testDone++
        showNotification({
          content: 'testFinishedTip',
          key: TIP_KEY + proxyGroupName,
          params: {
            name: getNameForNotification(proxyGroupName, url),
            total: total.toString(),
            number: testDone.toString(),
          },
          type: 'alert-info',
          timeout: 0,
        })
      }),
    ),
  )
  if (results.length) {
    // Favor the kernel timestamp so the next helper scrape deduplicates the same probe.
    const refreshed = await fetchProxies().then(
      () => true,
      () => false,
    )
    await saveProxyMetricsProbeSamples(
      results.flatMap((result) =>
        refreshed
          ? recordManualProbe(result, url, groupName)
          : toMetricsSample(result.nodeName, result.delay, url, result.timestamp),
      ),
    )
  }
  showNotification({
    content: 'testFinishedResultTip',
    key: TIP_KEY + proxyGroupName,
    params: {
      name: getNameForNotification(proxyGroupName, url),
      total: total.toString(),
      success: `${total - testFailed}`,
      failed: `${testFailed}`,
    },
    type: testFailed ? 'alert-warning' : 'alert-success',
    timeout: 3000,
  })
}

export const proxyGroupLatencyTest = async (proxyGroupName: string) => {
  const proxyNode = proxyMap.value[proxyGroupName]
  const unlocksGroup = Boolean(proxyNode.fixed) && isLockableAutoProxyGroup(proxyNode.type)
  if (unlocksGroup) {
    await deleteFixedProxyAPI(proxyGroupName)
    await fetchProxies()
  }

  const all = (proxyNode.all ?? []).filter(isProxyAvailabilityTracked)
  const url = getTestUrl(proxyGroupName)

  if (
    speedtestMode.value === SPEEDTEST_MODE.DASHBOARD &&
    [PROXY_TYPE.Selector, PROXY_TYPE.LoadBalance, PROXY_TYPE.Smart].includes(
      normalizeProxyType(proxyNode.type) as PROXY_TYPE,
    )
  ) {
    return testLatencyOneByOneWithTip(proxyGroupName, all, url, proxyGroupName)
  }

  const timeout = Math.max(5000, speedtestTimeout.value)

  const borrowedTargets = new Map<string, string>()
  const ipv6Targets = new Set<string>()
  let hasBorrowedGroup = false
  for (const name of all) {
    if (getUnmonitoredSmart(name)) {
      hasBorrowedGroup = true
      const leaf = getBorrowedTestTarget(name, proxyGroupName)
      if (leaf) {
        borrowedTargets.set(name, leaf)
        ipv6Targets.add(leaf)
      }
    } else {
      ipv6Targets.add(getNowProxyNodeName(name))
    }
  }

  if (IPv6test.value && !isIpv6ProbeUrl(url)) {
    if (hasBorrowedGroup) {
      await Promise.all([...ipv6Targets].map((name) => limiter(() => testIPv6(name))))
    } else {
      const results = await fetchProxyGroupLatencyAPI(
        proxyGroupName,
        IPV6_TEST_URL,
        timeout,
        unlocksGroup || undefined,
      ).then(
        ({ data }) => data,
        () => ({}) as Record<string, number>,
      )
      for (const name of all)
        IPv6Map.value[getNowProxyNodeName(name)] = results[name] > NOT_CONNECTED
    }
  }
  const startedAt = Date.now()
  // An explicit unlock has already run. Leave any pin set during this test alone.
  const { data: latencyResult } = await fetchProxyGroupLatencyAPI(
    proxyGroupName,
    url,
    timeout,
    unlocksGroup || undefined,
  )
  const timestamp = new Date().toISOString()

  // The kernel reports results under the names it tested. Probe borrowed leaves explicitly
  // where the group result only describes the Smart wrapper.
  const leafResults = await Promise.all(
    [...new Set(borrowedTargets.values())]
      .filter((name) => !Object.hasOwn(latencyResult, name))
      .map((name) =>
        limiter(() => latencyTestForSingle(name, url, timeout, proxyGroupName, false)),
      ),
  )
  await fetchProxies().catch(() => undefined)
  const samples = Object.entries(latencyResult).flatMap(([name, delay]) =>
    toMetricsSample(
      name,
      delay,
      url,
      getMihomoProbeTimestamp(name, url, delay, startedAt, timestamp) ?? timestamp,
    ),
  )
  for (const result of leafResults) {
    if (!result) continue
    const { nodeName, delay } = result
    latencyResult[nodeName] = delay
    samples.push(...recordManualProbe(result, url, proxyGroupName))
  }
  await saveProxyMetricsProbeSamples(samples)

  const total = all.length
  const testFailed = all.filter(
    (name) => !(latencyResult[borrowedTargets.get(name) ?? name] > NOT_CONNECTED),
  ).length

  showNotification({
    content: 'testFinishedResultTip',
    key: TIP_KEY + proxyGroupName,
    params: {
      name: getNameForNotification(proxyGroupName, url),
      total: total.toString(),
      success: `${total - testFailed}`,
      failed: `${testFailed}`,
    },
    type: testFailed ? 'alert-warning' : 'alert-success',
    timeout: 3000,
  })
}

export const allProxiesLatencyTest = async () => {
  if (independentLatencyTest.value) {
    const limit = pLimit(3)

    return await Promise.all(
      proxyGroupList.value.map((proxyGroupName) =>
        limit(async () => {
          await proxyGroupLatencyTest(proxyGroupName)
        }),
      ),
    )
  }

  const proxyNode = Object.keys(proxyMap.value).filter((proxy) => !isProxyGroup(proxy))

  return testLatencyOneByOneWithTip('all', proxyNode)
}

const getIPv6FromExtra = (proxy: Proxy) => {
  const ipv6History = proxy.extra?.[IPV6_TEST_URL]?.history

  return (ipv6History?.at(-1)?.delay ?? NOT_CONNECTED) > NOT_CONNECTED
}
