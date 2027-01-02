import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { AUTO_UNLOCK_METADATA_KEY, AutoUnlockGuard } from './autoUnlock.js'
import { resolveAutoUnlockEnabled } from './config.js'
import { MetricsAggregationCache } from './metricsCache.js'
import { MetricsDetailsCache, type MetricsDetailsSnapshot } from './metricsDetailsCache.js'
import { MetricsUpdateHub } from './metricsEvents.js'
import {
  MetricsTimelineBundleCache,
  type MetricsTimelineBundleSnapshot,
} from './metricsTimelineBundleCache.js'
import { MihomoClient, type MihomoProxySnapshot } from './mihomoClient.js'
import { createMetricsServer } from './server.js'
import { MetricsStorage } from './storage.js'
import type { HelperHealth, NodeMetrics } from './types.js'

const tempDirs: string[] = []
const at = (minute: number) => new Date(Date.UTC(2026, 6, 4, 0, minute, 0)).toISOString()

const createStorage = () => {
  const dir = mkdtempSync(join(tmpdir(), 'zashboardx-metrics-server-'))

  tempDirs.push(dir)

  const storage = new MetricsStorage(join(dir, 'metrics.sqlite'))

  storage.init()
  storage.insertProbeSample({
    nodeName: 'HK-01',
    testUrl: 'https://example.com',
    timestamp: at(0),
    delay: 80,
    success: true,
  })

  return storage
}

const listen = async (server: ReturnType<typeof createMetricsServer>) =>
  new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()

      if (address && typeof address === 'object') {
        resolve(`http://127.0.0.1:${address.port}`)
      }
    })
  })

const waitFor = async (predicate: () => boolean) => {
  for (let index = 0; index < 40; index += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }

  assert.fail('condition was not met')
}

