import { can } from '@/assembly/backend'
import { useStorage } from '@/composables/use-storage'
import { NOT_CONNECTED, PROXY_TYPE, TEST_URL } from '@/constant'
import { groupTestUrls, independentLatencyTest, speedtestUrl } from '@/store/settings'
import type { Proxy, ProxyProvider } from '@/types'
import { computed, effectScope, ref, toValue, type ComputedRef, type MaybeRefOrGetter } from 'vue'

import {
  getHealthCheckedSmartGroups,
  isIpv6ProbeUrl,
} from '../../../packages/metrics-helper/src/proxyMonitoring.ts'

export const proxyGroupList = ref<string[]>([])
export const proxyMap = ref<Record<string, Proxy>>({})
export const healthCheckedSmartGroups = computed(() => getHealthCheckedSmartGroups(proxyMap.value))
export const IPv6Map = useStorage<Record<string, boolean>>('cache/ipv6-map', {})
export const proxyProviederList = ref<ProxyProvider[]>([])
const providerProxiesByName = computed(() => {
  const proxies = new Map<string, { node: Proxy; provider: ProxyProvider }[]>()
  for (const provider of proxyProviederList.value) {
    for (const node of provider.proxies) {
      const entries = proxies.get(node.name) ?? []
      entries.push({ node, provider })
      proxies.set(node.name, entries)
    }
  }
  return proxies
})

export type LatencyMap = Map<string, number>

export const speedtestUrlWithDefault = computed(() => {
  return speedtestUrl.value || TEST_URL
})

const getConfiguredTestUrl = (groupName: string) => {
  const groupTestUrl = groupTestUrls.value.find((item) => item.name === groupName)

  if (groupTestUrl) {
    return groupTestUrl.url
  }

  const proxyNode =
    proxyMap.value[groupName] || proxyProviederList.value.find((p) => p.name === groupName)

  return proxyNode?.testUrl
}

export const getTestUrl = (groupName?: string) =>
  (groupName && independentLatencyTest.value && getConfiguredTestUrl(groupName)) ||
  speedtestUrlWithDefault.value

export const getLatencyFromHistory = (history?: Proxy['history']) => {
  return history?.at(-1)?.delay ?? NOT_CONNECTED
}

export const getIndependentTestUrl = (groupName?: string) => {
  if (!groupName || !independentLatencyTest.value || !can('independentLatency')) return

  const configuredUrl = getConfiguredTestUrl(groupName)
  return { url: configuredUrl || speedtestUrlWithDefault.value, strict: Boolean(configuredUrl) }
}

const latencyMapCache = new Map<string, ComputedRef<LatencyMap>>()

export const getSelectedProxyPath = (name: string) => {
  const path: Proxy[] = []
  const seen = new Set<string>()
  while (name && !seen.has(name) && Object.hasOwn(proxyMap.value, name)) {
    seen.add(name)
    const proxy = proxyMap.value[name]
    path.push(proxy)
    name = proxy.now
  }
  return path
}

type TestUrl = ReturnType<typeof getIndependentTestUrl>

export const filterIPv6History = (
  history: Proxy['history'] | undefined,
  ...proxies: (Proxy | undefined)[]
) => {
  const ipv6Samples = new Set<string>()
  const normalSamples = new Set<string>()
  const identity = ({ time, delay }: Proxy['history'][number]) =>
    JSON.stringify([Date.parse(time), delay])
  for (const proxy of proxies) {
    for (const [url, bucket] of Object.entries(proxy?.extra ?? {})) {
      const samples = isIpv6ProbeUrl(url) ? ipv6Samples : normalSamples
      for (const item of bucket.history ?? []) samples.add(identity(item))
    }
  }
  if (!ipv6Samples.size) return history
  return history?.filter((item) => {
    const key = identity(item)
    return !ipv6Samples.has(key) || normalSamples.has(key)
  })
}

const readHistory = (proxyName: string, testUrl: TestUrl) => {
  const path = getSelectedProxyPath(proxyName)
  const selected = path.at(-1)
  if (!selected) return

  const providerEntries = Array.isArray(selected.all)
    ? undefined
    : providerProxiesByName.value.get(selected.name)
  const providerName = selected['provider-name']
  const provider = providerName
    ? providerEntries?.find(({ provider }) => provider.name === providerName)
    : providerEntries?.at(-1)
  const providerNode = provider?.node

  if (testUrl) {
    const readProxyBucket = (proxy: Proxy, url: string) => {
      const history = proxy.extra?.[url]?.history
      if (history?.length) return { name: proxy.name, url, history }
    }

    const readBucket = (url: string) => {
      const leaf =
        readProxyBucket(selected, url) ?? (providerNode && readProxyBucket(providerNode, url))
      if (leaf) return leaf

      for (let index = path.length - 2; index >= 0; index--) {
        const bucket = readProxyBucket(path[index], url)
        if (bucket) return bucket
      }
    }

    // An explicit independent probe can record a result on the tested group itself.
    const own = testUrl.strict ? readProxyBucket(path[0], testUrl.url) : undefined
    const exact = own ?? readBucket(testUrl.url)
    if (exact) return exact

    const healthCheckUrls = new Set(path.flatMap(({ testUrl }) => (testUrl ? [testUrl] : [])))
    if (provider?.provider.testUrl) healthCheckUrls.add(provider.provider.testUrl)
    const selectedUrls = new Set(
      [...Object.entries(selected.extra ?? {}), ...Object.entries(providerNode?.extra ?? {})]
        .filter(([url, bucket]) => !isIpv6ProbeUrl(url) && bucket.history?.length)
        .map(([url]) => url),
    )

    if (testUrl.strict) {
      // Older responses only expose history. Keep it when there is no conflicting URL.
      if (selectedUrls.size || [...healthCheckUrls].some((url) => url !== testUrl.url)) {
        return
      }
    } else {
      // An unconfigured Selector has no health-check URL of its own.
      for (const url of healthCheckUrls) {
        if (url === testUrl.url) continue
        const history = readBucket(url)
        if (history) return history
      }
      if (!healthCheckUrls.size && selectedUrls.size === 1) {
        const [url] = selectedUrls
        return readBucket(url)
      }
    }
  }

  const history = selected.history?.length
    ? selected.history
    : (providerNode?.history ?? selected.history)
  return {
    name: selected.name,
    url: '',
    history: filterIPv6History(history, selected, providerNode),
  }
}

