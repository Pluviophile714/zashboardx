type MetricsProxy = { all?: string[]; type: string }

export const isNonSmartMetricsGroup = (proxy?: MetricsProxy) =>
  Array.isArray(proxy?.all) && proxy.type.replace(/[\s-]/g, '').toLowerCase() !== 'smart'

export const getProxyMetricsCandidateNames = (
  proxies: Record<string, MetricsProxy>,
  name: string,
  smartOutbound: string,
  resolvedName: string,
) =>
  [...new Set([name, smartOutbound, resolvedName])].filter((candidate) => {
    if (!candidate) return false

    // Old helper versions stored non-Smart group history under the group name.
    return !isNonSmartMetricsGroup(proxies[candidate])
  })