test('guards writes and cached reads with the last topology, and returns fresh leaf metrics on POST', async () => {
  const storage = createStorage()
  const testUrl = 'https://checks.example/204'
  const sample = (nodeName: string, timestamp: string, delay = 80) => ({
    nodeName,
    timestamp,
    delay,
    testUrl,
    success: true,
  })
  storage.insertProbeSample(sample('Aggregate', at(1)))
  storage.insertProbeSample(sample('Selector', at(1)))
  for (let minute = 0; minute < 30; minute++) storage.insertProbeSample(sample('Leaf', at(minute)))
  let reachable = true
  const client = new MihomoClient({
    baseUrl: 'http://mihomo.example',
    secret: '',
    fetchImpl: async (url) => {
      if (!reachable) return new Response(null, { status: 503 })
      if (String(url).endsWith('/providers/proxies')) return Response.json({})
      return Response.json({
        proxies: {
          Selector: { type: 'Selector', all: ['Aggregate', 'Leaf'] },
          Aggregate: { type: 'Smart', all: ['Leaf'] },
          Failover: { type: 'Fallback', all: ['Checked'] },
          Checked: { type: 'Smart', all: ['Leaf'] },
          Leaf: { type: 'Trojan' },
        },
      })
    },
  })
  const now = () => Date.parse(at(30)) + 750
  const emitted: number[] = []
  const metricsCache = new MetricsAggregationCache({
    storage,
    defaultWindowSeconds: 86_400,
    now,
    refreshDebounceMs: 20,
    ttlMs: 60_000,
    onSnapshotReady: () => emitted.push(1),
  })
  metricsCache.refresh()
  const server = createMetricsServer({
    storage,
    defaultWindowSeconds: 86_400,
    now,
    metricsCache,
    canStoreMetrics: (name) => client.canStoreMetrics(name),
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: 'test',
    },
  })
  const baseUrl = await listen(server)
  const post = async (samples: unknown[]) => {
    const response = await fetch(baseUrl + '/api/metrics/samples?window=24h', {
      method: 'POST',
      body: JSON.stringify({ samples }),
    })
    assert.equal(response.status, 200)
    return (await response.json()) as {
      accepted: number
      rejected: number
      nodes: Record<string, NodeMetrics>
    }
  }
  try {
    const cold = await post([sample('OfflineLeaf', at(2))])
    assert.equal(cold.accepted, 1)
    assert.equal(cold.nodes.OfflineLeaf.sampleCount, 1)
    await client.discoverProxyNodes(testUrl)
    reachable = false
    await assert.rejects(client.discoverProxyNodes(testUrl), /503/)

    const freshTimestamp = new Date(now() - 50).toISOString()
    const result = await post([
      sample('Aggregate', at(5)),
      sample('Selector', at(5)),
      sample('DIRECT', at(5)),
      sample('Checked', at(5)),
      sample('Leaf', freshTimestamp, 185),
      { ...sample('Leaf', at(4)), testUrl: 'https://ipv6.google.com/generate_204', success: false },
    ])
    assert.equal(result.accepted, 2)
    assert.equal(result.rejected, 4)
    assert.equal(result.nodes.Leaf.lastDelay, 185)
    assert.equal(result.nodes.Leaf.sampleCount, 31)
    assert.deepEqual(result.nodes.Leaf.recentSamples?.at(-1), sample('Leaf', freshTimestamp, 185))
    assert.equal(result.nodes.Checked.sampleCount, 1)

    const details = await fetch(baseUrl + '/api/metrics/details?node=Leaf&window=1h&fresh=1').then(
      async (response) => (await response.json()) as MetricsDetailsSnapshot,
    )
    assert.equal(details.timeline.buckets.at(-1)?.sampleCount, 1)
    assert.equal(details.samples.at(-1)?.timestamp, freshTimestamp)
    for (const resource of [
      'samples?node=Aggregate',
      'timeline?node=Aggregate',
      'details?node=Aggregate',
      'timeline-bundle?node=Aggregate',
      'bucket-samples?node=Aggregate',
      'nodes/Aggregate',
    ]) {
      assert.equal((await fetch(baseUrl + '/api/metrics/' + resource)).status, 404)
    }
    await waitFor(() => metricsCache.get()?.nodes.Leaf?.sampleCount === 31)
    assert.ok(emitted.length >= 2)
    const listed = await fetch(baseUrl + '/api/metrics/nodes').then(
      async (response) => (await response.json()) as { nodes: Record<string, NodeMetrics> },
    )
    assert.equal(listed.nodes.Aggregate, undefined)
    assert.equal(listed.nodes.Selector, undefined)
    assert.equal(listed.nodes.OfflineLeaf.sampleCount, 1)
    assert.equal(storage.getRecentProbeSamples('Aggregate', 86_400, 30, now()).length, 1)
  } finally {
    server.close()
    metricsCache.stop()
    storage.close()
  }
})

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('serves health and node metrics as JSON', async () => {
  const storage = createStorage()
  const health: HelperHealth = {
    ok: true,
    mihomoReachable: true,
    running: false,
    lastProbeAt: at(1),
    lastProbeError: null,
    lastProbeNodeCount: 1,
    version: '0.1.0',
  }
  const server = createMetricsServer({
    storage,
    health,
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)

  try {
    const healthResponse = await fetch(`${baseUrl}/api/metrics/health`)
    const healthBody = (await healthResponse.json()) as HelperHealth

    assert.equal(healthResponse.status, 200)
    assert.equal(healthResponse.headers.get('cache-control'), 'no-store')
    assert.equal(healthBody.ok, true)
    assert.equal(healthBody.version, '0.1.0')

    const nodesResponse = await fetch(`${baseUrl}/api/metrics/nodes?window=24h`)
    const nodesBody = (await nodesResponse.json()) as {
      windowSeconds: number
      nodes: Record<
        string,
        {
          availability: number | null
          firstSampleAt: string | null
          lastSampleAt: string | null
          recentSamples?: { delay: number | null; success: boolean; timestamp: string }[]
          sampleCount: number
        }
      >
    }

    assert.equal(nodesResponse.status, 200)
    assert.equal(nodesBody.windowSeconds, 24 * 60 * 60)
    assert.equal(nodesBody.nodes['HK-01'].availability, 1)
    assert.equal(nodesBody.nodes['HK-01'].firstSampleAt, at(0))
    assert.equal(nodesBody.nodes['HK-01'].lastSampleAt, at(0))
    assert.equal(nodesBody.nodes['HK-01'].sampleCount, 1)
    assert.deepEqual(nodesBody.nodes['HK-01'].recentSamples, [
      {
        nodeName: 'HK-01',
        testUrl: 'https://example.com',
        timestamp: at(0),
        delay: 80,
        success: true,
      },
    ])

    const nodeResponse = await fetch(`${baseUrl}/api/metrics/nodes/HK-01?window=24h`)
    const nodeBody = (await nodeResponse.json()) as {
      name: string
      metrics: {
        availability: number | null
        firstSampleAt: string | null
        lastSampleAt: string | null
        sampleCount: number
      } | null
    }

    assert.equal(nodeResponse.status, 200)
    assert.equal(nodeBody.name, 'HK-01')
    assert.equal(nodeBody.metrics?.availability, 1)
    assert.equal(nodeBody.metrics?.firstSampleAt, at(0))
    assert.equal(nodeBody.metrics?.lastSampleAt, at(0))
  } finally {
    server.close()
    storage.close()
  }
})

test('streams ready, snapshot and real auto-unlock events to live metrics clients', async () => {
  const storage = createStorage()
  const updates = new MetricsUpdateHub()
  const snapshot: MihomoProxySnapshot = {
    nodes: [],
    providerProxies: new Map(),
    providerTestUrls: new Map(),
    healthCheckedSmartGroups: new Set(),
    proxies: {
      Smart: { type: 'Smart', fixed: 'Unavailable', all: ['Unavailable', 'DIRECT'] },
      Unavailable: { type: 'Trojan', history: [{ time: at(0), delay: 0 }] },
    },
  }
  const guard = new AutoUnlockGuard({
    enabled: true,
    failureThreshold: 2,
    cooldownSeconds: 60,
    probeTestUrl: 'https://example.com',
    probeTimeoutMs: 5000,
    client: {
      getProxy: async () => snapshot.proxies.Smart,
      unfixedProxy: async () => true,
      probeNodeTarget: async () => {
        throw new Error('no active check needed')
      },
    },
    onUnlock: (event) => updates.publish({ type: 'auto_unlock', event }),
  })
  const server = createMetricsServer({
    autoUnlock: guard,
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 1,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    updates,
  })
  const baseUrl = await listen(server)
  const response = await fetch(`${baseUrl}/api/metrics/events`)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()

  try {
    assert.equal(response.status, 200)
    assert.match(decoder.decode((await reader.read()).value), /event: ready/)

    updates.publish({
      type: 'snapshot_ready',
      snapshotAt: at(2),
      windowSeconds: 24 * 60 * 60,
    })

    const eventChunk = decoder.decode((await reader.read()).value)
    assert.match(eventChunk, /event: snapshot_ready/)
    assert.match(eventChunk, /"snapshotAt":"2026-07-04T00:02:00.000Z"/)

    await guard.inspect(snapshot)
    snapshot.proxies.Unavailable.history = [{ time: at(1), delay: 0 }]
    await guard.inspect(snapshot)
    const unlockChunk = decoder.decode((await reader.read()).value)
    assert.match(unlockChunk, /event: auto_unlock/)
    assert.deepEqual(JSON.parse(unlockChunk.split('\n')[1].slice(6)), {
      type: 'auto_unlock',
      event: guard.getStatus().recentEvents[0],
    })
  } finally {
    await reader.cancel()
    server.close()
    storage.close()
  }
})

test('validates auto-unlock settings and persists only a changed switch to restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zashboardx-auto-unlock-settings-'))
  tempDirs.push(dir)
  const path = join(dir, 'metrics.sqlite')
  const storage = new MetricsStorage(path)
  storage.init()
  const metadata: [string, string][] = []
  const setMetadata = storage.setMetadata.bind(storage)
  storage.setMetadata = (key, value) => {
    metadata.push([key, value])
    setMetadata(key, value)
  }
  const guard = new AutoUnlockGuard({
    enabled: resolveAutoUnlockEnabled(true, storage.getMetadata(AUTO_UNLOCK_METADATA_KEY)),
    failureThreshold: 3,
    cooldownSeconds: 60,
    probeTestUrl: 'https://example.com',
    probeTimeoutMs: 5000,
    client: {
      getProxy: async () => {
        throw new Error('unexpected get')
      },
      unfixedProxy: async () => {
        throw new Error('unexpected delete')
      },
      probeNodeTarget: async () => {
        throw new Error('unexpected probe')
      },
    },
  })
  const server = createMetricsServer({
    storage,
    autoUnlock: guard,
    defaultWindowSeconds: 3600,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: 'test',
    },
  })
  const url = (await listen(server)) + '/api/metrics/auto-unlock'
  const post = (body: unknown) => fetch(url, { method: 'POST', body: JSON.stringify(body) })
  try {
    assert.deepEqual(await (await fetch(url)).json(), {
      enabled: true,
      failureThreshold: 3,
      cooldownSeconds: 60,
      trackedGroups: [],
      recentEvents: [],
    })
    for (const body of [null, {}, false, { enabled: 'false' }, { enabled: 0 }]) {
      assert.equal((await post(body)).status, 400)
    }
    assert.equal((await fetch(url, { method: 'POST', body: '{' })).status, 400)
    assert.equal((await post({ enabled: true })).status, 200)
    assert.deepEqual(metadata, [])
    const disabled = { ...guard.getStatus(), enabled: false }
    assert.deepEqual(await (await post({ enabled: false })).json(), disabled)
    assert.deepEqual(await (await post({ enabled: false })).json(), disabled)
    assert.deepEqual(metadata, [[AUTO_UNLOCK_METADATA_KEY, '0']])
    assert.equal(guard.enabled, false)
  } finally {
    server.close()
    storage.close()
  }

  const restarted = new MetricsStorage(path)
  restarted.init()
  try {
    assert.equal(
      resolveAutoUnlockEnabled(true, restarted.getMetadata(AUTO_UNLOCK_METADATA_KEY)),
      false,
    )
  } finally {
    restarted.close()
  }
})

