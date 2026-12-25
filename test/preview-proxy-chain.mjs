import { createServer } from 'vite'
import { createMockServer } from './mock-server.mjs'

const port = Number(process.argv[2] ?? 5179)
const metricsNodes = {}
const mock = await createMockServer({
  port: Number(process.argv[3] ?? 10000),
  groups: 1,
  nodes: 8,
  metricsNodes,
})

for (const [name, proxy] of Object.entries(mock.proxies)) {
  if (proxy.all) delete mock.proxies[name]
}

const group = (name, type, now, all, hidden = false) => ({
  name,
  type,
  now,
  all,
  hidden,
  alive: true,
  udp: true,
  history: [{ time: new Date().toISOString(), delay: 130 }],
})

const nodes = mock.nodeNames
Object.assign(mock.proxies, {
  AI: group('AI', 'Selector', 'ISP-美国', ['ISP-美国', 'US备用']),
  'ISP-美国': group(
    'ISP-美国',
    'Fallback',
    'ISP-美国-手选',
    ['ISP-美国-手选', 'US聚合Smart'],
    true,
  ),
  'ISP-美国-手选': group('ISP-美国-手选', 'Selector', '主-美国-手选', ['主-美国-手选'], true),
  '主-美国-手选': group('主-美国-手选', 'Selector', nodes[0], nodes.slice(0, 4), true),
  US聚合Smart: group('US聚合Smart', 'Smart', nodes[4], nodes.slice(4), true),
  US备用: group('US备用', 'Selector', nodes[4], nodes.slice(4), true),
})

// Keep the folder bar visible in auto mode and provide enough rows to scroll past it.
for (let index = 0; index < 30; index += 1) {
  const name = '模拟线路 ' + String(index + 1).padStart(2, '0')
  const members = index % 2 === 0 ? ['US备用', ...nodes] : nodes
  mock.proxies[name] = group(name, 'Selector', members[0], members)
}

const lastSampleAt = new Date().toISOString()
for (const name of [...nodes, 'US聚合Smart']) {
  metricsNodes[name] = {
    availability: 0.999,
    coverageSeconds: 86370,
    firstSampleAt: new Date(Date.parse(lastSampleAt) - 86370000).toISOString(),
    lastSampleAt,
    sampleCount: 2880,
    successCount: 2877,
    failureCount: 3,
    avgDelay: 130,
    minDelay: 110,
    maxDelay: 220,
    lastDelay: 130,
    lastSuccessAt: lastSampleAt,
    lastFailureAt: null,
    lossRate: null,
    lossSource: null,
  }
}

try {
  process.env.METRICS_PROXY_TARGET = mock.url
  const server = await createServer({ server: { host: '127.0.0.1', port, strictPort: true } })
  await server.listen()
  console.log(
    'Proxy chain preview: http://127.0.0.1:' +
      port +
      '/?hostname=127.0.0.1&port=' +
      mock.port +
      '#/proxies',
  )
} catch (error) {
  await mock.close()
  throw error
}
