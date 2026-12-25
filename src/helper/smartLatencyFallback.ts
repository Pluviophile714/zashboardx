type ProxyEntry = { type: string; now?: string; all?: string[] }

export const resolveSmartFallbackSource = (
  name: string,
  proxies: Record<string, ProxyEntry>,
  hasOwnSamples: (name: string) => boolean,
  getActiveOutbound: (name: string) => string,
  getRecommendedMember: (name: string) => string,
  hasNodeSamples: (name: string) => boolean,
) => {
  const walk = (start: string, next: (name: string, proxy: ProxyEntry) => string | undefined) => {
    const visited = new Set<string>()
    let current = start
    while (current && !visited.has(current) && Object.hasOwn(proxies, current)) {
      visited.add(current)
      const following = next(current, proxies[current])
      if (!following) return current
      current = following
    }
    return ''
  }

  const isSmart = (proxy?: ProxyEntry) => proxy?.type.toLowerCase() === 'smart'
  const smart = walk(name, (_, proxy) => (isSmart(proxy) ? undefined : proxy.now))
  if (!smart || !isSmart(proxies[smart]) || hasOwnSamples(smart)) return

  const active = getActiveOutbound(smart)
  const isLeaf = (node: string) =>
    Object.hasOwn(proxies, node) && !Array.isArray(proxies[node].all) && !isSmart(proxies[node])

  if (active && isLeaf(active) && hasNodeSamples(active)) {
    return { name: active, source: 'active' as const }
  }

  const recommended = walk(smart, (group, proxy) => {
    if (!isSmart(proxy)) return proxy.now
    const member = getRecommendedMember(group)
    return proxy.all?.includes(member) ? member : undefined
  })
  if (recommended && isLeaf(recommended) && hasNodeSamples(recommended)) {
    return { name: recommended, source: 'recommended' as const }
  }
}
