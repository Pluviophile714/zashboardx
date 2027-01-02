import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import { AUTO_UNLOCK_METADATA_KEY, type AutoUnlockGuard } from './autoUnlock.js'
import type { MetricsAggregationCache } from './metricsCache.js'
import type { MetricsDetailsCache } from './metricsDetailsCache.js'
import type { MetricsUpdateHub } from './metricsEvents.js'
import type { MetricsTimelineBundleCache } from './metricsTimelineBundleCache.js'
import { isIpv6ProbeUrl } from './proxyMonitoring.js'
import type { MetricsStorage } from './storage.js'
import type { HelperHealth, ProbeSample } from './types.js'

type MetricsServerOptions = {
  autoUnlock?: AutoUnlockGuard
  storage: MetricsStorage
  health: HelperHealth
  defaultWindowSeconds: number
  detailsCache?: MetricsDetailsCache
  metricsCache?: MetricsAggregationCache
  timelineBundleCache?: MetricsTimelineBundleCache
  updates?: MetricsUpdateHub
  canStoreMetrics?: (nodeName: string) => boolean
  now?: () => number
}

const TIMELINE_PROFILES = {
  '1h': { windowSeconds: 3_600, bucketCount: 60 },
  '6h': { windowSeconds: 21_600, bucketCount: 72 },
  '24h': { windowSeconds: 86_400, bucketCount: 96 },
  '7d': { windowSeconds: 604_800, bucketCount: 672 },
} as const
const MAX_BUCKET_SAMPLE_INTERVAL_MS = 900_000
const BUCKET_SAMPLE_LIMIT = 200
const CANONICAL_UTC_ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const parseWindowSeconds = (value: string | null, fallback: number) => {
  if (!value) {
    return fallback
  }

  const trimmed = value.trim().toLowerCase()
  const match = /^(\d+)([hdm]?)$/.exec(trimmed)

  if (!match) {
    return fallback
  }

  const amount = Number(match[1])

  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return fallback
  }

  if (match[2] === 'd') {
    return amount * 24 * 60 * 60
  }
  if (match[2] === 'h') {
    return amount * 60 * 60
  }
  if (match[2] === 'm') {
    return amount * 60
  }

  return amount
}

const parseLimit = (value: string | null, fallback: number) => {
  if (!value) {
    return fallback
  }

  const amount = Number(value)

  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return fallback
  }

  return Math.min(200, amount)
}

const parseCanonicalUtcTimestamp = (value: string | null) => {
  if (!value || !CANONICAL_UTC_ISO_TIMESTAMP.test(value)) {
    return Number.NaN
  }

  const timestampMs = Date.parse(value)

  return Number.isFinite(timestampMs) && new Date(timestampMs).toISOString() === value
    ? timestampMs
    : Number.NaN
}

const sendJson = (response: ServerResponse, body: unknown) => {
  response.writeHead(200, {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  })
  response.end(JSON.stringify(body))
}

const sendStatus = (response: ServerResponse, statusCode: number, body: unknown) => {
  response.writeHead(statusCode, {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  })
  response.end(JSON.stringify(body))
}

const readJsonBody = async (request: IncomingMessage) =>
  new Promise<unknown>((resolve, reject) => {
    let body = ''

    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      body += chunk
      if (body.length > 1024 * 1024) {
        reject(new Error('body_too_large'))
        request.destroy()
      }
    })
    request.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {})
      } catch {
        reject(new Error('invalid_json'))
      }
    })
    request.on('error', reject)
  })

const normalizePostedSample = (input: unknown): ProbeSample | null => {
  if (!input || typeof input !== 'object') {
    return null
  }

  const sample = input as Record<string, unknown>
  const nodeName = typeof sample.nodeName === 'string' ? sample.nodeName.trim() : ''
  const testUrl = typeof sample.testUrl === 'string' ? sample.testUrl.trim() : ''
  const timestampValue = typeof sample.timestamp === 'string' ? sample.timestamp : ''
  const timestampMs = Date.parse(timestampValue)
  const delay =
    typeof sample.delay === 'number'
      ? sample.delay
      : typeof sample.delay === 'string'
        ? Number(sample.delay)
        : Number.NaN

  if (
    !nodeName ||
    nodeName.length > 512 ||
    !testUrl ||
    testUrl.length > 2048 ||
    !Number.isFinite(timestampMs)
  ) {
    return null
  }

  const success = sample.success === undefined ? delay > 0 : sample.success === true
  const normalizedDelay = success && Number.isFinite(delay) && delay > 0 ? Math.round(delay) : null
  const errorType =
    typeof sample.errorType === 'string' && sample.errorType.trim()
      ? sample.errorType.trim().slice(0, 128)
      : undefined

  return {
    nodeName,
    testUrl,
    timestamp: new Date(timestampMs).toISOString(),
    delay: normalizedDelay,
    success,
    ...(success ? {} : { errorType: errorType ?? 'frontend_failed' }),
  }
}

