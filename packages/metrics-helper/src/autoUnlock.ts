import { randomUUID } from 'node:crypto'
import { DEFAULT_PROBE_TEST_URL } from './config.js'
import {
  getLatestNonIpv6Sample,
  isBuiltinProxy,
  type MihomoClient,
  type MihomoProxy,
  type MihomoProxySnapshot,
  type ProxyNodeTarget,
} from './mihomoClient.js'
import {
  isGroupProxy,
  isIpv6ProbeUrl,
  isLockableAutoProxyGroup,
  normalizeProxyType,
} from './proxyMonitoring.js'

export const AUTO_UNLOCK_METADATA_KEY = 'auto_unlock_enabled'
const PROBE_ECHO_GRACE_MS = 2000
const RECENT_EVENT_LIMIT = 50
const ALTERNATIVE_PROBE_LIMIT = 3

type TargetHealth = 'unknown' | 'healthy' | 'failing'

export type AutoUnlockEvent = {
  id: string
  timestamp: string
  groupName: string
  groupType: string
  fixedMember: string
  resolvedTarget: string
  failureCount: number
  reason: 'target_unavailable'
  healthyAlternative: string
  healthyAlternativeTarget: string
}

export type AutoUnlockTrackedGroup = {
  groupName: string
  groupType: string
  fixedMember: string
  resolvedTarget: string | null
  consecutiveFailures: number
  status: TargetHealth | 'blocked_no_alternative' | 'cooldown'
}

type TrackedGroup = AutoUnlockTrackedGroup & {
  resolvedTargetKey?: string
  lastObservedSampleMs?: number
  lastActiveProbeCompletedAtMs?: number
}

type Leaf = ProxyNodeTarget & { key: string; testUrl: string; alive?: boolean }
type RoutedTarget = {
  name: string
  health: TargetHealth
  sampleMs?: number
  sampleLeafKey?: string
  leafKeys: readonly string[]
  probe?: Leaf
  probeCandidates?: readonly Leaf[]
}
type BuiltinTarget = { name: string; permitsTraffic: boolean }
type ResolvedTarget = RoutedTarget | BuiltinTarget

const getFixedMember = (proxy: MihomoProxy) => {
  const fixed = proxy.fixed
  return typeof fixed === 'string' && fixed.trim() ? fixed : undefined
}

const getProbeCandidates = (members: RoutedTarget[]) => {
  const leaves = members.flatMap((member) => member.probeCandidates ?? [])
  const candidates = new Map<string, Leaf>()
  for (const preferAlive of [true, false]) {
    for (const leaf of leaves) {
      if ((leaf.alive !== false) !== preferAlive || candidates.has(leaf.key)) continue
      candidates.set(leaf.key, leaf)
      if (candidates.size === ALTERNATIVE_PROBE_LIMIT) return [...candidates.values()]
    }
  }
  return [...candidates.values()]
}

