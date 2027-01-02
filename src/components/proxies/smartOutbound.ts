import { activeConnections } from '@/assembly/connections'
import { smartOrderMap, smartWeightsMap } from '@/assembly/proxies/smart'
import {
  filterIPv6History,
  getIndependentTestUrl,
  getNowProxyNodeName,
  getProbeHistory,
  getSelectedProxyPath,
  healthCheckedSmartGroups,
  isProxyAvailabilityTracked,
  proxyMap,
} from '@/assembly/proxies/state'
import { NOT_CONNECTED } from '@/constant'
import { getConnectionChains, getConnectionStart } from '@/helper'
import { getProxyMetricsCandidateNames } from '@/helper/proxyMetricsCandidates'
import { resolveSmartFallbackSource } from '@/helper/smartLatencyFallback'
import {
  getLatestProxyMetricsSample,
  proxyMetricsAvailable,
  proxyMetricsMap,
} from '@/store/proxyMetrics'
import { isSmartProxy } from '../../../packages/metrics-helper/src/proxyMonitoring.ts'

export const getTopSmartNode = (groupName: string) => {
  const group = proxyMap.value[groupName]

  if (!isSmartProxy(group)) return ''

  const order = smartOrderMap.value[groupName]

  if (order) {
    const entries = Object.entries(order)

    if (entries.length) {
      entries.sort((a, b) => a[1] - b[1])
      return entries[0][0]
    }
  }

  const weights = smartWeightsMap.value[groupName]

  if (!weights) return ''

  const entries = Object.entries(weights)

  if (!entries.length) return ''

  entries.sort((a, b) => Number(b[1]) - Number(a[1]))
  return entries[0][0]
}

export const getActiveConnectionOutbound = (groupName: string) => {
  const connections = activeConnections.value
    .filter((connection) => {
      const chains = getConnectionChains(connection)

      return chains.includes(groupName) && chains[0]
    })
    .sort((a, b) => {
      const speedDiff = b.downloadSpeed + b.uploadSpeed - (a.downloadSpeed + a.uploadSpeed)

      if (speedDiff) return speedDiff

      return Number(getConnectionStart(b)) - Number(getConnectionStart(a))
    })

  const chains = connections[0] ? getConnectionChains(connections[0]) : []

  return chains[0] ?? ''
}

export const getSmartOutbound = (groupName: string) => {
  const group = proxyMap.value[groupName]

  if (!isSmartProxy(group)) return ''

  if (group.fixed) return getSmartLeaf(groupName) ?? getNowProxyNodeName(group.fixed)
  return getActiveConnectionOutbound(groupName) || getTopSmartNode(groupName)
}

const getMetricsDelay = (name: string, url?: string) => {
  if (!isProxyAvailabilityTracked(name)) return
  const latest = getLatestProxyMetricsSample(name, url)
  if (latest) return latest.success ? (latest.delay ?? NOT_CONNECTED) : NOT_CONNECTED

  // Summary delays aren't tied to a URL and lastDelay is the last successful probe.
  if (url) return
  const metrics = proxyMetricsMap.value[name]
  if (!metrics?.sampleCount) return
  if (metrics.lastSampleAt && metrics.lastSampleAt === metrics.lastFailureAt) return NOT_CONNECTED
  return metrics.lastDelay ?? NOT_CONNECTED
}

const getScopedDelay = (name: string, groupName?: string) => {
  const testUrl = getIndependentTestUrl(groupName)
  const probe = getProbeHistory(name, groupName)
  const delay =
    probe && isProxyAvailabilityTracked(probe.name) ? probe.history?.at(-1)?.delay : undefined
  return { delay, name: probe?.name, exact: testUrl && probe?.url === testUrl.url }
}

export const getSelectedSmart = (name: string) => getSelectedProxyPath(name).find(isSmartProxy)

export const getUnmonitoredSmart = (name: string) => {
  const smart = getSelectedSmart(name)
  if (smart && !healthCheckedSmartGroups.value.has(smart.name)) return smart
}

export const getSmartLeaf = (name: string) =>
  resolveSmartFallbackSource(
    name,
    proxyMap.value,
    () => false,
    getActiveConnectionOutbound,
    getTopSmartNode,
    isProxyAvailabilityTracked,
  )?.name

export const getSmartFallbackSource = (name: string, groupName?: string) => {
  const testUrl = getIndependentTestUrl(groupName)
  const url = testUrl?.strict ? testUrl.url : undefined
  return resolveSmartFallbackSource(
    name,
    proxyMap.value,
    (smartName) => {
      if (!healthCheckedSmartGroups.value.has(smartName)) return false
      if (getMetricsDelay(smartName) !== undefined) return true
      const group = proxyMap.value[smartName]
      if (filterIPv6History(group.history, group)?.length) return true
      const scoped = getScopedDelay(smartName, groupName)
      return scoped.name === smartName && scoped.delay !== undefined
    },
    getActiveConnectionOutbound,
    getTopSmartNode,
    (nodeName) =>
      isProxyAvailabilityTracked(nodeName) &&
      (getMetricsDelay(nodeName, url) !== undefined ||
        getScopedDelay(nodeName, groupName).delay !== undefined),
  )
}

export const getProxyDisplayLatency = (name: string, groupName?: string) => {
  if (!name || !isProxyAvailabilityTracked(name)) return
  const probe = getScopedDelay(name, groupName)
  const unmonitoredSmart = getUnmonitoredSmart(name)
  const ownUnmonitoredProbe = unmonitoredSmart && probe.name === unmonitoredSmart.name
  if (!unmonitoredSmart && probe.exact && probe.delay !== undefined) return { delay: probe.delay }

  const testUrl = getIndependentTestUrl(groupName)
  const url = testUrl?.strict ? testUrl.url : undefined
  const smartSource = unmonitoredSmart
    ? (getSmartFallbackSource(name) ?? getSmartFallbackSource(name, groupName))
    : getSmartFallbackSource(name, groupName)
  if (smartSource) {
    const fallback = getScopedDelay(smartSource.name, groupName)
    const delay = fallback.exact
      ? fallback.delay
      : (getMetricsDelay(smartSource.name, url) ?? fallback.delay)
    if (delay !== undefined) return { delay, smartSource }
  }

  const path = getSelectedProxyPath(name)
  const smart = getSelectedSmart(name)
  const candidates = getProxyMetricsCandidateNames(
    proxyMap.value,
    smart?.name ?? name,
    '',
    path.at(-1)?.name ?? name,
    healthCheckedSmartGroups.value,
  )
  for (const candidate of candidates) {
    const delay = getMetricsDelay(candidate, url)
    if (delay !== undefined) return { delay }
    if (candidate === smart?.name && !url) {
      const ownDelay =
        probe.name === candidate
          ? probe.delay
          : filterIPv6History(smart.history, smart)?.at(-1)?.delay
      if (ownDelay !== undefined) return { delay: ownDelay }
    }
  }

  if (ownUnmonitoredProbe && (unmonitoredSmart.fixed || proxyMetricsAvailable.value)) return
  return probe.delay === undefined ? undefined : { delay: probe.delay }
}
