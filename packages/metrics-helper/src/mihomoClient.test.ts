import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MihomoClient } from './mihomoClient.js'

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
    },
  })

test('reuses both discovery responses and targets provider-only versus top-level nodes', async () => {
  const provider = '主用 / 服务商'
  const node = '🇺🇸 USA / 05 [主]'
  const group = '美 / Smart'
  const testUrl = 'https://cp.cloudflare.com/generate_204'
  const requests: { path: string; method: string; query: URLSearchParams }[] = []
  const client = new MihomoClient({
    baseUrl: 'http://mihomo.example/',
    secret: 'fixture',
    fetchImpl: async (input, options) => {
      const url = new URL(String(input))
      assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer fixture')
      requests.push({
        path: url.pathname,
        method: options?.method ?? 'GET',
        query: url.searchParams,
      })
      if (url.pathname === '/proxies')
        return jsonResponse({
          proxies: {
            [group]: { type: 'Smart', fixed: node, all: [node, 'top'] },
            top: { type: 'Trojan' },
          },
        })
      if (url.pathname === '/providers/proxies')
        return jsonResponse({
          providers: {
            [provider]: {
              testUrl,
              proxies: [
                { name: node, type: 'Trojan' },
                { name: 'top', type: 'Trojan' },
              ],
            },
          },
        })
      if (options?.method === 'DELETE') return new Response(null, { status: 204 })
      if (url.pathname.endsWith('/healthcheck') || url.pathname.endsWith('/delay'))
        return jsonResponse({ delay: 92 })
      return jsonResponse({ fixed: node })
    },
  })
  const snapshot = await client.discoverProxySnapshot(testUrl)
  assert.deepEqual(
    requests.map(({ path }) => path),
    ['/proxies', '/providers/proxies'],
  )
  assert.equal(snapshot.proxies[group].fixed, node)
  assert.equal(snapshot.providerProxies.get(node)?.providerName, provider)
  assert.equal(snapshot.providerTestUrls.get(provider), testUrl)
  assert.equal(snapshot.nodes.find(({ name }) => name === node)?.probeable, false)
  assert.equal(snapshot.nodes.find(({ name }) => name === 'top')?.probeable, undefined)
  assert.equal(
    (await client.probeNodeTarget({ nodeName: node, providerName: provider }, testUrl, 4500)).delay,
    92,
  )
  assert.equal(
    (
      await client.probeNodeTarget(
        { nodeName: 'top' },
        'https://ipv6.google.com/generate_204',
        5000,
      )
    ).success,
    true,
  )
  assert.equal((await client.getProxy(group)).fixed, node)
  assert.equal(await client.unfixedProxy(group), true)
  const groupPath = '/proxies/' + encodeURIComponent(group)
  assert.deepEqual(
    requests.slice(2).map(({ path, method }) => [path, method]),
    [
      [
        '/providers/proxies/' +
          encodeURIComponent(provider) +
          '/' +
          encodeURIComponent(node) +
          '/healthcheck',
        'GET',
      ],
      ['/proxies/top/delay', 'GET'],
      [groupPath, 'GET'],
      [groupPath, 'DELETE'],
    ],
  )
  assert.deepEqual(Object.fromEntries(requests[2].query), { url: testUrl, timeout: '4500' })
  assert.equal(requests[3].query.get('url'), 'https://www.gstatic.com/generate_204')
})

