import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { AutoUnlockGuard } from './autoUnlock.js'
import type { MetricsHelperConfig } from './config.js'
import { MihomoClient } from './mihomoClient.js'
import { ProbeRunner } from './prober.js'
import { MetricsStorage } from './storage.js'
import type { HelperHealth } from './types.js'

const tempDirs: string[] = []

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
    },
  })

const createStorage = () => {
  const dir = mkdtempSync(join(tmpdir(), 'zashboardx-metrics-prober-'))

  tempDirs.push(dir)

  const storage = new MetricsStorage(join(dir, 'metrics.sqlite'))

  storage.init()

  return storage
}

const config: MetricsHelperConfig = {
  mihomoBaseUrl: 'http://mihomo.example:9090',
  mihomoSecret: '',
  bindHost: '127.0.0.1',
  port: 8787,
  probeIntervalSeconds: 60,
  probeConcurrency: 2,
  probeTimeoutMs: 5000,
  probeTestUrl: 'https://www.gstatic.com/generate_204',
  fallbackProbeStaleSeconds: 120,
  probeWindowHours: 24,
  retentionDays: 7,
  databasePath: ':memory:',
  metricsCacheRefreshDebounceMs: 1500,
  metricsCacheTtlSeconds: 10,
  autoUnlockEnabled: true,
  autoUnlockFailureThreshold: 3,
  autoUnlockCooldownSeconds: 60,
}

const createHealth = (): HelperHealth => ({
  ok: false,
  mihomoReachable: false,
  running: false,
  lastProbeAt: null,
  lastProbeError: null,
  lastProbeNodeCount: 0,
  version: 'test',
})