test('accepts frontend latency samples and deduplicates repeated posts', async () => {
  const storage = createStorage()
  const server = createMetricsServer({
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)
  const sample = {
    nodeName: 'JP-01',
    testUrl: 'https://www.gstatic.com/generate_204',
    timestamp: at(5),
    delay: 121,
    success: true,
  }

  try {
    const firstPost = await fetch(`${baseUrl}/api/metrics/samples`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({ samples: [sample] }),
    })
    const firstBody = (await firstPost.json()) as { accepted: number; received: number }

    assert.equal(firstPost.status, 200)
    assert.equal(firstBody.received, 1)
    assert.equal(firstBody.accepted, 1)

    const duplicatePost = await fetch(`${baseUrl}/api/metrics/samples`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({ samples: [sample] }),
    })
    const duplicateBody = (await duplicatePost.json()) as { accepted: number; received: number }

    assert.equal(duplicatePost.status, 200)
    assert.equal(duplicateBody.received, 1)
    assert.equal(duplicateBody.accepted, 0)

    const nodeResponse = await fetch(`${baseUrl}/api/metrics/nodes/JP-01?window=24h`)
    const nodeBody = (await nodeResponse.json()) as {
      metrics: {
        availability: number | null
        lastDelay: number | null
        sampleCount: number
      } | null
    }

    assert.equal(nodeBody.metrics?.availability, 1)
    assert.equal(nodeBody.metrics?.lastDelay, 121)
    assert.equal(nodeBody.metrics?.sampleCount, 1)
  } finally {
    server.close()
    storage.close()
  }
})