test('filters IPv6-only timestamps and keeps normal buckets and genuine automatic Smart failures', async () => {
  const normalUrl = 'https://www.gstatic.com/generate_204'
  const alternateUrl = 'https://checks.example/204'
  const ipv6Url = 'https://edge-ipv6.example/204'
  const ipv6 = { time: '2027-01-02T13:32:08.302Z', delay: 0 }
  const normal = { time: '2027-01-02T13:32:09.262Z', delay: 185 }
  const failure = { time: '2027-01-02T13:33:00.000Z', delay: 0 }
  const alternate = { ...ipv6, delay: 123 }
  const extra = {
    [ipv6Url]: { history: [{ ...ipv6, time: '2027-01-02T05:32:08.302-08:00' }] },
    [normalUrl]: { history: [normal] },
  }
  const client = new MihomoClient({
    baseUrl: 'http://mihomo.example',
    secret: '',
    fetchImpl: async (input) =>
      String(input).endsWith('/providers/proxies')
        ? jsonResponse({})
        : jsonResponse({
            proxies: {
              Google: { type: 'Selector', now: 'Aggregate', all: ['Aggregate'] },
              Aggregate: {
                type: 'Smart',
                now: 'Smart - Select',
                all: ['Leaf'],
                history: [ipv6, normal],
                extra,
              },
              Failover: { type: 'FallBack', all: ['Expired', 'Healthy'] },
              Expired: {
                type: 'Smart',
                all: ['Leaf'],
                history: [ipv6, failure],
                extra: { [ipv6Url]: extra[ipv6Url] },
              },
              Healthy: { type: 'Smart', all: ['Leaf'], history: [normal] },
              Leaf: { type: 'Trojan', history: [ipv6, normal, failure], extra },
              Alternate: {
                type: 'Trojan',
                history: [ipv6, normal],
                extra: { ...extra, [alternateUrl]: { history: [alternate] } },
              },
            },
          }),
  })
  const nodes = new Map(
    (await client.discoverProxyNodes(normalUrl)).map((node) => [node.name, node]),
  )
  assert.equal(nodes.has('Aggregate'), false)
  assert.equal(client.canStoreMetrics('Aggregate'), false)
  assert.equal(client.canStoreMetrics('Google'), false)
  assert.equal(client.canStoreMetrics('Expired'), true)
  assert.equal(nodes.get('Expired')?.probeable, false)
  assert.equal(nodes.get('Healthy')?.probeable, false)
  const probeResults = (name: string) =>
    nodes
      .get(name)
      ?.historySamples?.map(({ testUrl, timestamp, delay, errorType }) => [
        testUrl,
        timestamp,
        delay,
        errorType,
      ])
  assert.deepEqual(probeResults('Leaf'), [
    [normalUrl, normal.time, 185, undefined],
    [normalUrl, failure.time, null, 'history_failed'],
  ])
  assert.deepEqual(probeResults('Alternate'), [
    [alternateUrl, alternate.time, 123, undefined],
    [normalUrl, normal.time, 185, undefined],
  ])
  assert.deepEqual(probeResults('Expired'), [[normalUrl, failure.time, null, 'history_failed']])
  assert.deepEqual(probeResults('Healthy'), [[normalUrl, normal.time, 185, undefined]])
})

test('discovers leaf proxy nodes from mihomo proxy groups', async () => {
  const requested: { url: string; authorization: string | null }[] = []
  const fetchMock: typeof fetch = async (input, init) => {
    requested.push({
      url: String(input),
      authorization: new Headers(init?.headers).get('authorization'),
    })

    return jsonResponse({
      proxies: {
        GLOBAL: {
          name: 'GLOBAL',
          type: 'Selector',
          all: ['Auto', 'HK-01', 'DIRECT', 'REJECT', 'STALE-01'],
        },
        Auto: {
          name: 'Auto',
          type: 'URLTest',
          all: ['HK-01', 'JP-01'],
        },
        'HK-01': {
          name: 'HK-01',
          type: 'Shadowsocks',
        },
        'JP-01': {
          name: 'JP-01',
          type: 'Vmess',
        },
        DIRECT: {
          name: 'DIRECT',
          type: 'Direct',
        },
      },
    })
  }

  const client = new MihomoClient({
    baseUrl: 'http://mihomo.example:9090',
    secret: 'secret',
    fetchImpl: fetchMock,
  })

  const nodes = await client.discoverProxyNodes()

  assert.deepEqual(nodes, [
    { name: 'HK-01', type: 'Shadowsocks' },
    { name: 'JP-01', type: 'Vmess' },
  ])
  assert.equal(requested[0].url, 'http://mihomo.example:9090/proxies')
  assert.equal(requested[0].authorization, 'Bearer secret')
})

test('maps mihomo proxy history to observed probe samples', async () => {
  const fetchMock: typeof fetch = async () =>
    jsonResponse({
      proxies: {
        Auto: {
          name: 'Auto',
          type: 'URLTest',
          all: ['HK-01'],
        },
        'HK-01': {
          name: 'HK-01',
          type: 'Shadowsocks',
          history: [
            { time: '2026-07-05T03:00:00.000Z', delay: 88 },
            { time: '2026-07-05T03:05:00.000Z', delay: 0 },
            { time: 'bad-date', delay: 120 },
          ],
        },
      },
    })
  const client = new MihomoClient({
    baseUrl: 'http://mihomo.example:9090',
    secret: '',
    fetchImpl: fetchMock,
  })

  const nodes = await client.discoverProxyNodes('https://www.gstatic.com/generate_204')

  assert.equal(nodes.length, 1)
  assert.equal(nodes[0].name, 'HK-01')
  assert.deepEqual(nodes[0].historySamples, [
    {
      nodeName: 'HK-01',
      testUrl: 'https://www.gstatic.com/generate_204',
      timestamp: '2026-07-05T03:00:00.000Z',
      delay: 88,
      success: true,
    },
    {
      nodeName: 'HK-01',
      testUrl: 'https://www.gstatic.com/generate_204',
      timestamp: '2026-07-05T03:05:00.000Z',
      delay: null,
      success: false,
      errorType: 'history_failed',
    },
  ])
})