const createTargetResolver = (snapshot: MihomoProxySnapshot, defaultTestUrl: string) => {
  const leafCache = new Map<string, RoutedTarget>()

  const resolve = (
    name: string,
    ancestors: Set<string>,
    groupTestUrl?: string,
  ): ResolvedTarget | undefined => {
    if (ancestors.has(name)) return

    const top = Object.hasOwn(snapshot.proxies, name) ? snapshot.proxies[name] : undefined
    const provider = top ? undefined : snapshot.providerProxies.get(name)
    const proxy = top ?? provider?.proxy
    const type = normalizeProxyType(proxy?.type)
    if (isBuiltinProxy(name, proxy) || type === 'pass') {
      return {
        name,
        permitsTraffic:
          name === 'DIRECT' || name === 'PASS' || type === 'pass' || type === 'direct',
      }
    }
    if (!proxy) return

    if (!isGroupProxy(proxy)) {
      const providerUrl = provider && snapshot.providerTestUrls.get(provider.providerName)
      const testUrl =
        [providerUrl, groupTestUrl, defaultTestUrl].find((url) => url && !isIpv6ProbeUrl(url)) ||
        DEFAULT_PROBE_TEST_URL
      const historyUrl = proxy.testUrl || providerUrl || groupTestUrl || defaultTestUrl
      const key = JSON.stringify([provider?.providerName ?? null, name])
      const cacheKey = JSON.stringify([key, testUrl, historyUrl])
      const cached = leafCache.get(cacheKey)
      if (cached) return cached

      const sample = getLatestNonIpv6Sample(proxy, historyUrl)
      const leaf: Leaf = {
        nodeName: name,
        providerName: provider?.providerName,
        key,
        testUrl,
        alive: proxy.alive,
      }
      const result: RoutedTarget = {
        name,
        health: sample ? (sample.success ? 'healthy' : 'failing') : 'unknown',
        sampleMs: sample?.sampleMs,
        sampleLeafKey: key,
        leafKeys: [key],
        probe: leaf,
        probeCandidates: sample?.success ? [leaf] : undefined,
      }
      leafCache.set(cacheKey, result)
      return result
    }

    ancestors.add(name)
    try {
      const url = proxy.testUrl || groupTestUrl
      if (type === 'selector') return proxy.now ? resolve(proxy.now, ancestors, url) : undefined
      if (!isLockableAutoProxyGroup(proxy.type) && type !== 'loadbalance') return

      const fixed = isLockableAutoProxyGroup(proxy.type) ? getFixedMember(proxy) : undefined
      if (fixed) {
        if (Array.isArray(proxy.all) && !proxy.all.includes(fixed)) return
        return resolve(fixed, ancestors, url)
      }

      const members = (proxy.all ?? [])
        .map((member) => resolve(member, ancestors, url))
        .filter((member): member is RoutedTarget => Boolean(member && 'health' in member))
      if (!members.length) return

      const leafKeys = [...new Set(members.flatMap((member) => member.leafKeys))].sort()
      const healthy =
        members.find((member) => member.health === 'healthy' && member.probe?.alive !== false) ??
        members.find((member) => member.health === 'healthy')
      if (healthy)
        return { ...healthy, name, leafKeys, probeCandidates: getProbeCandidates(members) }
      if (members.some((member) => member.health === 'unknown')) {
        return { name, health: 'unknown', leafKeys }
      }

      const latest = members.reduce((a, b) => (a.sampleMs! >= b.sampleMs! ? a : b))
      if (snapshot.healthCheckedSmartGroups.has(name)) {
        const ownSample = getLatestNonIpv6Sample(proxy, url || defaultTestUrl)
        if (ownSample && ownSample.sampleMs >= latest.sampleMs!) {
          // A newer Smart success contradicts the member failures. Wait for fresh evidence.
          if (ownSample.success) return { name, health: 'unknown', leafKeys }
          return {
            name,
            health: 'failing',
            leafKeys,
            sampleMs: ownSample.sampleMs,
            probe: latest.probe,
          }
        }
      }
      return { ...latest, name, leafKeys }
    } finally {
      ancestors.delete(name)
    }
  }

  return (member: string, groupName: string, groupTestUrl?: string) =>
    resolve(member, new Set([groupName]), groupTestUrl)
}

type AutoUnlockOptions = {
  enabled: boolean
  failureThreshold: number
  cooldownSeconds: number
  probeTestUrl: string
  probeTimeoutMs: number
  client: Pick<MihomoClient, 'getProxy' | 'unfixedProxy' | 'probeNodeTarget'>
  onUnlock?: (event: AutoUnlockEvent) => void
  now?: () => number
}

export class AutoUnlockGuard {
  readonly #options: AutoUnlockOptions
  readonly #now: () => number
  readonly #tracked = new Map<string, TrackedGroup>()
  readonly #lastUnlocked = new Map<string, number>()
  readonly #recentEvents: AutoUnlockEvent[] = []
  // A leaf can be shared by several locks, or probed as another lock's alternative.
  readonly #leafProbeTimes = new Map<string, { leaf: Leaf; at: number }>()
  #enabled: boolean
  #revision = 0
  #running = false

  constructor(options: AutoUnlockOptions) {
    this.#options = options
    this.#enabled = options.enabled
    this.#now = options.now ?? Date.now
  }

  get enabled() {
    return this.#enabled
  }

