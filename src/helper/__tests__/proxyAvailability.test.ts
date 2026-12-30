import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { beforeEach, test } from 'node:test'
import ts from 'typescript'
import { computed, ref } from 'vue'
import type { ProxyMetricsNode, ProxyMetricsSample } from '../../api/metricsHelper.ts'
import type { Proxy, ProxyProvider } from '../../types/index.d.ts'

const settings = {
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
const activeConnections = ref<{ chains: string[]; downloadSpeed: number; uploadSpeed: number }[]>(
  [],
)
const supportsIndependent = ref(true)
const src = new URL('../../', import.meta.url)
const proxiesFacadeUrl = new URL('assembly/proxies/index.ts', src)
const noop = () => {}

// Run the actual state, Metrics store and composable with in-memory settings and connections.
const modules = {
  'assembly/backend': { can: () => supportsIndependent.value },
  'composables/use-storage': { useStorage: (_key: string, defaults: unknown) => ref(defaults) },
  'store/settings': settings,
  'assembly/connections': {
    activeConnections,
    connectionAccessor: () => ({ chains: (connection: { chains: string[] }) => connection.chains }),
  },
  'assembly/proxies/smart': {
    smartOrderMap,
    smartWeightsMap,
    smartLossMetricsByNameMap: ref({}),
    smartLossMetricsMap: ref({}),
  },
  'assembly/proxies/clash': {},
  'assembly/proxies/actions': {
    flushSmartGroupWeights: noop,
    proxyProviderHealthCheck: noop,
    updateProxyProvider: noop,
  },
  'api/clash': {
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
Object.assign(globalThis, { proxyAvailabilityTestModules: modules, window: {} })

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
      context.parentURL === proxiesFacadeUrl.href && specifier.startsWith('./')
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
const { getDisplayHistoryByName, hasDisplayHistoryByName } =
  await import('../../assembly/proxies/index.ts')
const { IPV6_TEST_URL, TEST_URL } = await import('../../constant/index.ts')
const { useRenderProxyList } = await import('../../composables/use-render-proxy-list.ts')
const { getProxyDisplayLatency } = await import('../../components/proxies/smartOutbound.ts')
const { getProxyMetricsSamplesCacheKey, proxyMetricsMap, proxyMetricsSamplesMap } =
  await import('../../store/proxyMetrics.ts')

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

beforeEach(() => {
  proxyMap.value = {}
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
    Nested: group('Nested', ['Smart']),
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