test('serves one node 6h and 24h timelines from the bundle cache', async () => {
  const storage = createStorage()
  const nowMs = Date.parse(at(30))
  const timelineBundleCache = new MetricsTimelineBundleCache({
    loader: async ({ nodeName, nowMs: snapshotMs }) => {
      const timelines = storage.getNodeTimelineBundle(nodeName, snapshotMs)
      const snapshotAt = new Date(snapshotMs).toISOString()
      const withMetadata = (window: '6h' | '24h') => ({
        ...timelines[window],
        generatedAt: snapshotAt,
        nodeName,
        snapshotAt,
      })

      return {
        generatedAt: snapshotAt,
        nodeName,
        snapshotAt,
        timelines: {
          '6h': withMetadata('6h'),
          '24h': withMetadata('24h'),
        },
      }
    },
    refreshDebounceMs: 0,
    ttlMs: 30_000,
  })
  const server = createMetricsServer({
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 1,
      version: '0.1.0',
    },
    defaultWindowSeconds: 86_400,
    now: () => nowMs,
    timelineBundleCache,
  })
  const baseUrl = await listen(server)

  try {
    const response = await fetch(
      `${baseUrl}/api/metrics/timeline-bundle?node=${encodeURIComponent('HK-01')}`,
    )
    const body = (await response.json()) as MetricsTimelineBundleSnapshot

    assert.equal(response.status, 200)
    assert.equal(body.nodeName, 'HK-01')
    assert.equal(body.snapshotAt, at(30))
    assert.equal(body.timelines['6h'].buckets.length, 72)
    assert.equal(body.timelines['6h'].bucketSeconds, 300)
    assert.equal(body.timelines['24h'].buckets.length, 96)
    assert.equal(body.timelines['24h'].bucketSeconds, 900)

    const missingNodeResponse = await fetch(`${baseUrl}/api/metrics/timeline-bundle`)
    assert.equal(missingNodeResponse.status, 400)
  } finally {
    server.close()
    timelineBundleCache.stop()
    storage.close()
  }
})

test('marks a recently requested timeline bundle dirty after accepting a new sample', async () => {
  const storage = createStorage()
  let nowMs = Date.parse(at(30))
  let loadCount = 0
  const timelineBundleCache = new MetricsTimelineBundleCache({
    loader: async ({ nodeName, nowMs: snapshotMs }) => {
      loadCount += 1
      const timelines = storage.getNodeTimelineBundle(nodeName, snapshotMs)
      const snapshotAt = new Date(snapshotMs).toISOString()
      const withMetadata = (window: '6h' | '24h') => ({
        ...timelines[window],
        generatedAt: snapshotAt,
        nodeName,
        snapshotAt,
      })

      return {
        generatedAt: snapshotAt,
        nodeName,
        snapshotAt,
        timelines: {
          '6h': withMetadata('6h'),
          '24h': withMetadata('24h'),
        },
      }
    },
    now: () => nowMs,
    refreshDebounceMs: 0,
    ttlMs: 30_000,
  })
  const server = createMetricsServer({
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 1,
      version: '0.1.0',
    },
    defaultWindowSeconds: 86_400,
    now: () => nowMs,
    timelineBundleCache,
  })
  const baseUrl = await listen(server)

  try {
    await fetch(`${baseUrl}/api/metrics/timeline-bundle?node=HK-01`)
    assert.equal(loadCount, 1)

    nowMs = Date.parse(at(31))
    const postResponse = await fetch(`${baseUrl}/api/metrics/samples`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        samples: [
          {
            nodeName: 'HK-01',
            testUrl: 'https://example.com/new',
            timestamp: at(31),
            delay: 90,
            success: true,
          },
        ],
      }),
    })

    assert.equal(postResponse.status, 200)
    await waitFor(() => loadCount === 2)
    assert.equal(timelineBundleCache.peek('HK-01')?.snapshotAt, at(31))
  } finally {
    server.close()
    timelineBundleCache.stop()
    storage.close()
  }
})

