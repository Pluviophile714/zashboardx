import { DEFAULT_PROBE_TEST_URL } from './config.js'
import {
  getHealthCheckedSmartGroups,
  isGroupProxy,
  isIpv6ProbeUrl,
  isSmartProxy,
  normalizeProxyType,
} from './proxyMonitoring.js'
import type { DiscoveredProxyNode, ProbeSample } from './types.js'

type MihomoClientOptions = {
  baseUrl: string
  secret: string
  fetchImpl?: typeof fetch
}

type MihomoHistory = { time?: string; delay?: number | string }[]

export type MihomoProxy = {
  name?: string
  type?: string
  all?: string[]
  now?: string
  fixed?: string
  alive?: boolean
  testUrl?: string
  history?: MihomoHistory
  extra?: Record<string, { history?: MihomoHistory }>
}

type ProxiesResponse = {
  proxies?: Record<string, MihomoProxy>
}

type ProxyProvider = {
  name?: string
  vehicleType?: string
  testUrl?: string
  proxies?: MihomoProxy[]
}

type ProxyProvidersResponse = {
  providers?: Record<string, ProxyProvider>
}

export type ProxyNodeTarget = { nodeName: string; providerName?: string }

export type MihomoProxySnapshot = {
  nodes: DiscoveredProxyNode[]
  proxies: Record<string, MihomoProxy>
  providerProxies: Map<string, { proxy: MihomoProxy; providerName: string }>
  providerTestUrls: Map<string, string>
  healthCheckedSmartGroups: Set<string>
}

const builtinNames = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'GLOBAL', 'COMPATIBLE'])
const builtinTypes = new Set(['direct', 'reject', 'rejectdrop', 'compatible'])

const normalizeBaseUrl = (baseUrl: string) => baseUrl.replace(/\/+$/, '')

export const isBuiltinProxy = (name: string, proxy: MihomoProxy | undefined) => {
  const type = normalizeProxyType(proxy?.type)

  return builtinNames.has(name) || (type ? builtinTypes.has(type) : false)
}

const forEachHistorySample = (
  proxy: MihomoProxy,
  testUrl: string,
  add: (url: string, time: number, delay: number) => void,
) => {
  const attributedTimes = new Set<number>()
  // A URL bucket owns the matching unscoped entry, including discarded IPv6 probes.
  for (const [url, bucket] of Object.entries(proxy.extra ?? {})) {
    const ipv6 = isIpv6ProbeUrl(url)
    for (const item of bucket.history ?? []) {
      const time = Date.parse(item.time ?? '')
      if (!Number.isFinite(time)) continue
      attributedTimes.add(time)
      const delay = Number(item.delay)
      if (!ipv6 && Number.isFinite(delay)) add(url, time, delay)
    }
  }

  if (isIpv6ProbeUrl(testUrl)) return
  for (const item of proxy.history ?? []) {
    const time = Date.parse(item.time ?? '')
    const delay = Number(item.delay)
    if (Number.isFinite(time) && !attributedTimes.has(time) && Number.isFinite(delay)) {
      add(testUrl, time, delay)
    }
  }
}

export const getLatestNonIpv6Sample = (proxy: MihomoProxy, testUrl: string) => {
  let sample: { sampleMs: number; success: boolean } | undefined
  forEachHistorySample(proxy, testUrl, (_url, sampleMs, delay) => {
    if (!sample || sampleMs > sample.sampleMs || (sampleMs === sample.sampleMs && delay > 0)) {
      sample = { sampleMs, success: delay > 0 }
    }
  })
  return sample
}