test('shares one scrape with auto-unlock and never stores guard probes or aggregate samples', async () => {
  const storage = createStorage()
  const health = createHealth()
  const requests: string[] = []
  const now = Date.now()
  const history = [{ time: new Date(now).toISOString(), delay: 0 }]
  const metadata = { reads: 0, writes: 0 }
  storage.getMetadata = () => {
    metadata.reads++
    return null
  }
  storage.setMetadata = () => {
    metadata.writes++
  }
  let liveFixed = 'middle'
  const client = new MihomoClient({
    baseUrl: config.mihomoBaseUrl,
    secret: '',
    fetchImpl: async (input, options) => {
      const { pathname } = new URL(String(input))
      requests.push((options?.method ?? 'GET') + ' ' + pathname)
      if (pathname === '/proxies')
        return jsonResponse({
          proxies: {
            aggregate: { type: 'Smart', fixed: liveFixed, all: ['middle', 'backup'], history },
            middle: { type: 'Selector', now: 'down', all: ['down'], history },
          },
        })
      if (pathname === '/providers/proxies')
        return jsonResponse({
          providers: {
            sub: {
              proxies: [
                { name: 'down', type: 'Trojan', history },
                { name: 'backup', type: 'Trojan', history: [{ ...history[0], delay: 80 }] },
              ],
            },
          },
        })
      if (pathname === '/providers/proxies/sub/down/healthcheck') return jsonResponse({}, 503)
      if (pathname === '/providers/proxies/sub/backup/healthcheck')
        return jsonResponse({ delay: 95 })
      if (pathname === '/proxies/aggregate' && options?.method === 'DELETE') {
        liveFixed = ''
        return new Response(null, { status: 204 })
      }
      assert.equal(pathname, '/proxies/aggregate')
      return jsonResponse({ fixed: liveFixed })
    },
  })
  const autoUnlock = new AutoUnlockGuard({
    client,
    enabled: true,
    now: () => now + 2000,
    failureThreshold: 2,
    cooldownSeconds: 60,
    probeTestUrl: config.probeTestUrl,
    probeTimeoutMs: 5000,
    onUnlock: () => {
      throw new Error('subscriber error')
    },
  })
  const runner = new ProbeRunner({ client, storage, config, health, autoUnlock })
  try {
    await runner.runOnce()
    await runner.runOnce()
    assert.deepEqual(requests, [
      'GET /proxies',
      'GET /providers/proxies',
      'GET /proxies',
      'GET /providers/proxies',
      'GET /providers/proxies/sub/down/healthcheck',
      'GET /providers/proxies/sub/backup/healthcheck',
      'GET /proxies/aggregate',
      'DELETE /proxies/aggregate',
    ])
    assert.equal(autoUnlock.getStatus().recentEvents.length, 1)
    assert.deepEqual(metadata, { reads: 0, writes: 0 })
    const metrics = storage.getNodeMetrics(3600, now + 3000)
    assert.deepEqual(Object.keys(metrics).sort(), ['backup', 'down'])
    assert.equal(metrics.backup.sampleCount, 1)
    assert.equal(metrics.backup.lastDelay, 80)
    assert.equal(metrics.down.sampleCount, 1)
    assert.equal(health.ok, true)
    assert.equal(health.lastProbeError, null)
  } finally {
    storage.close()
  }
})

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('records mihomo history first and actively probes only nodes without history', async () => {
  const nowMs = Date.now()
  const historyTime = new Date(nowMs - 60_000).toISOString()
  const requestedDelayNodes: string[] = []
  const fetchMock: typeof fetch = async (input) => {
    const url = new URL(String(input))

    if (url.pathname === '/proxies') {
      return jsonResponse({
        proxies: {
          Auto: {
            name: 'Auto',
            type: 'URLTest',
            all: ['HK-01', 'JP-01'],
          },
          'HK-01': {
            name: 'HK-01',
            type: 'Shadowsocks',
            history: [{ time: historyTime, delay: 88 }],
          },
          'JP-01': {
            name: 'JP-01',
            type: 'Vmess',
            history: [],
          },
        },
      })
    }

    if (url.pathname === '/providers/proxies') {
      return jsonResponse({ providers: {} })
    }

    requestedDelayNodes.push(decodeURIComponent(url.pathname.split('/').at(-2) ?? ''))
    return jsonResponse({ delay: 120 })
  }
  const storage = createStorage()
  const health = createHealth()
  const runner = new ProbeRunner({
    client: new MihomoClient({
      baseUrl: config.mihomoBaseUrl,
      secret: '',
      fetchImpl: fetchMock,
    }),
    storage,
    config,
    health,
  })

  await runner.runOnce()

  const metrics = storage.getNodeMetrics(24 * 60 * 60, nowMs + 1000)

  assert.deepEqual(requestedDelayNodes, ['JP-01'])
  assert.equal(metrics['HK-01'].lastDelay, 88)
  assert.equal(metrics['JP-01'].lastDelay, 120)
  assert.equal(health.ok, true)
  assert.equal(health.lastProbeNodeCount, 2)

  storage.close()
})

test('actively probes nodes whose mihomo history is stale', async () => {
  const nowMs = Date.now()
  const staleHistoryTime = new Date(nowMs - 10 * 60_000).toISOString()
  const requestedDelayNodes: string[] = []
  const fetchMock: typeof fetch = async (input) => {
    const url = new URL(String(input))

    if (url.pathname === '/proxies') {
      return jsonResponse({
        proxies: {
          'HK-01': {
            name: 'HK-01',
            type: 'Shadowsocks',
            history: [{ time: staleHistoryTime, delay: 88 }],
          },
        },
      })
    }

    if (url.pathname === '/providers/proxies') {
      return jsonResponse({ providers: {} })
    }

    requestedDelayNodes.push(decodeURIComponent(url.pathname.split('/').at(-2) ?? ''))
    return jsonResponse({ delay: 118 })
  }
  const storage = createStorage()
  const health = createHealth()
  const runner = new ProbeRunner({
    client: new MihomoClient({
      baseUrl: config.mihomoBaseUrl,
      secret: '',
      fetchImpl: fetchMock,
    }),
    storage,
    config,
    health,
  })

  await runner.runOnce()

  const metrics = storage.getNodeMetrics(24 * 60 * 60, nowMs + 1000)

  assert.deepEqual(requestedDelayNodes, ['HK-01'])
  assert.equal(metrics['HK-01'].sampleCount, 2)
  assert.equal(metrics['HK-01'].lastDelay, 118)

  storage.close()
})