  setEnabled(enabled: boolean) {
    if (enabled === this.#enabled) return
    this.#enabled = enabled
    this.#revision++
    if (!enabled) this.#tracked.clear()
  }

  getStatus() {
    return {
      enabled: this.#enabled,
      failureThreshold: this.#options.failureThreshold,
      cooldownSeconds: this.#options.cooldownSeconds,
      trackedGroups: [...this.#tracked.values()].map((group): AutoUnlockTrackedGroup => ({
        groupName: group.groupName,
        groupType: group.groupType,
        fixedMember: group.fixedMember,
        resolvedTarget: group.resolvedTarget,
        status: group.status,
        consecutiveFailures: group.consecutiveFailures,
      })),
      recentEvents: this.#recentEvents.slice(),
    }
  }

  async inspect(snapshot: MihomoProxySnapshot) {
    if (!this.#enabled || this.#running) return
    this.#running = true
    const revision = this.#revision
    const current = () => revision === this.#revision
    try {
      for (const [name, at] of this.#lastUnlocked) {
        if (this.#now() - at >= this.#options.cooldownSeconds * 1000)
          this.#lastUnlocked.delete(name)
      }
      for (const [key, { leaf }] of this.#leafProbeTimes) {
        const provider = snapshot.providerProxies.get(leaf.nodeName)
        if (
          leaf.providerName
            ? provider?.providerName !== leaf.providerName
            : !Object.hasOwn(snapshot.proxies, leaf.nodeName)
        ) {
          this.#leafProbeTimes.delete(key)
        }
      }

      const locked = new Map<string, { proxy: MihomoProxy; fixed: string }>()
      for (const [name, proxy] of Object.entries(snapshot.proxies)) {
        if (!isLockableAutoProxyGroup(proxy.type)) continue
        const fixed = getFixedMember(proxy)
        if (fixed && (!Array.isArray(proxy.all) || proxy.all.includes(fixed)))
          locked.set(name, { proxy, fixed })
      }
      if (!locked.size) {
        this.#tracked.clear()
        return
      }

      for (const name of this.#tracked.keys()) {
        if (!locked.has(name)) this.#tracked.delete(name)
      }
      let resolve = createTargetResolver(snapshot, this.#options.probeTestUrl)
      for (const [name, { proxy, fixed }] of locked) {
        if (!current()) return
        try {
          const target = resolve(fixed, name, proxy.testUrl)
          if (target && 'permitsTraffic' in target) {
            this.#tracked.delete(name)
            continue
          }
          const key = target && JSON.stringify([target.name, target.leafKeys])
          let group = this.#tracked.get(name)
          if (group?.fixedMember !== fixed || group.resolvedTargetKey !== key) {
            group = {
              groupName: name,
              groupType: proxy.type!,
              fixedMember: fixed,
              resolvedTarget: target?.name ?? null,
              resolvedTargetKey: key,
              consecutiveFailures: 0,
              status: 'unknown',
            }
            this.#tracked.set(name, group)
          }

          if (!target || target.health === 'unknown' || target.sampleMs === undefined) {
            group.consecutiveFailures = 0
            group.status = 'unknown'
            continue
          }
          const lastUnlocked = this.#lastUnlocked.get(name)
          const coolingDown =
            lastUnlocked !== undefined &&
            this.#now() - lastUnlocked < this.#options.cooldownSeconds * 1000
          const observed = await this.#observe(group, target, coolingDown, current)
          if (!current()) return
          if (
            target.health !== 'failing' ||
            group.consecutiveFailures < this.#options.failureThreshold
          )
            continue
          if (coolingDown) {
            group.status = 'cooldown'
            continue
          }
          if (!observed) continue

          const alternative = await this.#findAlternative(proxy, group, resolve, current)
          if (!current()) return
          if (!alternative) {
            group.status = 'blocked_no_alternative'
            continue
          }

          const live = await this.#options.client.getProxy(name)
          if (!current()) return
          if (live.fixed !== fixed) {
            this.#tracked.delete(name)
            continue
          }
          if (await this.#options.client.unfixedProxy(name)) {
            const event = this.#recordUnlock(group, target, alternative)
            // Later locks in this snapshot must see the child as unlocked after a successful DELETE.
            snapshot = {
              ...snapshot,
              proxies: { ...snapshot.proxies, [name]: { ...proxy, fixed: '' } },
            }
            resolve = createTargetResolver(snapshot, this.#options.probeTestUrl)
            this.#options.onUnlock?.(event)
          }
        } catch {
          // Failed controller requests leave this group for the next scrape.
        }
      }
    } finally {
      this.#running = false
    }
  }

  async #observe(
    group: TrackedGroup,
    target: RoutedTarget,
    coolingDown: boolean,
    current: () => boolean,
  ) {
    const leafProbeAt = target.sampleLeafKey
      ? this.#leafProbeTimes.get(target.sampleLeafKey)?.at
      : undefined
    const echoUntil =
      Math.max(group.lastActiveProbeCompletedAtMs ?? -Infinity, leafProbeAt ?? -Infinity) +
      PROBE_ECHO_GRACE_MS
    const sampleMs = target.sampleMs!
    if (sampleMs > (group.lastObservedSampleMs ?? -Infinity) && sampleMs > echoUntil) {
      group.lastObservedSampleMs = sampleMs
      this.#count(group, target.health === 'healthy')
      return true
    }

    if (target.health !== 'failing' || !target.probe || group.consecutiveFailures === 0)
      return false
    if (coolingDown && group.consecutiveFailures >= this.#options.failureThreshold) return false

    // A previous round's threshold only permits another unlock attempt after a fresh check.
    const result = await this.#probe(target.probe)
    if (!current()) return false
    group.lastActiveProbeCompletedAtMs = result.at
    this.#count(group, result.success)
    return true
  }

  #count(group: TrackedGroup, success: boolean) {
    group.consecutiveFailures = success
      ? 0
      : Math.min(group.consecutiveFailures + 1, this.#options.failureThreshold)
    group.status = success ? 'healthy' : 'failing'
  }

  async #probe(leaf: Leaf) {
    try {
      const { success, delay } = await this.#options.client.probeNodeTarget(
        { nodeName: leaf.nodeName, providerName: leaf.providerName },
        leaf.testUrl,
        this.#options.probeTimeoutMs,
      )
      return { success: success && delay !== null && delay > 0, at: this.#now() }
    } finally {
      this.#leafProbeTimes.set(leaf.key, { leaf, at: this.#now() })
    }
  }

  async #findAlternative(
    proxy: MihomoProxy,
    group: TrackedGroup,
    resolve: ReturnType<typeof createTargetResolver>,
    current: () => boolean,
  ) {
    const attempted = new Set<string>()
    for (const member of proxy.all ?? []) {
      if (member === group.fixedMember || member === group.groupName) continue
      const alternative = resolve(member, group.groupName, proxy.testUrl)
      if (!alternative) continue
      if ('permitsTraffic' in alternative) {
        if (alternative.permitsTraffic) return { member, target: alternative.name }
        continue
      }

      for (const leaf of alternative.probeCandidates ?? []) {
        if (attempted.size >= ALTERNATIVE_PROBE_LIMIT) break
        if (attempted.has(leaf.key)) continue
        attempted.add(leaf.key)
        const result = await this.#probe(leaf)
        if (!current()) return
        if (result.success) return { member, target: leaf.nodeName }
      }
    }
  }

  #recordUnlock(
    group: TrackedGroup,
    target: RoutedTarget,
    alternative: { member: string; target: string },
  ) {
    const nowMs = this.#now()
    const event: AutoUnlockEvent = {
      id: randomUUID(),
      timestamp: new Date(nowMs).toISOString(),
      groupName: group.groupName,
      groupType: group.groupType,
      fixedMember: group.fixedMember,
      resolvedTarget: target.name,
      failureCount: group.consecutiveFailures,
      reason: 'target_unavailable',
      healthyAlternative: alternative.member,
      healthyAlternativeTarget: alternative.target,
    }
    this.#tracked.delete(group.groupName)
    this.#lastUnlocked.set(group.groupName, nowMs)
    this.#recentEvents.unshift(event)
    if (this.#recentEvents.length > RECENT_EVENT_LIMIT) this.#recentEvents.pop()
    return event
  }
}