test('serves recent samples for one node from the requested window', async () => {
  const storage = createStorage()
  const server = createMetricsServer({
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)

  storage.insertProbeSample({
    nodeName: 'HK-01',
    testUrl: 'https://example.com',
    timestamp: at(5),
    delay: 90,
    success: true,
  })
  storage.insertProbeSample({
    nodeName: 'HK-01',
    testUrl: 'https://example.com',
    timestamp: at(15),
    delay: null,
    success: false,
    errorType: 'timeout',
  })
  storage.insertProbeSample({
    nodeName: 'HK-01',
    testUrl: 'https://example.com',
    timestamp: at(20),
    delay: 100,
    success: true,
  })

  try {
    const response = await fetch(
      `${baseUrl}/api/metrics/samples?node=${encodeURIComponent('HK-01')}&window=15m&limit=30`,
    )
    const body = (await response.json()) as {
      nodeName: string
      samples: { delay: number | null; success: boolean; timestamp: string }[]
      windowSeconds: number
    }

    assert.equal(response.status, 200)
    assert.equal(body.nodeName, 'HK-01')
    assert.equal(body.windowSeconds, 15 * 60)
    assert.deepEqual(
      body.samples.map((sample) => ({
        delay: sample.delay,
        success: sample.success,
        timestamp: sample.timestamp,
      })),
      [
        { delay: null, success: false, timestamp: at(15) },
        { delay: 100, success: true, timestamp: at(20) },
      ],
    )
  } finally {
    server.close()
    storage.close()
  }
})

test('serves recent samples and timeline from one explicit snapshot cutoff', async () => {
  const storage = createStorage()
  const snapshotAt = at(25)

  storage.insertProbeSample({
    nodeName: 'HK-01',
    testUrl: 'https://example.com/older-than-window',
    timestamp: at(-61),
    delay: 401,
    success: true,
  })
  storage.insertProbeSample({
    nodeName: 'HK-01',
    testUrl: 'https://example.com/inside',
    timestamp: at(20),
    delay: 92,
    success: true,
  })
  storage.insertProbeSample({
    nodeName: 'HK-01',
    testUrl: 'https://example.com/after',
    timestamp: at(26),
    delay: 180,
    success: true,
  })

  const server = createMetricsServer({
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)

  try {
    const response = await fetch(
      `${baseUrl}/api/metrics/details?node=HK-01&window=1h&limit=30&asOf=${encodeURIComponent(snapshotAt)}`,
    )
    const body = (await response.json()) as {
      generatedAt: string
      snapshotAt: string
      samples: { timestamp: string }[]
      timeline: { buckets: { sampleCount: number }[] }
    }

    assert.equal(response.status, 200)
    assert.equal(body.generatedAt, snapshotAt)
    assert.equal(body.snapshotAt, snapshotAt)
    assert.deepEqual(
      body.samples.map((sample) => sample.timestamp),
      [at(0), at(20)],
    )
    assert.equal(
      body.timeline.buckets.reduce((total, bucket) => total + bucket.sampleCount, 0),
      2,
    )
  } finally {
    server.close()
    storage.close()
  }
})

test('serves detail snapshots from the asynchronous detail cache', async () => {
  const storage = createStorage()
  const snapshotAt = at(25)
  const detailsCache = new MetricsDetailsCache({
    loader: async (request) => ({
      generatedAt: snapshotAt,
      nodeName: request.nodeName,
      samples: storage.getRecentProbeSamples(
        request.nodeName,
        request.windowSeconds,
        request.limit,
        request.nowMs,
      ),
      snapshotAt,
      timeline: {
        bucketSeconds: request.windowSeconds / request.bucketCount,
        buckets: storage.getNodeTimeline(
          request.nodeName,
          request.windowSeconds,
          request.bucketCount,
          request.nowMs,
        ),
        generatedAt: snapshotAt,
        jitter: storage.getNodeJitter(request.nodeName, request.windowSeconds, request.nowMs),
        nodeName: request.nodeName,
        snapshotAt,
        windowSeconds: request.windowSeconds,
      },
    }),
    refreshDebounceMs: 0,
    ttlMs: 10_000,
  })
  const originalGetNodeDetails = storage.getNodeDetails.bind(storage)

  storage.getNodeDetails = () => {
    throw new Error('synchronous details read should not run')
  }

  const server = createMetricsServer({
    storage,
    detailsCache,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(snapshotAt),
  })
  const baseUrl = await listen(server)

  try {
    const response = await fetch(`${baseUrl}/api/metrics/details?node=HK-01&window=1h&limit=30`)
    const body = (await response.json()) as { snapshotAt: string; samples: unknown[] }

    assert.equal(response.status, 200)
    assert.equal(body.snapshotAt, snapshotAt)
    assert.equal(body.samples.length, 1)
  } finally {
    storage.getNodeDetails = originalGetNodeDetails
    detailsCache.stop()
    server.close()
    storage.close()
  }
})

test('requires a fresh cached snapshot for the complete one-hour raw timeline', async () => {
  const storage = createStorage()
  let nowMs = Date.parse(at(30))
  let loadCount = 0
  const detailsCache = new MetricsDetailsCache({
    loader: async (request) => {
      loadCount += 1
      const details = storage.getNodeDetails(
        request.nodeName,
        request.windowSeconds,
        request.bucketCount,
        request.limit,
        request.nowMs,
      )
      const snapshotAt = new Date(request.nowMs).toISOString()

      return {
        generatedAt: snapshotAt,
        nodeName: request.nodeName,
        samples: details.samples,
        snapshotAt,
        timeline: {
          bucketSeconds: request.windowSeconds / request.bucketCount,
          buckets: details.buckets,
          generatedAt: snapshotAt,
          jitter: details.jitter,
          nodeName: request.nodeName,
          snapshotAt,
          windowSeconds: request.windowSeconds,
        },
      }
    },
    now: () => nowMs,
    refreshDebounceMs: 0,
    ttlMs: 10_000,
  })
  const server = createMetricsServer({
    storage,
    detailsCache,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => nowMs,
  })
  const baseUrl = await listen(server)

  try {
    const first = await fetch(`${baseUrl}/api/metrics/details?node=HK-01&window=1h&limit=200`)
    assert.equal(first.status, 200)
    assert.equal(loadCount, 1)

    nowMs += 30_000
    const second = await fetch(`${baseUrl}/api/metrics/details?node=HK-01&window=1h&limit=200`)
    const body = (await second.json()) as { snapshotAt: string }

    assert.equal(second.status, 200)
    assert.equal(loadCount, 2)
    assert.equal(body.snapshotAt, new Date(nowMs).toISOString())
  } finally {
    detailsCache.stop()
    server.close()
    storage.close()
  }
})

test('serves cached node metrics and refreshes cache after accepted frontend samples', async () => {
  const storage = createStorage()
  const metricsCache = new MetricsAggregationCache({
    storage,
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
    refreshDebounceMs: 0,
    ttlMs: 10_000,
  })

  metricsCache.refresh()

  const server = createMetricsServer({
    storage,
    metricsCache,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)

  try {
    const firstResponse = await fetch(`${baseUrl}/api/metrics/nodes?window=24h`)
    const firstBody = (await firstResponse.json()) as {
      cached: boolean
      cacheGeneratedAt: string
      computeMs: number
      nodes: Record<string, { sampleCount: number }>
    }

    assert.equal(firstBody.cached, true)
    assert.equal(firstBody.nodes['HK-01'].sampleCount, 1)
    assert.equal(firstBody.nodes['JP-01'], undefined)
    assert.equal(typeof firstBody.cacheGeneratedAt, 'string')
    assert.equal(typeof firstBody.computeMs, 'number')

    await fetch(`${baseUrl}/api/metrics/samples`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        samples: [
          {
            nodeName: 'JP-01',
            testUrl: 'https://www.gstatic.com/generate_204',
            timestamp: at(5),
            delay: 121,
            success: true,
          },
        ],
      }),
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    const refreshedResponse = await fetch(`${baseUrl}/api/metrics/nodes?window=24h`)
    const refreshedBody = (await refreshedResponse.json()) as {
      nodes: Record<string, { sampleCount: number }>
    }

    assert.equal(refreshedBody.nodes['JP-01'].sampleCount, 1)
  } finally {
    metricsCache.stop()
    server.close()
    storage.close()
  }
})

test('marks active detail snapshots dirty after accepted frontend samples', async () => {
  const storage = createStorage()
  let detailLoadCount = 0
  const snapshotAt = at(30)
  const detailsCache = new MetricsDetailsCache({
    loader: async (request) => {
      detailLoadCount += 1
      const details = storage.getNodeDetails(
        request.nodeName,
        request.windowSeconds,
        request.bucketCount,
        request.limit,
        request.nowMs,
      )

      return {
        generatedAt: new Date(request.nowMs).toISOString(),
        nodeName: request.nodeName,
        samples: details.samples,
        snapshotAt: new Date(request.nowMs).toISOString(),
        timeline: {
          bucketSeconds: request.windowSeconds / request.bucketCount,
          buckets: details.buckets,
          generatedAt: new Date(request.nowMs).toISOString(),
          jitter: details.jitter,
          nodeName: request.nodeName,
          snapshotAt: new Date(request.nowMs).toISOString(),
          windowSeconds: request.windowSeconds,
        },
      }
    },
    now: () => Date.parse(snapshotAt),
    refreshDebounceMs: 0,
    ttlMs: 10_000,
  })
  const server = createMetricsServer({
    storage,
    detailsCache,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(snapshotAt),
  })
  const baseUrl = await listen(server)

  try {
    await fetch(`${baseUrl}/api/metrics/details?node=HK-01&window=24h&limit=30`)
    assert.equal(detailLoadCount, 1)

    await fetch(`${baseUrl}/api/metrics/samples`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        samples: [
          {
            nodeName: 'HK-01',
            testUrl: 'https://www.gstatic.com/generate_204',
            timestamp: at(5),
            delay: 88,
            success: true,
          },
        ],
      }),
    })
    await waitFor(() => detailLoadCount === 2)

    assert.equal(detailLoadCount, 2)
  } finally {
    detailsCache.stop()
    server.close()
    storage.close()
  }
})

