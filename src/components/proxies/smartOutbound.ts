import { activeConnections } from '@/assembly/connections'
import { getNowProxyNodeName, proxyMap } from '@/assembly/proxies'
import { smartOrderMap, smartWeightsMap } from '@/assembly/proxies/smart'
import { getLatestProbeDelay } from '@/assembly/proxies/state'
import { NOT_CONNECTED, PROXY_TYPE } from '@/constant'
import { getConnectionChains, getConnectionStart } from '@/helper'
import { getProxyMetricsCandidateNames } from '@/helper/proxyMetricsCandidates'
import { resolveSmartFallbackSource } from '@/helper/smartLatencyFallback'
import { getLatestProxyMetricsSample, proxyMetricsMap } from '@/store/proxyMetrics'

export const getTopSmartNode = (groupName: string) => {
  const group = proxyMap.value[groupName]

  if (group?.type.toLowerCase() !== PROXY_TYPE.Smart) return ''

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

  if (group?.type.toLowerCase() !== PROXY_TYPE.Smart) return ''

  return getActiveConnectionOutbound(groupName) || getTopSmartNode(groupName)
}

export const getSmartFallbackSource = (name: string) =>
  resolveSmartFallbackSource(
    name,
    proxyMap.value,
    (groupName) => {
      const group = proxyMap.value[groupName]
      return Boolean(
        proxyMetricsMap.value[groupName]?.sampleCount ||
        group.history?.length ||
        Object.values(group.extra ?? {}).some(({ history }) => history?.length),
      )
    },
    getActiveConnectionOutbound,
    getTopSmartNode,
    (nodeName) =>
      Boolean(proxyMetricsMap.value[nodeName]?.sampleCount) ||
      getLatestProbeDelay(nodeName) !== undefined,
  )

export const getSmartFallbackDelay = (name: string) => {
  const latest = getLatestProxyMetricsSample(name)
  if (latest) return latest.success ? (latest.delay ?? NOT_CONNECTED) : NOT_CONNECTED
  if (proxyMetricsMap.value[name]?.sampleCount) return NOT_CONNECTED
  return getLatestProbeDelay(name)
}

export const getProxyGroupMetricsLatency = (name: string) => {
  const smartSource = getSmartFallbackSource(name)
  const resolvedName = getNowProxyNodeName(name)
  const smartOutbound = getSmartOutbound(resolvedName || name) || getSmartOutbound(name)
  const candidates = smartSource
    ? [smartSource.name]
    : getProxyMetricsCandidateNames(proxyMap.value, name, smartOutbound, resolvedName)
  const sourceName =
    candidates.find((candidate) => proxyMetricsMap.value[candidate]) ?? candidates[0]

  if (!sourceName) return undefined

  const latest = getLatestProxyMetricsSample(sourceName)
  if (latest) return latest.success ? (latest.delay ?? NOT_CONNECTED) : NOT_CONNECTED

  const metrics = proxyMetricsMap.value[sourceName]
  if (!metrics) return undefined

  return metrics.sampleCount ? (metrics.lastDelay ?? NOT_CONNECTED) : undefined
}