test('maps selected group history to leaf nodes missing from top-level proxies', async () => {
  const fetchMock: typeof fetch = async () =>
    jsonResponse({
      proxies: {
        Manual: {
          name: 'Manual',
          type: 'Selector',
          all: ['HK-01', 'STALE-01'],
          now: 'HK-01',
          history: [
            { time: '2026-07-06T03:00:00.000Z', delay: 58 },
            { time: '2026-07-06T03:05:00.000Z', delay: 0 },
          ],
        },
      },
    })
  const client = new MihomoClient({
    baseUrl: 'http://mihomo.example:9090',
    secret: '',
    fetchImpl: fetchMock,
  })

  const nodes = await client.discoverProxyNodes('https://www.gstatic.com/generate_204')
  const leaf = nodes.find((node) => node.name === 'HK-01')

  assert.equal(leaf?.type, null)
  assert.deepEqual(leaf?.historySamples, [
    {
      nodeName: 'HK-01',
      testUrl: 'https://www.gstatic.com/generate_204',
      timestamp: '2026-07-06T03:00:00.000Z',
      delay: 58,
      success: true,
    },
    {
      nodeName: 'HK-01',
      testUrl: 'https://www.gstatic.com/generate_204',
      timestamp: '2026-07-06T03:05:00.000Z',
      delay: null,
      success: false,
      errorType: 'history_failed',
    },
  ])
})

test('maps provider proxy history to nodes missing from top-level proxies', async () => {
  const fetchMock: typeof fetch = async (input) => {
    const url = new URL(String(input))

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
                history: [
                  { time: '2026-07-07T02:00:00.000Z', delay: 63 },
                  { time: '2026-07-07T02:05:00.000Z', delay: 0 },
                ],
              },
            ],
          },
        },
      })
    }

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
  const client = new MihomoClient({
    baseUrl: 'http://mihomo.example:9090',
    secret: '',
    fetchImpl: fetchMock,
  })

  const nodes = await client.discoverProxyNodes('https://www.gstatic.com/generate_204')
  const providerNode = nodes.find((node) => node.name === 'HK-07')

  assert.equal(providerNode?.type, 'Trojan')
  assert.equal(providerNode?.probeable, false)
  assert.deepEqual(providerNode?.historySamples, [
    {
      nodeName: 'HK-07',
      testUrl: 'https://www.gstatic.com/generate_204',
      timestamp: '2026-07-07T02:00:00.000Z',
      delay: 63,
      success: true,
    },
    {
      nodeName: 'HK-07',
      testUrl: 'https://www.gstatic.com/generate_204',
      timestamp: '2026-07-07T02:05:00.000Z',
      delay: null,
      success: false,
      errorType: 'history_failed',
    },
  ])
})

test('does not discover ordinary groups with history as standalone metrics nodes', async () => {
  const fetchMock: typeof fetch = async () =>
    jsonResponse({
      proxies: {
        Manual: {
          name: 'Manual',
          type: 'Selector',
          all: ['HK-01'],
          now: 'HK-01',
          history: [
            { time: '2026-07-06T03:00:00.000Z', delay: 58 },
            { time: '2026-07-06T03:05:00.000Z', delay: 0 },
          ],
        },
        Auto: {
          type: 'URLTest',
          all: ['HK-01'],
          history: [{ time: '2026-07-06T03:00:00.000Z', delay: 60 }],
        },
        Backup: {
          type: 'Fallback',
          all: ['HK-01'],
          history: [{ time: '2026-07-06T03:00:00.000Z', delay: 61 }],
        },
      },
    })
  const client = new MihomoClient({
    baseUrl: 'http://mihomo.example:9090',
    secret: '',
    fetchImpl: fetchMock,
  })

  const nodes = await client.discoverProxyNodes('https://www.gstatic.com/generate_204')
  const leaf = nodes.find((node) => node.name === 'HK-01')

  assert.deepEqual(
    nodes.map((node) => node.name),
    ['HK-01'],
  )
  assert.equal(leaf?.type, null)
  assert.deepEqual(leaf?.historySamples, [
    {
      nodeName: 'HK-01',
      testUrl: 'https://www.gstatic.com/generate_204',
      timestamp: '2026-07-06T03:00:00.000Z',
      delay: 58,
      success: true,
    },
    {
      nodeName: 'HK-01',
      testUrl: 'https://www.gstatic.com/generate_204',
      timestamp: '2026-07-06T03:05:00.000Z',
      delay: null,
      success: false,
      errorType: 'history_failed',
    },
  ])
})

