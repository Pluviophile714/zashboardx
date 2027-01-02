type ProxyEntry = { type?: string; all?: readonly string[] }

const healthCheckTypes = new Set(['fallback', 'urltest', 'loadbalance', 'smart'])

export const normalizeProxyType = (type?: string) => type?.replace(/[\s-]/g, '').toLowerCase()

export const isLockableAutoProxyGroup = (type?: string) => {
  const normalized = normalizeProxyType(type)
  return normalized === 'fallback' || normalized === 'smart' || normalized === 'urltest'
}

export const isSmartProxy = (proxy?: ProxyEntry) => normalizeProxyType(proxy?.type) === 'smart'

export const isGroupProxy = (proxy?: ProxyEntry) => {
  const type = normalizeProxyType(proxy?.type)
  return (
    Array.isArray(proxy?.all) ||
    type === 'selector' ||
    (type !== undefined && healthCheckTypes.has(type))
  )
}

export const getHealthCheckedSmartGroups = (proxies: Record<string, ProxyEntry>) => {
  const groups = new Set<string>()
  for (const [parent, proxy] of Object.entries(proxies)) {
    const type = normalizeProxyType(proxy.type)
    if (!type || !healthCheckTypes.has(type) || !Array.isArray(proxy.all)) continue
    for (const member of proxy.all) {
      if (member !== parent && Object.hasOwn(proxies, member) && isSmartProxy(proxies[member])) {
        groups.add(member)
      }
    }
  }
  return groups
}

export const isIpv6ProbeUrl = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase().includes('ipv6')
  } catch {
    return false
  }
}
