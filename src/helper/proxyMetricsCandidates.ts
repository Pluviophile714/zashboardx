import { isGroupProxy } from '../../packages/metrics-helper/src/proxyMonitoring.ts'

type MetricsProxy = { all?: string[]; type: string }

export const canStoreProxyMetrics = (
  name: string,
  proxies: Record<string, MetricsProxy>,
  healthCheckedSmartGroups: ReadonlySet<string>,
) => !isGroupProxy(proxies[name]) || healthCheckedSmartGroups.has(name)

export const getProxyMetricsCandidateNames = (
  proxies: Record<string, MetricsProxy>,
  name: string,
  smartOutbound: string,
  resolvedName: string,
  healthCheckedSmartGroups: ReadonlySet<string>,
) =>
  [...new Set([name, smartOutbound, resolvedName])].filter(
    (candidate) => candidate && canStoreProxyMetrics(candidate, proxies, healthCheckedSmartGroups),
  )