const extractPostedSamples = (body: unknown) => {
  if (!body || typeof body !== 'object') {
    return []
  }

  const rawSamples = (body as { samples?: unknown }).samples

  if (!Array.isArray(rawSamples)) {
    return []
  }

  return rawSamples
    .slice(0, 1000)
    .map(normalizePostedSample)
    .filter((sample): sample is ProbeSample => sample !== null)
}

export const createMetricsServer = (options: MetricsServerOptions) =>
  createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*')
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type')

    if (request.method === 'OPTIONS') {
      response.writeHead(204)
      response.end()
      return
    }

    const url = new URL(request.url ?? '/', 'http://localhost')
    const canStoreMetrics = options.canStoreMetrics ?? (() => true)

    if (url.pathname === '/api/metrics/auto-unlock') {
      const guard = options.autoUnlock
      if (!guard) {
        sendStatus(response, 404, { error: 'not_found' })
        return
      }
      if (request.method === 'POST') {
        const body = await readJsonBody(request).catch(() => null)
        const enabled = (body as { enabled?: unknown } | null)?.enabled
        if (typeof enabled !== 'boolean') {
          sendStatus(response, 400, { error: 'invalid_enabled' })
          return
        }
        if (enabled !== guard.enabled) {
          try {
            options.storage.setMetadata(AUTO_UNLOCK_METADATA_KEY, enabled ? '1' : '0')
            guard.setEnabled(enabled)
          } catch {
            sendStatus(response, 503, { error: 'auto_unlock_settings_unavailable' })
            return
          }
        }
      } else if (request.method !== 'GET') {
        sendStatus(response, 405, { error: 'method_not_allowed' })
        return
      }
      sendJson(response, guard.getStatus())
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/metrics/samples') {
      try {
        const samples = extractPostedSamples(await readJsonBody(request))
        let accepted = 0
        let rejected = 0
        const nodeNames = new Set<string>()

        for (const sample of samples) {
          if (!canStoreMetrics(sample.nodeName) || isIpv6ProbeUrl(sample.testUrl)) {
            rejected += 1
            continue
          }
          if (options.storage.insertProbeSample(sample)) accepted += 1
          nodeNames.add(sample.nodeName)
        }

        if (accepted > 0) {
          void options.detailsCache?.markDirty(nodeNames)
          void options.timelineBundleCache?.markDirty(nodeNames)
          options.metricsCache?.markDirty()
        }

        const nowMs = options.now?.() ?? Date.now()
        const window = url.searchParams.get('window')
        const windowSeconds = parseWindowSeconds(window, options.defaultWindowSeconds)
        const nodes =
          window &&
          Object.fromEntries(
            [...nodeNames].flatMap((name) => {
              const metrics = options.storage.getSingleNodeMetrics(name, windowSeconds, nowMs)
              return metrics ? [[name, metrics]] : []
            }),
          )
        sendJson(response, {
          accepted,
          received: samples.length,
          rejected,
          ...(nodes ? { nodes, generatedAt: new Date(nowMs).toISOString(), windowSeconds } : {}),
        })
      } catch (error) {
        sendStatus(response, 400, {
          error: error instanceof Error ? error.message : 'invalid_request',
        })
      }
      return
    }

    if (request.method !== 'GET') {
      sendStatus(response, 405, { error: 'method_not_allowed' })
      return
    }

    const windowSeconds = parseWindowSeconds(
      url.searchParams.get('window'),
      options.defaultWindowSeconds,
    )
    const currentNowMs = options.now?.() ?? Date.now()
    const requestedSnapshotAt = url.searchParams.get('asOf')
    const requestedSnapshotMs =
      requestedSnapshotAt === null ? null : parseCanonicalUtcTimestamp(requestedSnapshotAt)

    if (requestedSnapshotAt !== null && !Number.isFinite(requestedSnapshotMs)) {
      sendStatus(response, 400, { error: 'invalid_snapshot' })
      return
    }

    const nowMs =
      requestedSnapshotMs === null ? currentNowMs : Math.min(requestedSnapshotMs, currentNowMs)

    if (url.pathname === '/api/metrics/health') {
      sendJson(
        response,
        options.autoUnlock
          ? { ...options.health, autoUnlockEnabled: options.autoUnlock.enabled }
          : options.health,
      )
      return
    }

    if (url.pathname === '/api/metrics/events') {
      if (!options.updates) {
        sendStatus(response, 503, { error: 'metrics_events_unavailable' })
        return
      }

      response.writeHead(200, {
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Accel-Buffering': 'no',
      })
      options.updates.subscribe(response)
      return
    }

    // Apply the current topology to persisted rows and snapshots created before discovery.
    const queriedNode = url.searchParams.get('node')?.trim()
    if (url.pathname.startsWith('/api/metrics/') && queriedNode && !canStoreMetrics(queriedNode)) {
      sendStatus(response, 404, { error: 'metrics_node_excluded' })
      return
    }

    if (url.pathname === '/api/metrics/timeline-bundle') {
      const nodeName = url.searchParams.get('node')?.trim() ?? ''

      if (!nodeName || nodeName.length > 512) {
        sendStatus(response, 400, { error: 'invalid_node' })
        return
      }
      if (!options.timelineBundleCache) {
        sendStatus(response, 503, { error: 'metrics_timeline_bundle_unavailable' })
        return
      }

      try {
        sendJson(response, await options.timelineBundleCache.get({ nodeName, nowMs }))
      } catch (error) {
        response.setHeader('Retry-After', '1')
        sendStatus(response, 503, {
          error: error instanceof Error ? error.message : 'metrics_timeline_bundle_unavailable',
          retryAfterMs: 1000,
        })
      }
      return
    }

    if (url.pathname === '/api/metrics/timeline') {
      const nodeName = url.searchParams.get('node')?.trim() ?? ''
      const requestedWindow = url.searchParams.get('window') ?? '24h'
      const profile = TIMELINE_PROFILES[requestedWindow as keyof typeof TIMELINE_PROFILES]

      if (!nodeName || nodeName.length > 512) {
        sendStatus(response, 400, { error: 'invalid_node' })
        return
      }
      if (!profile) {
        sendStatus(response, 400, { error: 'unsupported_window' })
        return
      }

      sendJson(response, {
        windowSeconds: profile.windowSeconds,
        generatedAt: new Date(nowMs).toISOString(),
        snapshotAt: new Date(nowMs).toISOString(),
        nodeName,
        bucketSeconds: profile.windowSeconds / profile.bucketCount,
        jitter: options.storage.getNodeJitter(nodeName, profile.windowSeconds, nowMs),
        buckets: options.storage.getNodeTimeline(
          nodeName,
          profile.windowSeconds,
          profile.bucketCount,
          nowMs,
        ),
      })
      return
    }

    if (url.pathname === '/api/metrics/details') {
      const nodeName = url.searchParams.get('node')?.trim() ?? ''
      const requestedWindow = url.searchParams.get('window') ?? '24h'
      const profile = TIMELINE_PROFILES[requestedWindow as keyof typeof TIMELINE_PROFILES]

      if (!nodeName || nodeName.length > 512) {
        sendStatus(response, 400, { error: 'invalid_node' })
        return
      }
      if (!profile) {
        sendStatus(response, 400, { error: 'unsupported_window' })
        return
      }

      const limit = parseLimit(url.searchParams.get('limit'), 30)

      if (options.detailsCache && url.searchParams.get('fresh') !== '1') {
        try {
          const details = await options.detailsCache.get(
            {
              bucketCount: profile.bucketCount,
              limit,
              nodeName,
              nowMs,
              windowSeconds: profile.windowSeconds,
            },
            { requireFresh: requestedWindow === '1h' && limit >= 200 },
          )

          sendJson(response, details)
        } catch (error) {
          response.setHeader('Retry-After', '1')
          sendStatus(response, 503, {
            error: error instanceof Error ? error.message : 'metrics_details_unavailable',
            retryAfterMs: 1000,
          })
        }
        return
      }

      const snapshotAt = new Date(nowMs).toISOString()
      const details = options.storage.getNodeDetails(
        nodeName,
        profile.windowSeconds,
        profile.bucketCount,
        limit,
        nowMs,
      )

      sendJson(response, {
        generatedAt: snapshotAt,
        snapshotAt,
        nodeName,
        samples: details.samples,
        timeline: {
          windowSeconds: profile.windowSeconds,
          generatedAt: snapshotAt,
          snapshotAt,
          nodeName,
          bucketSeconds: profile.windowSeconds / profile.bucketCount,
          jitter: details.jitter,
          buckets: details.buckets,
        },
      })
      return
    }

    if (url.pathname === '/api/metrics/bucket-samples') {
      const nodeName = url.searchParams.get('node')?.trim() ?? ''
      const startMs = parseCanonicalUtcTimestamp(url.searchParams.get('start'))
      const endMs = parseCanonicalUtcTimestamp(url.searchParams.get('end'))

      if (!nodeName || nodeName.length > 512) {
        sendStatus(response, 400, { error: 'invalid_node' })
        return
      }
      if (
        !Number.isFinite(startMs) ||
        !Number.isFinite(endMs) ||
        startMs >= endMs ||
        endMs - startMs > MAX_BUCKET_SAMPLE_INTERVAL_MS
      ) {
        sendStatus(response, 400, { error: 'invalid_interval' })
        return
      }

      const result = options.storage.getProbeSamplesBetween(
        nodeName,
        startMs,
        endMs,
        BUCKET_SAMPLE_LIMIT,
      )

      sendJson(response, {
        nodeName,
        start: new Date(startMs).toISOString(),
        end: new Date(endMs).toISOString(),
        generatedAt: new Date(nowMs).toISOString(),
        snapshotAt: new Date(nowMs).toISOString(),
        ...result,
      })
      return
    }

    if (url.pathname === '/api/metrics/samples') {
      const nodeName = url.searchParams.get('node')?.trim() ?? ''

      if (!nodeName || nodeName.length > 512) {
        sendStatus(response, 400, { error: 'invalid_node' })
        return
      }

      sendJson(response, {
        windowSeconds,
        generatedAt: new Date(nowMs).toISOString(),
        snapshotAt: new Date(nowMs).toISOString(),
        nodeName,
        samples: options.storage.getRecentProbeSamples(
          nodeName,
          windowSeconds,
          parseLimit(url.searchParams.get('limit'), 30),
          nowMs,
        ),
      })
      return
    }

    if (url.pathname === '/api/metrics/nodes') {
      const metricsSnapshot = options.metricsCache?.get(windowSeconds, nowMs)

      const nodes = metricsSnapshot?.nodes ?? options.storage.getNodeMetrics(windowSeconds, nowMs)
      sendJson(response, {
        ...(metricsSnapshot ?? {
          windowSeconds,
          generatedAt: new Date(nowMs).toISOString(),
          ...(options.metricsCache ? { cached: false, fallback: true } : {}),
        }),
        nodes: Object.fromEntries(Object.entries(nodes).filter(([name]) => canStoreMetrics(name))),
      })
      return
    }

    if (url.pathname.startsWith('/api/metrics/nodes/')) {
      const encodedName = url.pathname.slice('/api/metrics/nodes/'.length)
      const nodeName = decodeURIComponent(encodedName)
      if (!canStoreMetrics(nodeName)) {
        sendStatus(response, 404, { error: 'metrics_node_excluded' })
        return
      }
      const metricsSnapshot = options.metricsCache?.get(windowSeconds, nowMs)

      sendJson(response, {
        windowSeconds,
        generatedAt: new Date(nowMs).toISOString(),
        name: nodeName,
        metrics:
          metricsSnapshot?.nodes[nodeName] ??
          options.storage.getSingleNodeMetrics(nodeName, windowSeconds, nowMs),
      })
      return
    }

    sendStatus(response, 404, { error: 'not_found' })
  })
