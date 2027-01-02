import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { beforeEach, test } from 'node:test'
import ts from 'typescript'
import { computed, ref } from 'vue'
import type { ProxyMetricsNode, ProxyMetricsSample } from '../../api/metricsHelper.ts'
import type { Proxy, ProxyProvider } from '../../types/index.d.ts'

const settings = {
  automaticDisconnection: ref(false),
  iconReflectList: ref([]),
  IPv6test: ref(false),
  speedtestMode: ref('dashboard'),
  speedtestTimeout: ref(2000),
  groupTestUrls: ref<{ name: string; url: string }[]>([]),
  independentLatencyTest: ref(true),
  speedtestUrl: ref(''),
  hideUnavailableProxies: ref(false),
  proxyGroupFilterMap: ref({}),
  proxySortType: ref('defaultsort'),
  useSmartGroupSort: ref(false),
  proxySearchMode: ref('group'),
  proxyProviderSearchMode: ref('group'),
  customCSS: ref(''),
  customThemes: ref([]),
  lowLatency: ref(100),
  mediumLatency: ref(300),
  proxyChainDirection: ref('normal'),
  splitOverviewPage: ref(false),
}
const smartOrderMap = ref({})
const smartWeightsMap = ref({})
const activeConnections = ref<
  { id?: string; chains: string[]; downloadSpeed: number; uploadSpeed: number }[]
>([])
const supportsIndependent = ref(true)
const src = new URL('../../', import.meta.url)
const proxiesFacadeUrl = new URL('assembly/proxies/index.ts', src)
const noop = () => {}
const kernel = {
  proxies: {} as Record<string, Proxy>,
  calls: [] as { name: string; url: string; group?: boolean }[],
  groupResults: {} as Record<string, number>,
  delay: 185,
  selections: [] as { group: string; member: string }[],
  unlocks: [] as string[],
  disconnected: [] as string[],
  beforeUnlock: async () => {},
  beforeProbe: () => {},
}
const unlockGroup = (name: string) => {
  const group = kernel.proxies[name]
  if (!group.fixed) return
  group.fixed = ''
  group.now = group.type === 'Smart' ? 'Smart - Select' : (group.all?.[0] ?? '')
}
const recordKernelProbe = (name: string, url: string, delay: number) => {
  const target = kernel.proxies[name]
  if (!target) return
  const item = { time: new Date().toISOString(), delay }
  target.history.push(item)
  const bucket = (target.extra[url] ??= { history: [], alive: false })
  bucket.history.push(item)
  bucket.alive = delay > 0
}

// Run the actual state, Metrics store and composable with in-memory settings and connections.
const modules = {
  'assembly/backend': { can: () => supportsIndependent.value },
  'composables/use-storage': { useStorage: (_key: string, defaults: unknown) => ref(defaults) },
  'store/settings': settings,
  'assembly/connections': {
    activeConnections,
    disconnectById: (id: string) => kernel.disconnected.push(id),
    connectionAccessor: () => ({ chains: (connection: { chains: string[] }) => connection.chains }),
  },
  'assembly/proxies/smart': {
    smartOrderMap,
    initSmartWeights: noop,
    smartWeightsMap,
    smartLossMetricsByNameMap: ref({}),
    smartLossMetricsMap: ref({}),
  },
  'assembly/proxies/actions': {
    flushSmartGroupWeights: noop,
    proxyProviderHealthCheck: noop,
    updateProxyProvider: noop,
  },
  'api/clash': {
    deleteFixedProxyAPI: async (name: string) => {
      kernel.unlocks.push(name)
      await kernel.beforeUnlock()
      unlockGroup(name)
    },
    selectProxyAPI: async (group: string, member: string) => {
      kernel.selections.push({ group, member })
      kernel.proxies[group].fixed = member
      kernel.proxies[group].now = member
    },
    fetchProxiesAPI: async () => ({ data: { proxies: structuredClone(kernel.proxies) } }),
    fetchProxyProviderAPI: async () => ({ data: { providers: {} } }),
    fetchProxyProviderLatencyAPI: () => assert.fail('fixture uses a top-level leaf'),
    fetchProxyLatencyAPI: async (name: string, url: string) => {
      kernel.beforeProbe()
      kernel.calls.push({ name, url })
      const delay = url === IPV6_TEST_URL ? 0 : kernel.delay
      recordKernelProbe(name, url, delay)
      return { status: 200, data: { delay } }
    },
    fetchProxyGroupLatencyAPI: async (
      name: string,
      url: string,
      _: number,
      keepFixed?: boolean,
    ) => {
      kernel.beforeProbe()
      if (!keepFixed) unlockGroup(name)
      kernel.calls.push({ name, url, group: true })
      for (const [member, delay] of Object.entries(kernel.groupResults))
        recordKernelProbe(member, url, delay)
      return { data: { ...kernel.groupResults } }
    },
    fetchSmartGroupWeightsAPI: noop,
    fetchSmartWeightsAPI: noop,
    flushSmartGroupWeightsAPI: noop,
    proxyProviderHealthCheckAPI: noop,
    updateProxyProviderAPI: noop,
  },
  'helper/notification': { showNotification: noop },
  'helper/request-error': { notifyRequestError: noop },
  'store/proxies': {
    proxiesFilter: ref(''),
    proxiesTabShow: ref('proxies'),
    hiddenGroupMap: ref({}),
  },
}
Object.assign(globalThis, { proxyAvailabilityTestModules: modules, window: globalThis })