const toHistorySamples = (
  nodeName: string,
  proxy: MihomoProxy | undefined,
  testUrl: string | undefined,
): ProbeSample[] | undefined => {
  if (!testUrl || !proxy) return

  const samples = new Map<string, ProbeSample>()
  const smart = isSmartProxy(proxy)
  forEachHistorySample(proxy, testUrl, (url, time, delay) => {
    const timestamp = new Date(time).toISOString()
    const key = JSON.stringify([url, smart ? timestamp.slice(0, 19) : timestamp])
    const previous = samples.get(key)
    if (previous && previous.timestamp > timestamp) return
    samples.set(key, {
      nodeName,
      testUrl: url,
      timestamp,
      delay: delay > 0 ? delay : null,
      success: delay > 0,
      ...(delay > 0 ? {} : { errorType: 'history_failed' }),
    })
  })

  return samples.size
    ? [...samples.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    : undefined
}

export class MihomoClient {
  readonly #baseUrl: string
  readonly #secret: string
  readonly #fetch: typeof fetch
  #excludedMetricsNames = new Set<string>()

  constructor(options: MihomoClientOptions) {
    this.#baseUrl = normalizeBaseUrl(options.baseUrl)
    this.#secret = options.secret
    this.#fetch = options.fetchImpl ?? fetch
  }

  canStoreMetrics(name: string) {
    return !builtinNames.has(name) && !this.#excludedMetricsNames.has(name)
  }

  async discoverProxyNodes(testUrl?: string): Promise<DiscoveredProxyNode[]> {
    return (await this.discoverProxySnapshot(testUrl)).nodes
  }

  async discoverProxySnapshot(testUrl?: string): Promise<MihomoProxySnapshot> {
    const data = await this.#requestJson<ProxiesResponse>('/proxies')
    if (!data.proxies || typeof data.proxies !== 'object' || Array.isArray(data.proxies)) {
      throw new Error('invalid Mihomo proxies response')
    }
    const proxies = data.proxies
    const healthCheckedSmartGroups = getHealthCheckedSmartGroups(proxies)
    this.#excludedMetricsNames = new Set(
      Object.entries(proxies)
        .filter(
          ([name, proxy]) =>
            isBuiltinProxy(name, proxy) ||
            (isGroupProxy(proxy) && !healthCheckedSmartGroups.has(name)),
        )
        .map(([name]) => name),
    )
    const providerData =
      (await this.#requestOptionalJson<ProxyProvidersResponse>('/providers/proxies')) ?? {}
    const providerProxies: MihomoProxySnapshot['providerProxies'] = new Map()
    const providerTestUrls = new Map<string, string>()
    const groupNames = new Set<string>()
    const candidateNames = new Set<string>()

    for (const [providerName, provider] of Object.entries(providerData.providers ?? {})) {
      if (provider.name === 'default' || provider.vehicleType === 'Compatible') {
        continue
      }

      if (provider.testUrl) providerTestUrls.set(providerName, provider.testUrl)
      for (const proxy of provider.proxies ?? []) {
        if (proxy.name && !isBuiltinProxy(proxy.name, proxy) && !isGroupProxy(proxy)) {
          providerProxies.set(proxy.name, { proxy, providerName })
          candidateNames.add(proxy.name)
        }
      }
    }

    for (const [name, proxy] of Object.entries(proxies)) {
      if (isGroupProxy(proxy)) {
        groupNames.add(name)
        proxy.all?.forEach((candidate) => candidateNames.add(candidate))
      } else {
        candidateNames.add(name)
      }
    }

    const discovered = new Map<string, DiscoveredProxyNode>()

    for (const name of candidateNames) {
      const topLevelProxy = proxies[name]
      const providerProxy = providerProxies.get(name)?.proxy
      const proxy = topLevelProxy ?? providerProxy

      if (
        Boolean(proxy) &&
        !groupNames.has(name) &&
        !isGroupProxy(proxy) &&
        !isBuiltinProxy(name, proxy)
      ) {
        const historySamples = toHistorySamples(name, proxy, testUrl)

        discovered.set(name, {
          name,
          type: proxy?.type ?? null,
          ...(topLevelProxy ? {} : { probeable: false }),
          ...(historySamples ? { historySamples } : {}),
        })
      }
    }

    for (const name of healthCheckedSmartGroups) {
      const proxy = proxies[name]
      if (isBuiltinProxy(name, proxy)) continue

      const historySamples = toHistorySamples(name, proxy, testUrl)

      if (!historySamples?.length) {
        continue
      }

      discovered.set(name, {
        name,
        type: proxy.type ?? null,
        probeable: false,
        historySamples,
      })
    }

    for (const [groupName, proxy] of Object.entries(proxies)) {
      if (
        !isGroupProxy(proxy) ||
        (isSmartProxy(proxy) && !healthCheckedSmartGroups.has(groupName)) ||
        !proxy.now ||
        !proxy.all?.includes(proxy.now)
      ) {
        continue
      }

      const name = proxy.now

      if (discovered.has(name) || groupNames.has(name) || isBuiltinProxy(name, proxies[name])) {
        continue
      }

      const historySamples = toHistorySamples(name, proxy, testUrl)

      if (!historySamples?.length) {
        continue
      }

      discovered.set(name, { name, type: null, probeable: false, historySamples })
    }

    return {
      nodes: [...discovered.values()].sort((prev, next) =>
        prev.name.localeCompare(next.name, 'zh-Hans-CN'),
      ),
      proxies,
      providerProxies,
      providerTestUrls,
      healthCheckedSmartGroups,
    }
  }

  getProxy(groupName: string) {
    return this.#requestJson<MihomoProxy>(
      `/proxies/${encodeURIComponent(groupName)}`,
      AbortSignal.timeout(6000),
    )
  }

  async unfixedProxy(groupName: string) {
    try {
      const response = await this.#fetch(
        `${this.#baseUrl}/proxies/${encodeURIComponent(groupName)}`,
        { method: 'DELETE', headers: this.#headers(), signal: AbortSignal.timeout(6000) },
      )
      return response.ok
    } catch {
      return false
    }
  }

  probeNodeTarget({ nodeName, providerName }: ProxyNodeTarget, testUrl: string, timeoutMs: number) {
    const encodedName = encodeURIComponent(nodeName)
    const path = providerName
      ? `/providers/proxies/${encodeURIComponent(providerName)}/${encodedName}/healthcheck`
      : `/proxies/${encodedName}/delay`
    const url = isIpv6ProbeUrl(testUrl) ? DEFAULT_PROBE_TEST_URL : testUrl
    return this.#probeDelay(path, nodeName, url, timeoutMs, new Date().toISOString())
  }

  async probeNode(
    nodeName: string,
    testUrl: string,
    timeoutMs: number,
    timestamp = new Date().toISOString(),
  ): Promise<ProbeSample> {
    return this.#probeDelay(
      `/proxies/${encodeURIComponent(nodeName)}/delay`,
      nodeName,
      testUrl,
      timeoutMs,
      timestamp,
    )
  }

  async #probeDelay(
    path: string,
    nodeName: string,
    testUrl: string,
    timeoutMs: number,
    timestamp: string,
  ): Promise<ProbeSample> {
    const url = new URL(this.#baseUrl + path)

    url.searchParams.set('url', testUrl)
    url.searchParams.set('timeout', String(timeoutMs))

    try {
      const response = await this.#fetch(url.toString(), {
        headers: this.#headers(),
        signal: AbortSignal.timeout(timeoutMs + 1000),
      })

      if (!response.ok) {
        return this.#failedSample(nodeName, testUrl, timestamp, `http_${response.status}`)
      }

      const data = (await response.json()) as { delay?: unknown }
      const delay = typeof data.delay === 'number' ? data.delay : Number(data.delay)

      if (!Number.isFinite(delay) || delay < 0) {
        return this.#failedSample(nodeName, testUrl, timestamp, 'invalid_response')
      }

      return {
        nodeName,
        testUrl,
        timestamp,
        delay,
        success: true,
      }
    } catch {
      return this.#failedSample(nodeName, testUrl, timestamp, 'request_failed')
    }
  }

  async #requestJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    const response = await this.#fetch(`${this.#baseUrl}${path}`, {
      headers: this.#headers(),
      signal,
    })

    if (!response.ok) {
      throw new Error(`mihomo request failed: ${response.status}`)
    }

    return (await response.json()) as T
  }

  async #requestOptionalJson<T>(path: string): Promise<T | null> {
    try {
      return await this.#requestJson<T>(path)
    } catch {
      return null
    }
  }

  #headers() {
    return this.#secret
      ? {
          Authorization: `Bearer ${this.#secret}`,
        }
      : undefined
  }

  #failedSample(
    nodeName: string,
    testUrl: string,
    timestamp: string,
    errorType: string,
  ): ProbeSample {
    return {
      nodeName,
      testUrl,
      timestamp,
      delay: null,
      success: false,
      errorType,
    }
  }
}
