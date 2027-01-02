import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  fetchAutoUnlockStatusAPI,
  openProxyMetricsEvents,
  updateAutoUnlockEnabledAPI,
  type AutoUnlockEvent,
  type ProxyMetricsSnapshotReadyEvent,
} from '../../api/metricsHelper.ts'
import {
  autoUnlockAvailable,
  autoUnlockStatus,
  hasProxyMetricsOneHourSamplesReady,
  latestAutoUnlockEvent,
  proxyMetricsDetailsMap,
  proxyMetricsLastEventAt,
  proxyMetricsLiveConnected,
  proxyMetricsOneHourSamplesReadyMap,
  proxyMetricsSamplesMap,
  proxyMetricsSamplesSnapshotMap,
  proxyMetricsUpdatedAt,
  refreshAutoUnlockStatus,
  refreshProxyMetrics,
  refreshProxyMetricsDetails,
  setAutoUnlockEnabled,
  startProxyMetricsLiveUpdates,
} from '../../store/proxyMetrics.ts'
import { escapeHtml } from '../escapeHtml.ts'

type Listener = (event: { data: string }) => void

class FakeEventSource {
  static latest: FakeEventSource | undefined
  readonly url: string
  readonly listeners = new Map<string, Listener[]>()
  closed = false
  onerror: (() => void) | null = null
  onopen: (() => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeEventSource.latest = this
  }

  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  close() {
    this.closed = true
  }

  emit(type: string, data: unknown) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: JSON.stringify(data) })
    }
  }
}

const proxiesPageSource = readFileSync(
  new URL('../../views/ProxiesPage.vue', import.meta.url),
  'utf8',
)

const unlockEvent: AutoUnlockEvent = {
  id: 'unlock-1',
  timestamp: '2026-08-11T02:00:00.000Z',
  groupName: 'US & EU',
  groupType: 'Smart',
  fixedMember: 'Selector',
  resolvedTarget: '<node "test">',
  failureCount: 3,
  reason: 'target_unavailable',
  healthyAlternative: 'Backup',
  healthyAlternativeTarget: 'Backup node',
}

test('validates auto-unlock SSE alongside the existing snapshot stream', () => {
  const events: AutoUnlockEvent[] = []
  const close = openProxyMetricsEvents(
    () => undefined,
    undefined,
    FakeEventSource,
    (event) => events.push(event),
  )
  const stream = FakeEventSource.latest!
  stream.emit('auto_unlock', null)
  stream.emit('auto_unlock', {
    type: 'auto_unlock',
    event: { ...unlockEvent, timestamp: 'invalid' },
  })
  stream.emit('auto_unlock', { type: 'auto_unlock', event: { ...unlockEvent, groupName: 123 } })
  stream.emit('auto_unlock', { type: 'auto_unlock', event: unlockEvent })
  close()
  assert.deepEqual(events, [unlockEvent])
  assert.ok(stream.closed)
})