registerHooks({
  load(url, context, nextLoad) {
    if (url !== new URL('constant/index.ts', src).href) return nextLoad(url, context)
    const source = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
    }).outputText
    return { shortCircuit: true, format: 'module', source }
  },
  resolve(specifier, context, nextResolve) {
    const fromProxiesFacade =
      [proxiesFacadeUrl.href, new URL('assembly/proxies/clash.ts', src).href].includes(
        context.parentURL ?? '',
      ) && specifier.startsWith('./')
    if (!specifier.startsWith('@/') && !fromProxiesFacade) return nextResolve(specifier, context)
    const name = fromProxiesFacade ? 'assembly/proxies/' + specifier.slice(2) : specifier.slice(2)
    const mocked = modules[name as keyof typeof modules]
    if (mocked) {
      const code = Object.keys(mocked)
        .map(
          (key) =>
            `export const ${key} = globalThis.proxyAvailabilityTestModules[${JSON.stringify(name)}].${key};`,
        )
        .join(' ')
      return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(code)}` }
    }
    if (name === 'assembly/proxies') {
      return { shortCircuit: true, url: proxiesFacadeUrl.href }
    }
    const path = ['helper', 'constant'].includes(name) ? `${name}/index.ts` : `${name}.ts`
    return { shortCircuit: true, url: new URL(path, src).href }
  },
})

const {
  proxyMap,
  proxyProviederList,
  latencyMapOf,
  getHistoryByName,
  getLatestProbeDelay,
  getProbeHistory,
  isProxyAvailabilityTracked,
  recordProxyLatency,
} = await import('../../assembly/proxies/state.ts')
const {
  getDisplayHistoryByName,
  hasDisplayHistoryByName,
  handlerProxySelect,
  proxyLatencyTest,
  proxyGroupLatencyTest,
} = await import('../../assembly/proxies/index.ts')
const { IPV6_TEST_URL, SPEEDTEST_MODE, TEST_URL } = await import('../../constant/index.ts')
const { useRenderProxyList } = await import('../../composables/use-render-proxy-list.ts')
const { getProxyDisplayLatency, getSmartFallbackSource, getSmartOutbound } =
  await import('../../components/proxies/smartOutbound.ts')
const {
  getProxyMetricsSamplesCacheKey,
  proxyMetricsAvailable,
  proxyMetricsMap,
  proxyMetricsSamplesMap,
  proxyMetricsTimelineMap,
  refreshProxyMetricsTimeline,
} = await import('../../store/proxyMetrics.ts')

const healthUrl = 'https://cp.cloudflare.com/generate_204'
const time = '2026-12-30T02:00:00.000Z'
const probed = (delay: number) => [{ time, delay }]
const bucket = (delay: number) => ({ history: probed(delay), alive: delay > 0 })
const proxy = (name: string, options: Partial<Proxy> = {}): Proxy => ({
  name,
  type: 'Trojan',
  now: '',
  icon: '',
  history: [],
  extra: {},
  ...options,
})
const group = (name: string, all: string[], options: Partial<Proxy> = {}) =>
  proxy(name, { type: 'Selector', all, now: all[0] ?? '', ...options })
const summary = (lastDelay: number, options: Partial<ProxyMetricsNode> = {}) =>
  ({
    sampleCount: 1,
    coverageSeconds: 3600,
    lastDelay,
    lastSampleAt: time,
    lastSuccessAt: time,
    ...options,
  }) as ProxyMetricsNode
const sample = (nodeName: string, testUrl: string, delay: number): ProxyMetricsSample => ({
  nodeName,
  testUrl,
  timestamp: time,
  delay: delay || null,
  success: delay > 0,
})
const latency = (name: string, groupName?: string) => getProxyDisplayLatency(name, groupName)?.delay

const setupBorrowedGroup = () => {
  const now = new Date().toISOString()
  kernel.proxies = {
    Google: group('Google', ['Aggregate', 'Other', 'DIRECT', 'REJECT'], { testUrl: healthUrl }),
    Aggregate: group('Aggregate', ['Nested'], {
      type: 'Smart',
      now: 'Smart - Select',
      history: [{ time: now, delay: 0 }],
      extra: {
        [IPV6_TEST_URL]: { alive: false, history: [{ time: now, delay: 0 }] },
        [healthUrl]: bucket(999),
      },
    }),
    Nested: group('Nested', ['Leaf']),
    Leaf: proxy('Leaf', { history: probed(75), extra: { [healthUrl]: bucket(75) } }),
    Other: proxy('Other', { history: probed(84), extra: { [healthUrl]: bucket(84) } }),
    DIRECT: proxy('DIRECT', { type: 'Direct' }),
    REJECT: proxy('REJECT', { type: 'Reject' }),
  }
  proxyMap.value = structuredClone(kernel.proxies)
  smartOrderMap.value = { Aggregate: { Nested: 1 } }
}

test('single Smart card waits for the leaf POST and preserves its complete strip', async (t) => {
  setupBorrowedGroup()
  settings.IPv6test.value = true
  proxyMetricsAvailable.value = true
  const key = getProxyMetricsSamplesCacheKey('Leaf', '1h', 200)
  const history = Array.from({ length: 30 }, (_, index) => ({
    ...sample('Leaf', healthUrl, 75),
    timestamp: new Date(Date.now() - (30 - index) * 55_000).toISOString(),
  }))
  proxyMetricsMap.value = { Leaf: summary(75), Aggregate: summary(0, { lastFailureAt: time }) }
  proxyMetricsSamplesMap.value = {
    [key]: history,
    [getProxyMetricsSamplesCacheKey('Aggregate', '1h', 200)]: [sample('Aggregate', healthUrl, 0)],
  }
  const posted = Promise.withResolvers<ProxyMetricsSample[]>()
  const commit = Promise.withResolvers<void>()
  let timelineReads = 0
  let committed = false
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    if (options?.method === 'POST') {
      const { samples } = JSON.parse(String(options.body)) as { samples: ProxyMetricsSample[] }
      posted.resolve(samples)
      await commit.promise
      committed = true
      return Response.json({
        generatedAt: new Date().toISOString(),
        nodes: {
          Leaf: summary(185, {
            sampleCount: 1448,
            lastSampleAt: samples[0].timestamp,
            recentSamples: [...history.slice(1), ...samples],
          }),
        },
      })
    }
    assert.match(url, /timeline.*node=Leaf/)
    timelineReads++
    const now = Date.now()
    const at = new Date(now).toISOString()
    return Response.json({
      nodeName: 'Leaf',
      snapshotAt: at,
      generatedAt: at,
      windowSeconds: 3600,
      bucketSeconds: 60,
      buckets: Array.from({ length: 60 }, (_, index) => {
        const count = committed && index === 59 ? 1 : 0
        return {
          start: new Date(now - (60 - index) * 60_000).toISOString(),
          end: new Date(now - (59 - index) * 60_000).toISOString(),
          sampleCount: count,
          successCount: count,
          failureCount: 0,
          avgDelay: count ? 185 : null,
          minDelay: count ? 185 : null,
          maxDelay: count ? 185 : null,
          jitter: null,
        }
      }),
    })
  })
  await refreshProxyMetricsTimeline('Leaf', { window: '1h', force: true })
  assert.equal(latency('Aggregate', 'Google'), 75)
  const request = proxyLatencyTest('Aggregate', { groupName: 'Google' })
  const samples = await posted.promise
  try {
    assert.deepEqual(kernel.calls, [
      { name: 'Leaf', url: IPV6_TEST_URL },
      { name: 'Leaf', url: healthUrl },
    ])
    assert.deepEqual(
      samples.map(({ nodeName, testUrl, delay, success }) => [nodeName, testUrl, delay, success]),
      [['Leaf', healthUrl, 185, true]],
    )
    assert.equal(samples[0].timestamp, kernel.proxies.Leaf.extra[healthUrl].history.at(-1)?.time)
    assert.equal(timelineReads, 1)
    assert.equal(proxyMetricsSamplesMap.value[key].length, 30)
  } finally {
    commit.resolve()
    await request
  }
  assert.deepEqual(getSmartFallbackSource('Aggregate'), { name: 'Leaf', source: 'recommended' })
  assert.equal(proxyMetricsSamplesMap.value[key].length, 31)
  assert.equal(
    proxyMetricsSamplesMap.value[key].slice(-30).every(({ success }) => success),
    true,
  )
  assert.equal(proxyMetricsMap.value.Leaf.sampleCount, 1448)
  assert.equal(latency('Aggregate', 'Google'), 185)
  assert.equal(timelineReads, 2)
  assert.equal(Object.values(proxyMetricsTimelineMap.value)[0].buckets.at(-1)?.sampleCount, 1)
})

for (const mode of ['DASHBOARD', 'CORE'] as const) {
  test('Selector ' + mode + ' testing posts only eligible, measured targets', async (t) => {
    setupBorrowedGroup()
    settings.speedtestMode.value = SPEEDTEST_MODE[mode]
    settings.independentLatencyTest.value = mode === 'CORE'
    settings.IPv6test.value = mode === 'CORE'
    kernel.groupResults = { Aggregate: 999, Other: 92, DIRECT: 1, REJECT: 0 }
    const samples: ProxyMetricsSample[] = []
    t.mock.method(globalThis, 'fetch', async (_: string, options?: RequestInit) => {
      samples.push(...JSON.parse(String(options?.body)).samples)
      return Response.json({ generatedAt: new Date().toISOString(), nodes: {} })
    })
    await proxyGroupLatencyTest('Google')
    const url = mode === 'CORE' ? healthUrl : TEST_URL
    assert.equal(
      kernel.calls.some((call) => call.group),
      mode === 'CORE',
    )
    assert.ok(kernel.calls.some((call) => call.name === 'Leaf' && call.url === url && !call.group))
    assert.ok(kernel.calls.every((call) => call.name !== 'Aggregate'))
    assert.ok(kernel.calls.every((call) => !call.group || call.url !== IPV6_TEST_URL))
    assert.deepEqual(samples.map(({ nodeName }) => nodeName).sort(), ['Leaf', 'Other'])
    assert.ok(samples.every(({ testUrl }) => testUrl === url))
    assert.equal(samples.find(({ nodeName }) => nodeName === 'Leaf')?.delay, 185)
    const list = useRenderProxyList(
      computed(() => proxyMap.value.Google.all ?? []),
      'Google',
    )
    assert.equal(list.proxiesCount.value, '2/2')
  })
}

test('continues to display core measurements when Metrics is unavailable and ignores IPv6-only history', async (t) => {
  setupBorrowedGroup()
  settings.independentLatencyTest.value = false
  settings.IPv6test.value = true
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }))
  await proxyLatencyTest('Aggregate', { groupName: 'Google' })
  assert.equal(proxyMetricsAvailable.value, false)
  assert.equal(latency('Aggregate', 'Google'), 185)
  assert.deepEqual(
    getHistoryByName('Leaf').map(({ delay }) => delay),
    [75, 185],
  )
  await proxyLatencyTest('Other', { groupName: 'Google' })
  assert.equal(latency('Other', 'Google'), 185)
})

beforeEach(() => {
  proxyMap.value = {}
  kernel.proxies = {}
  kernel.calls = []
  kernel.groupResults = {}
  kernel.delay = 185
  kernel.selections = []
  kernel.unlocks = []
  kernel.disconnected = []
  kernel.beforeUnlock = async () => {}
  kernel.beforeProbe = noop
  settings.automaticDisconnection.value = false
  settings.speedtestMode.value = SPEEDTEST_MODE.DASHBOARD
  settings.IPv6test.value = false
  proxyMetricsAvailable.value = false
  proxyMetricsTimelineMap.value = {}
  proxyProviederList.value = []
  proxyMetricsMap.value = {}
  proxyMetricsSamplesMap.value = {}
  smartOrderMap.value = {}
  smartWeightsMap.value = {}
  activeConnections.value = []
  settings.independentLatencyTest.value = true
  settings.speedtestUrl.value = ''
  settings.groupTestUrls.value = []
  settings.hideUnavailableProxies.value = false
  settings.proxySortType.value = 'defaultsort'
  settings.useSmartGroupSort.value = false
  supportsIndependent.value = true
})

for (const type of ['Smart', 'URL-Test', 'Fallback']) {
  test(
    type + ' pins an automatically selected member and only disconnects on a route change',
    async () => {
      setupBorrowedGroup()
      Object.assign(kernel.proxies.Aggregate, { type, now: 'Nested', all: ['Nested', 'Other'] })
      proxyMap.value = structuredClone(kernel.proxies)
      settings.automaticDisconnection.value = true
      activeConnections.value = [
        {
          id: 'related',
          chains: ['Leaf', 'Nested', 'Aggregate', 'Google'],
          downloadSpeed: 0,
          uploadSpeed: 0,
        },
        { id: 'unrelated', chains: ['Other'], downloadSpeed: 0, uploadSpeed: 0 },
      ]

      await handlerProxySelect('Aggregate', 'Nested')
      assert.equal(proxyMap.value.Aggregate.fixed, 'Nested')
      assert.equal(proxyMap.value.Aggregate.now, 'Nested')
      assert.deepEqual(kernel.selections, [{ group: 'Aggregate', member: 'Nested' }])
      assert.deepEqual(kernel.disconnected, [])

      await handlerProxySelect('Aggregate', 'Nested')
      assert.equal(kernel.selections.length, 1)

      await handlerProxySelect('Aggregate', 'Other')
      assert.deepEqual(kernel.selections.at(-1), { group: 'Aggregate', member: 'Other' })
      assert.equal(proxyMap.value.Aggregate.fixed, 'Other')
      assert.equal(proxyMap.value.Aggregate.now, 'Other')
      assert.deepEqual(kernel.disconnected, ['related'])
      assert.equal(proxyMap.value.Google.now, 'Aggregate')
      assert.equal(proxyMap.value.Nested.now, 'Leaf')
    },
  )
}

test('skips selection when the group disappears during lock revalidation', async () => {
  setupBorrowedGroup()
  Object.assign(proxyMap.value.Aggregate, { now: 'Nested', fixed: 'Nested' })
  delete kernel.proxies.Aggregate
  const { handlerProxySelect: select } = await import('../../assembly/proxies/clash.ts')

  await select('Aggregate', 'Nested')

  assert.equal(proxyMap.value.Aggregate, undefined)
  assert.deepEqual(kernel.selections, [])
  assert.deepEqual(kernel.disconnected, [])
})

for (const mode of ['DASHBOARD', 'CORE'] as const) {
  test(
    mode + ' refreshes an unlocked Smart before probing and never stores its wrapper sample',
    async (t) => {
      setupBorrowedGroup()
      Object.assign(kernel.proxies.Aggregate, { now: 'Nested', fixed: 'Nested' })
      proxyMap.value = structuredClone(kernel.proxies)
      settings.speedtestMode.value = SPEEDTEST_MODE[mode]
      settings.independentLatencyTest.value = false
      kernel.groupResults = { Leaf: 92, Aggregate: 999 }
      const gate = Promise.withResolvers<void>()
      kernel.beforeUnlock = () => gate.promise
      kernel.beforeProbe = () => {
        assert.equal(proxyMap.value.Aggregate.fixed, '')
        assert.equal(proxyMap.value.Aggregate.now, 'Smart - Select')
      }
      const samples: ProxyMetricsSample[] = []
      t.mock.method(globalThis, 'fetch', async (_: string, options?: RequestInit) => {
        samples.push(...JSON.parse(String(options?.body)).samples)
        return Response.json({ generatedAt: new Date().toISOString(), nodes: {} })
      })

      const testRun = proxyGroupLatencyTest('Aggregate')
      assert.deepEqual(kernel.unlocks, ['Aggregate'])
      assert.deepEqual(kernel.calls, [])
      assert.equal(proxyMap.value.Aggregate.fixed, 'Nested')
      gate.resolve()
      await testRun
      assert.deepEqual(kernel.calls, [
        mode === 'DASHBOARD'
          ? { name: 'Leaf', url: TEST_URL }
          : { name: 'Aggregate', url: TEST_URL, group: true },
      ])
      assert.deepEqual(
        samples.map(({ nodeName }) => nodeName),
        ['Leaf'],
      )
      assert.equal(proxyMap.value.Aggregate.now, 'Smart - Select')
      assert.equal(proxyMap.value.Aggregate.fixed, '')
      assert.equal(proxyMap.value.Nested.now, 'Leaf')
    },
  )
}

test('Dashboard clears a Smart lock even when there are no eligible probes', async (t) => {
  setupBorrowedGroup()
  Object.assign(kernel.proxies.Aggregate, { all: ['DIRECT'], now: 'DIRECT', fixed: 'DIRECT' })
  proxyMap.value = structuredClone(kernel.proxies)
  t.mock.method(globalThis, 'fetch', () => assert.fail('no Metrics samples expected'))
  await proxyGroupLatencyTest('Aggregate')
  assert.deepEqual(kernel.calls, [])
  assert.deepEqual(kernel.unlocks, ['Aggregate'])
  assert.equal(proxyMap.value.Aggregate.fixed, '')
  assert.equal(proxyMap.value.Aggregate.now, 'Smart - Select')
})

for (const type of ['Fallback', 'URL-Test']) {
  for (const mode of ['DASHBOARD', 'CORE'] as const) {
    test(
      type + ' clears its own lock before a ' + mode + ' group probe with no results',
      async (t) => {
        setupBorrowedGroup()
        Object.assign(kernel.proxies.Aggregate, {
          type,
          all: ['Other', 'Nested'],
          now: 'Nested',
          fixed: 'Nested',
        })
        proxyMap.value = structuredClone(kernel.proxies)
        settings.speedtestMode.value = SPEEDTEST_MODE[mode]
        kernel.beforeProbe = () => {
          assert.equal(proxyMap.value.Aggregate.fixed, '')
          assert.equal(proxyMap.value.Aggregate.now, 'Other')
        }
        t.mock.method(globalThis, 'fetch', () => assert.fail('no Metrics samples expected'))

        await proxyGroupLatencyTest('Aggregate')
        assert.deepEqual(kernel.unlocks, ['Aggregate'])
        assert.deepEqual(kernel.calls, [{ name: 'Aggregate', url: TEST_URL, group: true }])
        assert.equal(proxyMap.value.Aggregate.fixed, '')
        assert.equal(proxyMap.value.Aggregate.now, 'Other')
        assert.equal(proxyMap.value.Nested.now, 'Leaf')
      },
    )
  }
}

test('a pinned aggregate borrows only its selected leaf, ignoring stale active traffic and ranks', () => {
  setupBorrowedGroup()
  Object.assign(proxyMap.value.Aggregate, {
    all: ['Nested', 'Other'],
    now: 'Nested',
    fixed: 'Nested',
  })
  smartOrderMap.value = { Aggregate: { Other: 1 } }
  activeConnections.value = [{ chains: ['Other', 'Aggregate'], downloadSpeed: 1, uploadSpeed: 0 }]
  proxyMetricsMap.value = { Other: summary(84), Aggregate: summary(999) }
  assert.deepEqual(getProxyDisplayLatency('Aggregate', 'Google'), {
    delay: 75,
    smartSource: { name: 'Leaf', source: 'fixed' },
  })
  assert.equal(getSmartOutbound('Aggregate'), 'Leaf')
  proxyMap.value.Leaf.history = []
  proxyMap.value.Leaf.extra = {}
  assert.equal(latency('Aggregate', 'Google'), undefined)

  Object.assign(proxyMap.value.Aggregate, { now: 'Smart - Select', fixed: '' })
  assert.deepEqual(getProxyDisplayLatency('Aggregate', 'Google'), {
    delay: 84,
    smartSource: { name: 'Other', source: 'active' },
  })
})

test('counts nested Fallbacks beneath a URL-less Selector using each selected branch', () => {
  proxyMap.value = {
    AI: group('AI', ['US', 'JP']),
    US: group('US', ['Manual'], { type: 'Fallback', testUrl: healthUrl }),
    Manual: group('Manual', ['US node']),
    'US node': proxy('US node', {
      extra: { [healthUrl]: bucket(196), [IPV6_TEST_URL]: bucket(10) },
    }),
    JP: group('JP', ['JP node'], { type: 'Fallback', testUrl: 'https://jp.test/204' }),
    'JP node': proxy('JP node', { extra: { 'https://jp.test/204': bucket(90) } }),
    Failing: proxy('Failing', { extra: { [healthUrl]: bucket(0) } }),
  }
  const list = useRenderProxyList(
    computed(() => proxyMap.value.AI.all ?? []),
    'AI',
  )
  const coreLatencies = latencyMapOf('AI')
  assert.equal(list.proxiesCount.value, '2/2')
  assert.deepEqual(getHistoryByName('US', 'AI'), probed(196))
  assert.equal(getLatestProbeDelay('JP', 'AI'), 90)
  assert.deepEqual(proxyMap.value.US.extra, {})
  settings.proxySortType.value = 'latencyasc'
  assert.deepEqual(list.renderProxies.value, ['JP', 'US'])
  settings.proxySortType.value = 'latencydesc'
  assert.deepEqual(list.renderProxies.value, ['US', 'JP'])

  proxyMap.value.Manual.now = 'Failing'
  assert.equal(coreLatencies.value.get('US'), 0)
  assert.equal(list.proxiesCount.value, '1/2')
})

test('reads provider history when the same leaf in /proxies has none', () => {
  proxyProviederList.value = [
    {
      name: 'Provider',
      testUrl: healthUrl,
      proxies: [
        proxy('Provider node', {
          history: probed(74),
          extra: { [healthUrl]: bucket(73), 'https://other.test/204': bucket(999) },
        }),
      ],
    } as ProxyProvider,
  ]
  proxyMap.value = {
    Selector: group('Selector', ['Provider node', 'Only bucket', 'Legacy', 'IPv6']),
    'Provider node': proxy('Provider node'),
    'Only bucket': proxy('Only bucket', {
      extra: { [healthUrl]: bucket(52), [IPV6_TEST_URL]: bucket(999) },
    }),
    Legacy: proxy('Legacy', { history: probed(140), extra: undefined }),
    IPv6: proxy('IPv6', { extra: { [IPV6_TEST_URL]: bucket(999) } }),
  }
  assert.equal(latency('Provider node', 'Selector'), 73)
  assert.equal(latency('Only bucket', 'Selector'), 52)
  assert.equal(latency('Legacy', 'Selector'), 140)
  assert.equal(latency('IPv6', 'Selector'), undefined)
  settings.independentLatencyTest.value = false
  assert.equal(latency('Provider node', 'Selector'), 74)
  assert.equal(latency('Only bucket', 'Selector'), undefined)
  assert.equal(latency('Legacy', 'Selector'), 140)
})

test('prefers selected leaf and provider buckets over intermediate Selector samples', () => {
  proxyMap.value = {
    Proxy: group('Proxy', ['SG fallback', 'US fallback']),
    'SG fallback': group('SG fallback', ['SG manual'], { type: 'Fallback', testUrl: healthUrl }),
    'SG manual': group('SG manual', ['SG leaf'], { extra: { [healthUrl]: bucket(0) } }),
    'SG leaf': proxy('SG leaf', { extra: { [healthUrl]: bucket(80) } }),
    'US fallback': group('US fallback', ['US manual'], { type: 'Fallback', testUrl: healthUrl }),
    'US manual': group('US manual', ['US preferred'], { extra: { [healthUrl]: bucket(201) } }),
    'US preferred': group('US preferred', ['US leaf'], { extra: { [healthUrl]: bucket(190) } }),
    'US leaf': proxy('US leaf'),
  }
  proxyProviederList.value = [
    {
      name: 'Provider',
      testUrl: healthUrl,
      proxies: [proxy('US leaf', { extra: { [healthUrl]: bucket(187) } })],
    } as ProxyProvider,
  ]
  const list = useRenderProxyList(
    computed(() => ['SG fallback', 'US fallback']),
    'Proxy',
  )

  for (const browserUrl of ['', healthUrl]) {
    settings.speedtestUrl.value = browserUrl
    assert.deepEqual(getProbeHistory('SG fallback', 'Proxy'), {
      name: 'SG leaf',
      url: healthUrl,
      history: probed(80),
    })
    assert.equal(hasDisplayHistoryByName('SG fallback', 'Proxy'), true)
    assert.deepEqual(getDisplayHistoryByName('SG fallback', 'Proxy'), probed(80))
    assert.equal(latency('SG fallback', 'Proxy'), 80)
    assert.equal(latency('US fallback', 'Proxy'), 187)
    assert.equal(list.proxiesCount.value, '2/2')
  }

  proxyMap.value['SG leaf'].extra[healthUrl] = bucket(0)
  proxyMap.value['SG manual'].extra[healthUrl] = bucket(66)
  assert.equal(latency('SG fallback', 'Proxy'), 0)
  delete proxyMap.value['SG leaf'].extra[healthUrl]
  assert.equal(latency('SG fallback', 'Proxy'), 66)
  assert.deepEqual(getDisplayHistoryByName('SG fallback', 'Proxy'), probed(66))
  proxyProviederList.value = []
  assert.equal(latency('US fallback', 'Proxy'), 190)
})

test('preserves independent failures and isolates writes and Metrics by URL', () => {
  proxyMap.value = {
    Explicit: group('Explicit', ['Group'], { testUrl: TEST_URL }),
    Group: group('Group', ['Leaf'], {
      testUrl: healthUrl,
      extra: { [TEST_URL]: { alive: true, history: [] } },
    }),
    Leaf: proxy('Leaf', {
      history: probed(80),
      extra: { [healthUrl]: bucket(196), [TEST_URL]: bucket(0) },
    }),
  }
  proxyMetricsMap.value = { Leaf: summary(196) }
  assert.equal(latency('Group', 'Explicit'), 0)
  delete proxyMap.value.Leaf.extra[TEST_URL]
  assert.equal(latency('Group', 'Explicit'), undefined)
  assert.deepEqual(getHistoryByName('Group', 'Explicit'), [])

  const key = getProxyMetricsSamplesCacheKey('Leaf', '1h', 200)
  proxyMetricsSamplesMap.value = {
    [key]: [sample('Leaf', TEST_URL, 160), sample('Leaf', healthUrl, 196)],
  }
  assert.equal(latency('Group', 'Explicit'), 160)
  proxyMap.value.Leaf.extra[TEST_URL] = bucket(160)
  recordProxyLatency('Group', 0, time, TEST_URL, 'Explicit')
  assert.equal(latency('Group', 'Explicit'), 0)
  assert.deepEqual(getProbeHistory('Group', 'Explicit'), {
    name: 'Group',
    url: TEST_URL,
    history: probed(0),
  })
  assert.deepEqual(proxyMap.value.Leaf.history, probed(80))
  assert.deepEqual(proxyMap.value.Group.extra[TEST_URL], bucket(0))

  proxyMetricsMap.value = {}
  proxyMetricsSamplesMap.value = {}
  supportsIndependent.value = false
  assert.equal(latency('Group', 'Explicit'), 80)
  recordProxyLatency('Group', 210, time, TEST_URL, 'Explicit')
  assert.equal(latency('Group', 'Explicit'), 210)
  assert.deepEqual(proxyMap.value.Group.extra[TEST_URL], bucket(0))
})

test('shares Metrics successes and failures across availability, hiding and latency sorting', () => {
  proxyMap.value = {
    Proxy: group('Proxy', ['Slow', 'Fast', 'DIRECT', 'REJECT', 'Down', 'Keep group']),
    Slow: proxy('Slow'),
    Fast: proxy('Fast'),
    Down: proxy('Down', { history: probed(70) }),
    'Keep group': group('Keep group', ['Missing']),
    DIRECT: proxy('DIRECT', { type: 'Direct', history: probed(12) }),
    REJECT: proxy('REJECT', { type: 'Reject', history: probed(12) }),
  }
  const list = useRenderProxyList(
    computed(() => proxyMap.value.Proxy.all ?? []),
    'Proxy',
  )
  assert.equal(list.proxiesCount.value, '1/4')
  proxyMetricsMap.value = {
    Slow: summary(196),
    Fast: summary(52),
    Down: summary(88, { lastFailureAt: time }),
    DIRECT: summary(12),
    REJECT: summary(12),
    'Keep group': summary(1),
  }
  settings.hideUnavailableProxies.value = true
  settings.proxySortType.value = 'latencyasc'
  assert.equal(list.proxiesCount.value, '2/4')
  assert.deepEqual(list.renderProxies.value, ['DIRECT', 'REJECT', 'Keep group', 'Fast', 'Slow'])
  assert.equal(list.latencyMap.value.has('DIRECT'), false)
  assert.equal(list.latencyMap.value.has('REJECT'), false)
  assert.equal(latency('Down', 'Proxy'), 0)

  const key = getProxyMetricsSamplesCacheKey('Fast', '1h', 200)
  proxyMetricsSamplesMap.value = { [key]: [sample('Fast', healthUrl, 0)] }
  assert.equal(list.proxiesCount.value, '1/4')
  assert.equal(list.renderProxies.value.includes('Fast'), false)
})

test('excludes selected built-in branches from availability while keeping them selectable', () => {
  proxyMap.value = {
    Proxy: group('Proxy', ['Domestic', 'Nested', 'DIRECT', 'REJECT', 'Healthy', 'Down']),
    Domestic: group('Domestic', ['DIRECT', 'Down'], { extra: { [healthUrl]: bucket(20) } }),
    Nested: group('Nested', ['Manual'], { type: 'Fallback', testUrl: healthUrl }),
    Manual: group('Manual', ['REJECT']),
    DIRECT: proxy('DIRECT', { type: 'Direct' }),
    REJECT: proxy('REJECT', { type: 'Reject' }),
    Healthy: proxy('Healthy', { history: probed(80) }),
    Down: proxy('Down', { history: probed(0) }),
  }
  const list = useRenderProxyList(
    computed(() => proxyMap.value.Proxy.all ?? []),
    'Proxy',
  )
  assert.equal(list.proxiesCount.value, '1/2')
  assert.deepEqual(
    [...list.latencyMap.value],
    [
      ['Healthy', 80],
      ['Down', 0],
    ],
  )
  for (const name of ['Domestic', 'Nested', 'DIRECT', 'REJECT']) {
    assert.equal(isProxyAvailabilityTracked(name), false)
    assert.equal(latency(name, 'Proxy'), undefined)
  }

  settings.hideUnavailableProxies.value = true
  assert.deepEqual(list.renderProxies.value, ['Domestic', 'Nested', 'DIRECT', 'REJECT', 'Healthy'])
  delete proxyMap.value.REJECT
  assert.equal(isProxyAvailabilityTracked('Nested'), false)

  proxyMap.value.Domestic.now = 'Down'
  assert.equal(isProxyAvailabilityTracked('Domestic'), true)
  assert.equal(list.latencyMap.value.get('Domestic'), 0)
  assert.equal(list.proxiesCount.value, '1/3')
})

test('uses Smart own samples, the active connection, or the ranked leaf according to evidence', () => {
  proxyMap.value = {
    Proxy: group('Proxy', ['Nested']),
    Nested: group('Nested', ['Smart'], { type: 'Fallback' }),
    Smart: group('Smart', ['Selected', 'Active'], { type: 'Smart', now: 'Smart - Select' }),
    Selected: group('Selected', ['Leaf']),
    Leaf: proxy('Leaf', { history: probed(73) }),
    Active: proxy('Active'),
  }
  const list = useRenderProxyList(
    computed(() => ['Nested']),
    'Proxy',
  )
  assert.equal(list.proxiesCount.value, '0/1')
  smartWeightsMap.value = { Smart: { Selected: '9', Active: '2' } }
  assert.deepEqual(getProxyDisplayLatency('Nested', 'Proxy'), {
    delay: 73,
    smartSource: { name: 'Leaf', source: 'recommended' },
  })
  assert.equal(list.proxiesCount.value, '1/1')
  proxyMetricsMap.value = { Active: summary(90) }
  activeConnections.value = [
    { chains: ['Active', 'Smart', 'Nested'], downloadSpeed: 1, uploadSpeed: 0 },
  ]
  assert.deepEqual(getProxyDisplayLatency('Nested', 'Proxy'), {
    delay: 90,
    smartSource: { name: 'Active', source: 'active' },
  })
  proxyMap.value.Smart.now = 'Leaf'
  proxyMetricsMap.value = { Smart: summary(196) }
  assert.deepEqual(getProxyDisplayLatency('Nested', 'Proxy'), { delay: 196 })
  proxyMetricsMap.value = {}
  proxyMap.value.Smart.history = probed(85)
  assert.equal(latency('Nested', 'Proxy'), 85)
})

test('a stale selection or cycle cannot resolve to an unrelated sibling', () => {
  proxyMap.value = {
    A: group('A', ['B', 'Healthy']),
    B: group('B', ['A']),
    Healthy: proxy('Healthy', { history: probed(52) }),
  }
  assert.equal(latency('A', 'B'), undefined)
  proxyMap.value.B.now = 'Missing'
  assert.equal(latency('A', 'B'), undefined)
})

test('counts an automatically checked, all-failure Smart as unavailable despite its healthy active leaf', () => {
  const failedNames = Array.from({ length: 28 }, (_, index) => 'Failed ' + index)
  const names = ['Expired Smart', ...failedNames, 'DIRECT', 'REJECT']
  proxyMap.value = {
    ...Object.fromEntries(failedNames.map((name) => [name, proxy(name, { history: probed(0) })])),
    Selector: group('Selector', names),
    Failover: group('Failover', ['Expired Smart', 'Healthy Smart'], { type: 'Fallback' }),
    'Expired Smart': group('Expired Smart', ['Leaf'], { type: 'Smart', now: 'Smart - Select' }),
    'Healthy Smart': group('Healthy Smart', ['Leaf'], { type: 'Smart', now: 'Smart - Select' }),
    Leaf: proxy('Leaf', { history: probed(81) }),
    DIRECT: proxy('DIRECT', { type: 'Direct' }),
    REJECT: proxy('REJECT', { type: 'Reject' }),
  }
  activeConnections.value = [
    { chains: ['Leaf', 'Expired Smart'], downloadSpeed: 1, uploadSpeed: 0 },
  ]
  proxyMetricsMap.value = {
    'Expired Smart': summary(0, { sampleCount: 1436, lastSuccessAt: null, lastFailureAt: time }),
    'Healthy Smart': summary(137, { sampleCount: 1436 }),
  }
  assert.equal(getSmartFallbackSource('Expired Smart'), undefined)
  assert.equal(latency('Expired Smart', 'Selector'), 0)
  assert.equal(latency('Healthy Smart'), 137)
  assert.equal(
    useRenderProxyList(
      computed(() => names),
      'Selector',
    ).proxiesCount.value,
    '0/29',
  )
})