test('keeps Smart history observer-only and skips standalone Fallback history', async () => {
  const nowMs = Date.now()
  const staleHistoryTime = new Date(nowMs - 10 * 60_000).toISOString()
  const requestedDelayNodes: string[] = []
  const fetchMock: typeof fetch = async (input) => {
    const url = new URL(String(input))

    if (url.pathname === '/proxies') {
      return jsonResponse({
        proxies: {
          'HK-Smart-Fallback': {
            name: 'HK-Smart-Fallback',
            type: 'Fallback',
            all: ['HK-Smart', 'HK-Manual'],
            now: 'HK-Smart',
            history: [{ time: staleHistoryTime, delay: 88 }],
          },
          'HK-Smart': {
            name: 'HK-Smart',
            type: 'Smart',
            all: ['HK-01'],
            history: [{ time: staleHistoryTime, delay: 91 }],
          },
        },
      })
    }

    if (url.pathname === '/providers/proxies') {
      return jsonResponse({ providers: {} })
    }

    requestedDelayNodes.push(decodeURIComponent(url.pathname.split('/').at(-2) ?? ''))
    return jsonResponse({ delay: 118 })
  }
  const storage = createStorage()
  const health = createHealth()
  const runner = new ProbeRunner({
    client: new MihomoClient({
      baseUrl: config.mihomoBaseUrl,
      secret: '',
      fetchImpl: fetchMock,
    }),
    storage,
    config,
    health,
  })

  await runner.runOnce()

  const metrics = storage.getNodeMetrics(24 * 60 * 60, nowMs + 1000)

  assert.deepEqual(requestedDelayNodes, [])
  assert.equal(metrics['HK-Smart-Fallback'], undefined)
  assert.equal(metrics['HK-Smart'].sampleCount, 1)
  assert.equal(metrics['HK-Smart'].lastDelay, 91)

  storage.close()
})

test('does not actively probe provider-only nodes through the proxy delay endpoint', async () => {
  const nowMs = Date.now()
  const staleHistoryTime = new Date(nowMs - 10 * 60_000).toISOString()
  const requestedDelayNodes: string[] = []
  const fetchMock: typeof fetch = async (input) => {
    const url = new URL(String(input))

    if (url.pathname === '/proxies') {
      return jsonResponse({
        proxies: {
          Manual: {
            name: 'Manual',
            type: 'Selector',
            all: ['HK-07'],
          },
        },
      })
    }

    if (url.pathname === '/providers/proxies') {
      return jsonResponse({
        providers: {
          main: {
            name: 'main',
            vehicleType: 'HTTP',
            proxies: [
              {
                name: 'HK-07',
                type: 'Trojan',
                history: [{ time: staleHistoryTime, delay: 63 }],
              },
            ],
          },
        },
      })
    }

    requestedDelayNodes.push(decodeURIComponent(url.pathname.split('/').at(-2) ?? ''))
    return jsonResponse({ delay: 118 })
  }
  const storage = createStorage()
  const health = createHealth()
  const runner = new ProbeRunner({
    client: new MihomoClient({
      baseUrl: config.mihomoBaseUrl,
      secret: '',
      fetchImpl: fetchMock,
    }),
    storage,
    config,
    health,
  })

  await runner.runOnce()

  const metrics = storage.getNodeMetrics(24 * 60 * 60, nowMs + 1000)

  assert.deepEqual(requestedDelayNodes, [])
  assert.equal(metrics['HK-07'].sampleCount, 1)
  assert.equal(metrics['HK-07'].lastDelay, 63)
  assert.equal(health.lastProbeNodeCount, 1)

  storage.close()
})