test('escapes the group and resolved target before showing an HTML notification', () => {
  assert.equal(escapeHtml('&<>"\''), '&amp;&lt;&gt;&quot;&#39;')
  assert.equal(escapeHtml(unlockEvent.groupName), 'US &amp; EU')
  assert.equal(escapeHtml(unlockEvent.resolvedTarget), '&lt;node &quot;test&quot;&gt;')
  assert.match(proxiesPageSource, /watch\(\s*latestAutoUnlockEvent,[\s\S]*?fetchProxies\(\)/)
  assert.match(
    proxiesPageSource,
    /group: escapeHtml\(event\.groupName\), target: escapeHtml\(event\.resolvedTarget\)/,
  )
})

test('gets and updates the auto-unlock switch, handling 404 and static HTML gracefully', async (t) => {
  const status = {
    enabled: true,
    failureThreshold: 3,
    cooldownSeconds: 60,
    trackedGroups: [],
    recentEvents: [],
  }
  const fetchMock = t.mock.method(globalThis, 'fetch', async (input, options) => {
    assert.equal(input, '/api/metrics/auto-unlock')
    if (options?.method === 'POST') {
      assert.equal(new Headers(options.headers).get('content-type'), 'application/json')
      assert.deepEqual(JSON.parse(String(options.body)), { enabled: false })
      return Response.json({ ...status, enabled: false })
    }
    return Response.json(status)
  })
  assert.deepEqual(await fetchAutoUnlockStatusAPI(), status)
  assert.deepEqual(await updateAutoUnlockEnabledAPI(false), { ...status, enabled: false })
  await refreshAutoUnlockStatus()
  assert.equal(autoUnlockAvailable.value, true)
  await setAutoUnlockEnabled(false)
  assert.equal(autoUnlockStatus.value?.enabled, false)

  const close = startProxyMetricsLiveUpdates({ EventSourceConstructor: FakeEventSource })
  try {
    FakeEventSource.latest!.emit('auto_unlock', { type: 'auto_unlock', event: unlockEvent })
    assert.deepEqual(latestAutoUnlockEvent.value, unlockEvent)
    assert.deepEqual(autoUnlockStatus.value?.recentEvents, [unlockEvent])
  } finally {
    close()
  }

  fetchMock.mock.mockImplementationOnce(async () => new Response(null, { status: 404 }))
  assert.equal(await refreshAutoUnlockStatus(), null)
  assert.equal(autoUnlockAvailable.value, false)
  assert.equal(autoUnlockStatus.value, null)
  fetchMock.mock.mockImplementationOnce(async () => new Response('<html></html>'))
  assert.equal(await fetchAutoUnlockStatusAPI(), null)
  fetchMock.mock.mockImplementationOnce(async () => {
    throw new Error('offline')
  })
  assert.equal(await updateAutoUnlockEnabledAPI(false), null)
})

const detailsResponse = (
  nodeName: string,
  snapshotAt: string,
  delay: number,
  sampleTimestamp = '2026-08-11T08:55:34.000Z',
  timelineWindow: '1h' | '24h' = '24h',
) => {
  const endMs = Date.parse(snapshotAt)
  const profile =
    timelineWindow === '1h'
      ? { bucketCount: 60, bucketSeconds: 60, windowSeconds: 3_600 }
      : { bucketCount: 96, bucketSeconds: 15 * 60, windowSeconds: 86_400 }
  const buckets = Array.from({ length: profile.bucketCount }, (_, index) => {
    const start = new Date(
      endMs - (profile.bucketCount - index) * profile.bucketSeconds * 1000,
    ).toISOString()
    const end = new Date(
      endMs - (profile.bucketCount - index - 1) * profile.bucketSeconds * 1000,
    ).toISOString()
    const hasSample = index === profile.bucketCount - 1

    return {
      avgDelay: hasSample ? delay : null,
      end,
      failureCount: 0,
      jitter: null,
      maxDelay: hasSample ? delay : null,
      minDelay: hasSample ? delay : null,
      sampleCount: hasSample ? 1 : 0,
      start,
      successCount: hasSample ? 1 : 0,
    }
  })

  return {
    generatedAt: snapshotAt,
    nodeName,
    samples: [
      {
        delay,
        nodeName,
        success: true,
        testUrl: 'https://example.com',
        timestamp: sampleTimestamp,
      },
    ],
    snapshotAt,
    timeline: {
      bucketSeconds: profile.bucketSeconds,
      buckets,
      generatedAt: snapshotAt,
      jitter: null,
      nodeName,
      snapshotAt,
      windowSeconds: profile.windowSeconds,
    },
  }
}

test('opens the metrics event stream and validates snapshot events', () => {
  const received: ProxyMetricsSnapshotReadyEvent[] = []
  const states: boolean[] = []
  const close = openProxyMetricsEvents(
    (event) => received.push(event),
    (connected) => states.push(connected),
    FakeEventSource,
  )
  const source = FakeEventSource.latest!

  assert.equal(source.url, '/api/metrics/events')
  source.onopen?.()
  source.emit('snapshot_ready', {
    snapshotAt: '2026-08-11T02:00:00.000Z',
    type: 'snapshot_ready',
    windowSeconds: 86_400,
  })
  source.emit('snapshot_ready', { type: 'snapshot_ready', windowSeconds: 86_400 })
  source.onerror?.()
  close()

  assert.deepEqual(received, [
    {
      snapshotAt: '2026-08-11T02:00:00.000Z',
      type: 'snapshot_ready',
      windowSeconds: 86_400,
    },
  ])
  assert.deepEqual(states, [true, false])
  assert.equal(source.closed, true)
})

test('refreshes the shared metrics snapshot only for newer live events', async () => {
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  let fetchCount = 0

  Object.assign(globalThis, {
    fetch: async () => {
      fetchCount += 1
      return new Response(
        JSON.stringify({
          generatedAt: '2026-08-11T02:03:00.000Z',
          nodes: {},
          windowSeconds: 86_400,
        }),
        { status: 200 },
      )
    },
    window: globalThis,
  })

  const respond = globalThis.fetch
  globalThis.fetch = async () =>
    Response.json({
      generatedAt: '2026-08-11T02:00:00.000Z',
      nodes: {},
      windowSeconds: 86_400,
    })
  await refreshProxyMetrics({ force: true })
  globalThis.fetch = respond
  proxyMetricsLiveConnected.value = false
  const stop = startProxyMetricsLiveUpdates({ EventSourceConstructor: FakeEventSource })
  const source = FakeEventSource.latest!

  try {
    source.emit('snapshot_ready', {
      snapshotAt: '2026-08-11T01:59:00.000Z',
      type: 'snapshot_ready',
      windowSeconds: 86_400,
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(fetchCount, 0)

    source.emit('snapshot_ready', {
      snapshotAt: '2026-08-11T02:03:00.000Z',
      type: 'snapshot_ready',
      windowSeconds: 86_400,
    })
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(fetchCount, 1)
    assert.equal(proxyMetricsUpdatedAt.value, Date.parse('2026-08-11T02:03:00.000Z'))
  } finally {
    stop()
    Object.assign(globalThis, {
      fetch: originalFetch,
      window: originalWindow,
    })
  }
})

test('queues one catch-up refresh when a newer event arrives during an older snapshot request', async () => {
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const originalUpdatedAt = proxyMetricsUpdatedAt.value
  const originalEventAt = proxyMetricsLastEventAt.value
  const oldSnapshotAt = '2026-08-11T03:01:00.000Z'
  const intermediateSnapshotAt = '2026-08-11T03:02:00.000Z'
  const newSnapshotAt = '2026-08-11T03:03:00.000Z'
  let fetchCount = 0
  let resolveOldSnapshot: ((response: Response) => void) | undefined

  Object.assign(globalThis, {
    fetch: async () => {
      fetchCount += 1

      if (fetchCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveOldSnapshot = resolve
        })
      }

      return new Response(
        JSON.stringify({ generatedAt: newSnapshotAt, nodes: {}, windowSeconds: 86_400 }),
        { status: 200 },
      )
    },
    window: globalThis,
  })

  proxyMetricsUpdatedAt.value = Date.parse('2026-08-11T02:00:00.000Z')
  proxyMetricsLastEventAt.value = 0
  const stop = startProxyMetricsLiveUpdates({ EventSourceConstructor: FakeEventSource })
  const source = FakeEventSource.latest!

  try {
    const oldRequest = refreshProxyMetrics({ force: true })

    source.emit('snapshot_ready', {
      snapshotAt: intermediateSnapshotAt,
      type: 'snapshot_ready',
      windowSeconds: 86_400,
    })
    source.emit('snapshot_ready', {
      snapshotAt: newSnapshotAt,
      type: 'snapshot_ready',
      windowSeconds: 86_400,
    })
    assert.equal(fetchCount, 1, 'the in-flight request should be shared, not duplicated')

    resolveOldSnapshot?.(
      new Response(
        JSON.stringify({ generatedAt: oldSnapshotAt, nodes: {}, windowSeconds: 86_400 }),
        { status: 200 },
      ),
    )
    await oldRequest

    for (
      let attempt = 0;
      attempt < 10 && proxyMetricsUpdatedAt.value !== Date.parse(newSnapshotAt);
      attempt += 1
    ) {
      await new Promise((resolve) => setImmediate(resolve))
    }

    assert.equal(fetchCount, 2, 'a newer event should cause one coalesced catch-up request')
    assert.equal(proxyMetricsUpdatedAt.value, Date.parse(newSnapshotAt))
  } finally {
    stop()
    proxyMetricsUpdatedAt.value = originalUpdatedAt
    proxyMetricsLastEventAt.value = originalEventAt
    Object.assign(globalThis, {
      fetch: originalFetch,
      window: originalWindow,
    })
  }
})

test('starts live metrics with the proxy page and keeps polling as fallback', () => {
  assert.match(proxiesPageSource, /refreshProxyMetrics/)
  assert.match(proxiesPageSource, /startProxyMetricsLiveUpdates/)
  assert.match(proxiesPageSource, /from '@\/store\/proxyMetrics'/)
  assert.match(proxiesPageSource, /stopMetricsLiveUpdates = startProxyMetricsLiveUpdates\(\)/)
  assert.match(proxiesPageSource, /metricsRefreshTimer = setInterval\([\s\S]*refreshProxyMetrics/)
  assert.match(proxiesPageSource, /stopMetricsLiveUpdates\?\.\(\)/)
})

test('does not let a detail refresh replace the shared recent samples', async () => {
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const nodeName = 'KUMA-STALE-01'
  const key = `1h\n200\n${nodeName}`
  const currentSample = {
    delay: 57,
    nodeName,
    success: true,
    testUrl: 'https://example.com',
    timestamp: '2026-08-11T09:02:00.000Z',
  }

  proxyMetricsSamplesMap.value = {
    ...proxyMetricsSamplesMap.value,
    [key]: [currentSample],
  }

  Object.assign(globalThis, {
    fetch: async () =>
      new Response(JSON.stringify(detailsResponse(nodeName, '2026-08-11T09:03:00.000Z', 63)), {
        status: 200,
      }),
    window: globalThis,
  })

  try {
    await refreshProxyMetricsDetails(nodeName, {
      force: true,
      snapshotAt: '2026-08-11T09:03:00.000Z',
      window: '24h',
    })

    assert.equal(proxyMetricsSamplesMap.value[key]?.at(-1)?.delay, 57)
  } finally {
    delete proxyMetricsSamplesMap.value[key]
    Object.assign(globalThis, {
      fetch: originalFetch,
      window: originalWindow,
    })
  }
})

test('promotes a newer detail snapshot into the shared recent samples', async () => {
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const nodeName = 'KUMA-LIVE-01'
  const key = `1h\n200\n${nodeName}`
  const currentSample = {
    delay: 57,
    nodeName,
    success: true,
    testUrl: 'https://example.com',
    timestamp: '2026-08-11T09:02:00.000Z',
  }

  proxyMetricsSamplesMap.value = {
    ...proxyMetricsSamplesMap.value,
    [key]: [currentSample],
  }

  Object.assign(globalThis, {
    fetch: async () =>
      new Response(
        JSON.stringify(
          detailsResponse(nodeName, '2026-08-11T09:04:00.000Z', 63, '2026-08-11T09:04:00.000Z'),
        ),
        { status: 200 },
      ),
    window: globalThis,
  })

  try {
    await refreshProxyMetricsDetails(nodeName, {
      force: true,
      snapshotAt: '2026-08-11T09:04:00.000Z',
      window: '24h',
    })

    assert.equal(proxyMetricsSamplesMap.value[key]?.at(-1)?.delay, 63)
  } finally {
    delete proxyMetricsSamplesMap.value[key]
    Object.assign(globalThis, {
      fetch: originalFetch,
      window: originalWindow,
    })
  }
})

test('marks a one-hour raw list ready only after its complete detail snapshot arrives', async () => {
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const nodeName = 'KUMA-ONE-HOUR-READY-01'
  const samplesKey = `1h\n200\n${nodeName}`
  const detailsKey = `1h\n${nodeName}`

  assert.equal(hasProxyMetricsOneHourSamplesReady(nodeName), false)

  Object.assign(globalThis, {
    fetch: async () =>
      new Response(
        JSON.stringify(
          detailsResponse(
            nodeName,
            '2026-08-11T09:04:00.000Z',
            63,
            '2026-08-11T09:04:00.000Z',
            '1h',
          ),
        ),
        { status: 200 },
      ),
    window: globalThis,
  })

  try {
    await refreshProxyMetricsDetails(nodeName, {
      force: true,
      limit: 200,
      snapshotAt: '2026-08-11T09:04:00.000Z',
      window: '1h',
    })

    assert.equal(proxyMetricsSamplesMap.value[samplesKey]?.at(-1)?.delay, 63)
    assert.equal(hasProxyMetricsOneHourSamplesReady(nodeName), true)
  } finally {
    delete proxyMetricsDetailsMap.value[detailsKey]
    delete proxyMetricsOneHourSamplesReadyMap.value[samplesKey]
    delete proxyMetricsSamplesMap.value[samplesKey]
    Object.assign(globalThis, {
      fetch: originalFetch,
      window: originalWindow,
    })
  }
})

test('hydrates a complete one-hour cache from an older detail snapshot without losing the live tail', async () => {
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const nodeName = 'KUMA-ONE-HOUR-STALE-READY-01'
  const samplesKey = `1h\n200\n${nodeName}`
  const currentSample = {
    delay: 57,
    nodeName,
    success: true,
    testUrl: 'https://example.com',
    timestamp: '2026-08-11T09:05:00.000Z',
  }

  proxyMetricsSamplesMap.value = {
    ...proxyMetricsSamplesMap.value,
    [samplesKey]: [currentSample],
  }
  proxyMetricsSamplesSnapshotMap.value = {
    ...proxyMetricsSamplesSnapshotMap.value,
    [samplesKey]: '2026-08-11T09:05:00.000Z',
  }
  Object.assign(globalThis, {
    fetch: async () =>
      new Response(
        JSON.stringify(
          detailsResponse(
            nodeName,
            '2026-08-11T09:04:00.000Z',
            63,
            '2026-08-11T09:04:00.000Z',
            '1h',
          ),
        ),
        { status: 200 },
      ),
    window: globalThis,
  })

  try {
    await refreshProxyMetricsDetails(nodeName, {
      force: true,
      limit: 200,
      window: '1h',
    })

    assert.deepEqual(
      proxyMetricsSamplesMap.value[samplesKey]?.map((sample) => sample.delay),
      [63, 57],
    )
    assert.equal(proxyMetricsSamplesSnapshotMap.value[samplesKey], '2026-08-11T09:05:00.000Z')
    assert.equal(hasProxyMetricsOneHourSamplesReady(nodeName), true)
  } finally {
    delete proxyMetricsOneHourSamplesReadyMap.value[samplesKey]
    delete proxyMetricsSamplesMap.value[samplesKey]
    delete proxyMetricsSamplesSnapshotMap.value[samplesKey]
    Object.assign(globalThis, {
      fetch: originalFetch,
      window: originalWindow,
    })
  }
})

test('keeps an older complete detail snapshot for the chart without rolling back shared samples', async () => {
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const nodeName = 'KUMA-STALE-02'
  const detailsKey = `24h\n${nodeName}`
  const samplesKey = `1h\n200\n${nodeName}`
  const currentSample = {
    delay: 57,
    nodeName,
    success: true,
    testUrl: 'https://example.com',
    timestamp: '2026-08-11T09:02:00.000Z',
  }

  proxyMetricsUpdatedAt.value = Date.parse('2026-08-11T09:02:00.000Z')
  proxyMetricsSamplesMap.value = {
    ...proxyMetricsSamplesMap.value,
    [samplesKey]: [currentSample],
  }
  Object.assign(globalThis, {
    fetch: async () =>
      new Response(JSON.stringify(detailsResponse(nodeName, '2026-08-11T09:01:00.000Z', 63)), {
        status: 200,
      }),
    window: globalThis,
  })

  try {
    const details = await refreshProxyMetricsDetails(nodeName, {
      force: true,
      snapshotAt: '2026-08-11T09:02:00.000Z',
      window: '24h',
    })

    assert.equal(details?.snapshotAt, '2026-08-11T09:01:00.000Z')
    assert.equal(proxyMetricsDetailsMap.value[detailsKey]?.timeline.buckets.length, 96)
    assert.equal(proxyMetricsSamplesMap.value[samplesKey]?.at(-1)?.delay, 57)
  } finally {
    delete proxyMetricsDetailsMap.value[detailsKey]
    delete proxyMetricsSamplesMap.value[samplesKey]
    proxyMetricsUpdatedAt.value = 0
    Object.assign(globalThis, {
      fetch: originalFetch,
      window: originalWindow,
    })
  }
})

test('does not let an older detail response replace a newer cached detail snapshot', async () => {
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const nodeName = 'KUMA-STALE-03'
  const detailsKey = `24h\n${nodeName}`
  const newerDetails = detailsResponse(nodeName, '2026-08-11T09:04:00.000Z', 64)

  proxyMetricsDetailsMap.value = {
    ...proxyMetricsDetailsMap.value,
    [detailsKey]: newerDetails,
  }
  Object.assign(globalThis, {
    fetch: async () =>
      new Response(JSON.stringify(detailsResponse(nodeName, '2026-08-11T09:03:00.000Z', 63)), {
        status: 200,
      }),
    window: globalThis,
  })

  try {
    const details = await refreshProxyMetricsDetails(nodeName, {
      force: true,
      snapshotAt: '2026-08-11T09:05:00.000Z',
      window: '24h',
    })

    assert.equal(details?.snapshotAt, '2026-08-11T09:04:00.000Z')
    assert.equal(details?.samples.at(-1)?.delay, 64)
  } finally {
    delete proxyMetricsDetailsMap.value[detailsKey]
    Object.assign(globalThis, {
      fetch: originalFetch,
      window: originalWindow,
    })
  }
})