test('does not copy selected group history into an already discovered leaf node', async () => {
  const fetchMock: typeof fetch = async () =>
    jsonResponse({
      proxies: {
        Manual: {
          name: 'Manual',
          type: 'Selector',
          all: ['HK-01'],
          now: 'HK-01',
          history: [
            { time: '2026-07-06T03:00:10.000Z', delay: 58 },
            { time: '2026-07-06T03:01:10.000Z', delay: 59 },
          ],
        },
        Fallback: {
          name: 'Fallback',
          type: 'Fallback',
          all: ['HK-01'],
          now: 'HK-01',
          history: [
            { time: '2026-07-06T03:00:20.000Z', delay: 60 },
            { time: '2026-07-06T03:01:20.000Z', delay: 61 },
          ],
        },
        'HK-01': {
          name: 'HK-01',
          type: 'Trojan',
          history: [{ time: '2026-07-06T03:00:00.000Z', delay: 55 }],
        },
      },
    })
  const client = new MihomoClient({
    baseUrl: 'http://mihomo.example:9090',
    secret: '',
    fetchImpl: fetchMock,
  })

  const nodes = await client.discoverProxyNodes('https://www.gstatic.com/generate_204')
  const leaf = nodes.find((node) => node.name === 'HK-01')

  assert.equal(leaf?.type, 'Trojan')
  assert.deepEqual(leaf?.historySamples, [
    {
      nodeName: 'HK-01',
      testUrl: 'https://www.gstatic.com/generate_204',
      timestamp: '2026-07-06T03:00:00.000Z',
      delay: 55,
      success: true,
    },
  ])
})

test('keeps one group sample per concurrent smart test round', async () => {
  const fetchMock: typeof fetch = async () =>
    jsonResponse({
      proxies: {
        Parent: { type: 'url-test', all: ['Smart'], now: 'Smart' },
        Smart: {
          name: 'Smart',
          type: 'Smart',
          all: ['US-01', 'US-02', 'US-03'],
          now: 'Smart - Select',
          history: [
            { time: '2026-07-11T03:00:00.010Z', delay: 158 },
            { time: '2026-07-11T03:00:00.020Z', delay: 165 },
            { time: '2026-07-11T03:00:00.030Z', delay: 170 },
            { time: '2026-07-11T03:01:30.010Z', delay: 161 },
            { time: '2026-07-11T03:01:30.020Z', delay: 166 },
            { time: '2026-07-11T03:01:30.030Z', delay: 174 },
          ],
        },
      },
    })
  const client = new MihomoClient({
    baseUrl: 'http://mihomo.example:9090',
    secret: '',
    fetchImpl: fetchMock,
  })

  const nodes = await client.discoverProxyNodes('https://www.gstatic.com/generate_204')
  const smart = nodes.find((node) => node.name === 'Smart')

  assert.deepEqual(smart?.historySamples, [
    {
      nodeName: 'Smart',
      testUrl: 'https://www.gstatic.com/generate_204',
      timestamp: '2026-07-11T03:00:00.030Z',
      delay: 170,
      success: true,
    },
    {
      nodeName: 'Smart',
      testUrl: 'https://www.gstatic.com/generate_204',
      timestamp: '2026-07-11T03:01:30.030Z',
      delay: 174,
      success: true,
    },
  ])
})

test('probes a proxy node through the delay endpoint', async () => {
  const requested: string[] = []
  const fetchMock: typeof fetch = async (input) => {
    requested.push(String(input))

    return jsonResponse({ delay: 88 })
  }
  const client = new MihomoClient({
    baseUrl: 'http://mihomo.example:9090/',
    secret: '',
    fetchImpl: fetchMock,
  })

  const sample = await client.probeNode(
    'HK 01',
    'https://www.gstatic.com/generate_204',
    5000,
    '2026-07-04T00:00:00.000Z',
  )

  assert.equal(sample.nodeName, 'HK 01')
  assert.equal(sample.delay, 88)
  assert.equal(sample.success, true)
  assert.equal(sample.errorType, undefined)
  assert.equal(
    requested[0],
    'http://mihomo.example:9090/proxies/HK%2001/delay?url=https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204&timeout=5000',
  )
})

test('records failed delay checks without throwing', async () => {
  const fetchMock: typeof fetch = async () => jsonResponse({ message: 'failed' }, 500)
  const client = new MihomoClient({
    baseUrl: 'http://mihomo.example:9090',
    secret: '',
    fetchImpl: fetchMock,
  })

  const sample = await client.probeNode(
    'HK-01',
    'https://www.gstatic.com/generate_204',
    5000,
    '2026-07-04T00:00:00.000Z',
  )

  assert.equal(sample.success, false)
  assert.equal(sample.delay, null)
  assert.equal(sample.errorType, 'http_500')
})