test('falls back to stored node metrics while the metrics cache is still cold', async () => {
  const storage = createStorage()
  const metricsCache = new MetricsAggregationCache({
    storage,
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
    refreshDebounceMs: 0,
    ttlMs: 10_000,
  })
  const server = createMetricsServer({
    storage,
    metricsCache,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)

  try {
    const response = await fetch(`${baseUrl}/api/metrics/nodes?window=6h`)
    const body = (await response.json()) as {
      cached?: boolean
      fallback?: boolean
      nodes: Record<string, { sampleCount: number }>
      windowSeconds: number
    }

    assert.equal(response.status, 200)
    assert.equal(body.cached, false)
    assert.equal(body.fallback, true)
    assert.equal(body.windowSeconds, 6 * 60 * 60)
    assert.equal(body.nodes['HK-01'].sampleCount, 1)
  } finally {
    metricsCache.stop()
    server.close()
    storage.close()
  }
})

test('serves fixed timeline profiles for a Unicode node name', async () => {
  const storage = createStorage()
  const nodeName = '\ud83c\udded\ud83c\uddf0 HKG \u9999\u6e2f 07 [\u4e3b]'

  storage.insertProbeSample({
    nodeName,
    testUrl: 'https://example.com',
    timestamp: at(30),
    delay: 95,
    success: true,
  })
  storage.insertProbeSample({
    nodeName,
    testUrl: 'https://example.com',
    timestamp: at(29),
    delay: 85,
    success: true,
  })

  const server = createMetricsServer({
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 15 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)

  try {
    const cases = [
      { window: '1h', windowSeconds: 3_600, bucketSeconds: 60, bucketCount: 60 },
      { window: '6h', windowSeconds: 21_600, bucketSeconds: 300, bucketCount: 72 },
      { window: '24h', windowSeconds: 86_400, bucketSeconds: 900, bucketCount: 96 },
    ]

    for (const timelineCase of cases) {
      const response = await fetch(
        `${baseUrl}/api/metrics/timeline?node=${encodeURIComponent(nodeName)}&window=${timelineCase.window}`,
      )
      const body = (await response.json()) as {
        bucketSeconds: number
        buckets: { sampleCount: number }[]
        generatedAt: string
        jitter: number | null
        nodeName: string
        windowSeconds: number
      }

      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(body.windowSeconds, timelineCase.windowSeconds)
      assert.equal(body.generatedAt, at(30))
      assert.equal(body.nodeName, nodeName)
      assert.equal(body.jitter, 10)
      assert.equal(body.bucketSeconds, timelineCase.bucketSeconds)
      assert.equal(body.buckets.length, timelineCase.bucketCount)
      assert.equal(body.buckets[timelineCase.bucketCount - 1].sampleCount, 2)
    }
  } finally {
    server.close()
    storage.close()
  }
})

test('validates timeline requests and retains the global method check', async () => {
  const storage = createStorage()
  const server = createMetricsServer({
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)

  try {
    const missingNodeResponse = await fetch(`${baseUrl}/api/metrics/timeline?window=24h`)
    const missingNodeBody = (await missingNodeResponse.json()) as { error: string }

    assert.equal(missingNodeResponse.status, 400)
    assert.equal(missingNodeResponse.headers.get('cache-control'), 'no-store')
    assert.equal(missingNodeBody.error, 'invalid_node')

    const longNodeResponse = await fetch(
      `${baseUrl}/api/metrics/timeline?node=${'x'.repeat(513)}&window=24h`,
    )
    const longNodeBody = (await longNodeResponse.json()) as { error: string }

    assert.equal(longNodeResponse.status, 400)
    assert.equal(longNodeBody.error, 'invalid_node')

    const sevenDayResponse = await fetch(`${baseUrl}/api/metrics/timeline?node=HK-01&window=7d`)
    const sevenDayBody = (await sevenDayResponse.json()) as {
      bucketSeconds: number
      buckets: unknown[]
      windowSeconds: number
    }

    assert.equal(sevenDayResponse.status, 200)
    assert.equal(sevenDayBody.windowSeconds, 604_800)
    assert.equal(sevenDayBody.bucketSeconds, 900)
    assert.equal(sevenDayBody.buckets.length, 672)

    const unsupportedWindowResponse = await fetch(
      `${baseUrl}/api/metrics/timeline?node=HK-01&window=8d`,
    )
    const unsupportedWindowBody = (await unsupportedWindowResponse.json()) as { error: string }

    assert.equal(unsupportedWindowResponse.status, 400)
    assert.equal(unsupportedWindowBody.error, 'unsupported_window')

    const postResponse = await fetch(`${baseUrl}/api/metrics/timeline?node=HK-01&window=24h`, {
      method: 'POST',
    })
    const postBody = (await postResponse.json()) as { error: string }

    assert.equal(postResponse.status, 405)
    assert.equal(postResponse.headers.get('cache-control'), 'no-store')
    assert.equal(postBody.error, 'method_not_allowed')
  } finally {
    server.close()
    storage.close()
  }
})

test('serves bounded raw bucket samples for a Unicode node name', async () => {
  const storage = createStorage()
  const nodeName = '\ud83c\udded\ud83c\uddf0 HKG \u9999\u6e2f 07 [\u4e3b]'
  const start = at(10)
  const end = at(15)

  storage.insertProbeSample({
    nodeName,
    testUrl: 'https://example.com/start',
    timestamp: start,
    delay: 51,
    success: true,
  })
  storage.insertProbeSample({
    nodeName,
    testUrl: 'https://example.com/inside',
    timestamp: at(12),
    delay: 52,
    success: true,
  })
  storage.insertProbeSample({
    nodeName,
    testUrl: 'https://example.com/end',
    timestamp: end,
    delay: 53,
    success: true,
  })

  const server = createMetricsServer({
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)

  try {
    const response = await fetch(
      `${baseUrl}/api/metrics/bucket-samples?node=${encodeURIComponent(nodeName)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`,
    )
    const body = (await response.json()) as {
      end: string
      generatedAt: string
      nodeName: string
      samples: { delay: number | null; timestamp: string }[]
      start: string
      truncated: boolean
    }

    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(body.nodeName, nodeName)
    assert.equal(body.start, start)
    assert.equal(body.end, end)
    assert.equal(body.generatedAt, at(30))
    assert.deepEqual(
      body.samples.map((sample) => ({ delay: sample.delay, timestamp: sample.timestamp })),
      [
        { delay: 51, timestamp: start },
        { delay: 52, timestamp: at(12) },
      ],
    )
    assert.equal(body.truncated, false)
  } finally {
    server.close()
    storage.close()
  }
})

test('validates bounded raw bucket sample requests and retains the global method check', async () => {
  const storage = createStorage()
  const start = at(10)
  const end = at(15)
  const server = createMetricsServer({
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)

  try {
    const emptyResponse = await fetch(
      `${baseUrl}/api/metrics/bucket-samples?node=Empty&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`,
    )
    const emptyBody = (await emptyResponse.json()) as {
      samples: unknown[]
      truncated: boolean
    }

    assert.equal(emptyResponse.status, 200)
    assert.equal(emptyResponse.headers.get('cache-control'), 'no-store')
    assert.deepEqual(emptyBody.samples, [])
    assert.equal(emptyBody.truncated, false)

    const invalidTimestampResponse = await fetch(
      `${baseUrl}/api/metrics/bucket-samples?node=HK-01&start=not-a-timestamp&end=${encodeURIComponent(end)}`,
    )
    const reversedBoundsResponse = await fetch(
      `${baseUrl}/api/metrics/bucket-samples?node=HK-01&start=${encodeURIComponent(end)}&end=${encodeURIComponent(start)}`,
    )
    const oversizedIntervalResponse = await fetch(
      `${baseUrl}/api/metrics/bucket-samples?node=HK-01&start=${encodeURIComponent(at(0))}&end=${encodeURIComponent(at(16))}`,
    )
    const missingNodeResponse = await fetch(
      `${baseUrl}/api/metrics/bucket-samples?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`,
    )
    const longNodeResponse = await fetch(
      `${baseUrl}/api/metrics/bucket-samples?node=${'x'.repeat(513)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`,
    )
    const postResponse = await fetch(
      `${baseUrl}/api/metrics/bucket-samples?node=HK-01&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`,
      { method: 'POST' },
    )

    for (const response of [
      invalidTimestampResponse,
      reversedBoundsResponse,
      oversizedIntervalResponse,
      missingNodeResponse,
      longNodeResponse,
    ]) {
      assert.equal(response.status, 400)
      assert.equal(response.headers.get('cache-control'), 'no-store')
    }
    assert.equal(postResponse.status, 405)
    assert.equal(postResponse.headers.get('cache-control'), 'no-store')
  } finally {
    server.close()
    storage.close()
  }
})

test('rejects parseable non-ISO and rollover-invalid bucket sample bounds', async () => {
  const storage = createStorage()
  const server = createMetricsServer({
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)

  try {
    const responses = await Promise.all([
      fetch(
        `${baseUrl}/api/metrics/bucket-samples?node=HK-01&start=${encodeURIComponent('July 4, 2026 00:10:00 UTC')}&end=${encodeURIComponent(at(15))}`,
      ),
      fetch(
        `${baseUrl}/api/metrics/bucket-samples?node=HK-01&start=${encodeURIComponent('2026-02-30T00:00:00.000Z')}&end=${encodeURIComponent('2026-03-02T00:15:00.000Z')}`,
      ),
    ])

    for (const response of responses) {
      assert.equal(response.status, 400)
      assert.equal(response.headers.get('cache-control'), 'no-store')
    }
  } finally {
    server.close()
    storage.close()
  }
})

test('limits raw bucket sample responses to 200 records', async () => {
  const storage = createStorage()
  const start = at(10)
  const end = at(15)

  for (let index = 0; index < 201; index += 1) {
    storage.insertProbeSample({
      nodeName: 'HK-01',
      testUrl: `https://example.com/${index}`,
      timestamp: start,
      delay: index + 1,
      success: true,
    })
  }

  const server = createMetricsServer({
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)

  try {
    const response = await fetch(
      `${baseUrl}/api/metrics/bucket-samples?node=HK-01&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`,
    )
    const body = (await response.json()) as {
      samples: { delay: number | null }[]
      truncated: boolean
    }

    assert.equal(response.status, 200)
    assert.equal(body.samples.length, 200)
    assert.equal(body.samples[0].delay, 1)
    assert.equal(body.samples[199].delay, 200)
    assert.equal(body.truncated, true)
  } finally {
    server.close()
    storage.close()
  }
})

test('returns 404 for unknown metric routes', async () => {
  const storage = createStorage()
  const server = createMetricsServer({
    storage,
    health: {
      ok: true,
      mihomoReachable: true,
      running: false,
      lastProbeAt: null,
      lastProbeError: null,
      lastProbeNodeCount: 0,
      version: '0.1.0',
    },
    defaultWindowSeconds: 24 * 60 * 60,
    now: () => Date.parse(at(30)),
  })
  const baseUrl = await listen(server)

  try {
    const response = await fetch(`${baseUrl}/api/metrics/unknown`)

    assert.equal(response.status, 404)
  } finally {
    server.close()
    storage.close()
  }
})