const latencyScope = effectScope(true)

const getLatencyMap = (testUrl: TestUrl) => {
  const key = testUrl ? JSON.stringify(testUrl) : ''
  let latencyMap = latencyMapCache.get(key)

  if (!latencyMap) {
    latencyMap = latencyScope.run(() =>
      computed(() => {
        const result: LatencyMap = new Map()

        for (const name of Object.keys(proxyMap.value)) {
          result.set(name, getLatencyFromHistory(readHistory(name, testUrl)?.history))
        }

        return result
      }),
    )!
    latencyMapCache.set(key, latencyMap)
  }

  return latencyMap
}

export const latencyMapOf = (groupName?: MaybeRefOrGetter<string | undefined>) =>
  computed(() => getLatencyMap(getIndependentTestUrl(toValue(groupName))).value)

export const getLatencyByName = (proxyName: string, groupName?: string) => {
  return getLatencyMap(getIndependentTestUrl(groupName)).value.get(proxyName) ?? NOT_CONNECTED
}

export const getProbeHistory = (proxyName: string, groupName?: string) =>
  readHistory(proxyName, getIndependentTestUrl(groupName))

export const getLatestProbeDelay = (proxyName: string, groupName?: string) =>
  getProbeHistory(proxyName, groupName)?.history?.at(-1)?.delay

export const getHistoryByName = (proxyName: string, groupName?: string) =>
  getProbeHistory(proxyName, groupName)?.history ?? []

export const recordProxyLatency = (
  name: string,
  delay: number,
  time: string,
  url: string,
  groupName?: string,
  targetName?: string,
) => {
  const independent = getIndependentTestUrl(groupName)
  const proxy = proxyMap.value[targetName ?? (independent ? name : getNowProxyNodeName(name))]
  if (!proxy) return

  const history = independent
    ? ((proxy.extra ??= {})[url] ??= { history: [], alive: true }).history
    : (proxy.history ??= [])
  const timestamp = Date.parse(time)
  if (history.some((item) => Date.parse(item.time) === timestamp && item.delay === delay)) return
  const previous = history.at(-1)
  history.push({ time, delay })
  if (previous && Date.parse(previous.time) > timestamp) {
    history.sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
  }
  if (independent) proxy.extra[url].alive = getLatencyFromHistory(history) > NOT_CONNECTED
}

export const getIPv6ByName = (proxyName: string) => {
  return IPv6Map.value[getNowProxyNodeName(proxyName)]
}

export const getNowProxyNodeName = (name: string) => getSelectedProxyPath(name).at(-1)?.name ?? name

export const getProxyGroupChains = (name: string) => {
  let proxyNode = proxyMap.value[name]

  if (!proxyNode) {
    return []
  }

  const result = [name]
  const visited = new Set(result)

  while (
    proxyNode.now &&
    !visited.has(proxyNode.now) &&
    proxyGroupList.value.includes(proxyNode.now)
  ) {
    visited.add(proxyNode.now)
    result.push(proxyNode.now)
    proxyNode = proxyMap.value[proxyNode.now]
  }
  return result
}

export const hasSmartGroup = computed(() => {
  return Object.values(proxyMap.value).some(
    (proxy) => proxy.type.toLowerCase() === PROXY_TYPE.Smart,
  )
})

const untestableProxyTypes = new Set([PROXY_TYPE.Reject, PROXY_TYPE.RejectDrop, PROXY_TYPE.Block])

const untrackedProxyTypes = new Set([
  ...untestableProxyTypes,
  PROXY_TYPE.Direct,
  PROXY_TYPE.Compatible,
  PROXY_TYPE.Pass,
  PROXY_TYPE.PassRule,
  PROXY_TYPE.Rematch,
  PROXY_TYPE.Dns,
])

const isTrackedProxyType = (type: string) =>
  !untrackedProxyTypes.has(type.replace(/[\s-]/g, '').toLowerCase() as PROXY_TYPE)

export const isProxyAvailabilityTracked = (name: string) => {
  const proxy = proxyMap.value[name]
  if (!isTrackedProxyType(proxy?.type ?? name)) return false
  if (!proxy?.now) return true

  const selected = getSelectedProxyPath(name).at(-1) ?? proxy
  if (!isTrackedProxyType(selected.type)) return false
  // Some responses name a built-in outbound without including its entry in /proxies.
  return (
    !selected.now || Object.hasOwn(proxyMap.value, selected.now) || isTrackedProxyType(selected.now)
  )
}

export const isLatencyTestable = (name: string) => {
  const type = proxyMap.value[name]?.type.toLowerCase() as PROXY_TYPE | undefined

  return !type || !untestableProxyTypes.has(type)
}

export const getProviderNameByProxy = (proxyName: string) => {
  const hinted = proxyMap.value[proxyName]?.['provider-name']

  if (hinted) {
    return proxyProviederList.value.some((provider) => provider.name === hinted) ? hinted : ''
  }

  return (
    proxyProviederList.value.find((provider) =>
      provider.proxies.some((proxy) => proxy.name === proxyName),
    )?.name ?? ''
  )
}
