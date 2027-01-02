import { isGroupProxy, isSmartProxy } from '../../packages/metrics-helper/src/proxyMonitoring.ts'

type ProxyEntry = { type: string; now?: string; fixed?: string; all?: string[] }

export const resolveSmartFallbackSource = (
  name: string,
  proxies: Record<string, ProxyEntry>,
  hasOwnSamples: (name: string) => boolean,
  getActiveOutbound: (name: string) => string,
  getRecommendedMember: (name: string) => string,
  hasNodeSamples: (name: string) => boolean,
) => {
  const visited = new Set<string>()
  let smart = name
  while (smart && Object.hasOwn(proxies, smart) && !isSmartProxy(proxies[smart])) {
    if (visited.has(smart)) return
    visited.add(smart)
    smart = proxies[smart].now ?? ''
  }
  if (!Object.hasOwn(proxies, smart) || !isSmartProxy(proxies[smart]) || hasOwnSamples(smart))
    return

  const walk = (node: string, path: ReadonlySet<string>): string | undefined => {
    if (!node || path.has(node) || !Object.hasOwn(proxies, node)) return
    const proxy = proxies[node]
    if (!isGroupProxy(proxy)) return hasNodeSamples(node) ? node : undefined

    const nextPath = new Set(path).add(node)
    if (isSmartProxy(proxy)) {
      if (proxy.fixed) return walk(proxy.fixed, nextPath)
      const active = walk(getActiveOutbound(node), nextPath)
      if (active) return active
      const member = getRecommendedMember(node)
      if (proxy.all?.includes(member)) {
        const recommended = walk(member, nextPath)
        if (recommended) return recommended
      }
    }
    return walk(proxy.now ?? '', nextPath)
  }

  const smartPath = new Set(visited).add(smart)
  const fixed = proxies[smart].fixed
  if (fixed) {
    const leaf = walk(fixed, smartPath)
    return leaf ? { name: leaf, source: 'fixed' as const } : undefined
  }
  const active = walk(getActiveOutbound(smart), smartPath)
  if (active) return { name: active, source: 'active' as const }
  const recommended = walk(smart, visited)
  if (recommended) return { name: recommended, source: 'recommended' as const }
}
