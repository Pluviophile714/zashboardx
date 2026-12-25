import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const readSource = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

const smartOutbound = readSource('../../components/proxies/smartOutbound.ts')
const desktopHeader = readSource('../../components/proxies/ProxyGroupHeader.vue')
const mobileHeader = readSource('../../components/proxies/ProxyGroupHeaderForMobile.vue')
const nodeCard = readSource('../../components/proxies/ProxyNodeCard.vue')

test('desktop and mobile group headers use the shared Metrics latency resolution', () => {
  assert.match(desktopHeader, /getProxyGroupMetricsLatency\(proxyGroup\.value\.now\)/)
  assert.match(mobileHeader, /getProxyGroupMetricsLatency\(proxyGroup\.value\.now\)/)
  assert.match(desktopHeader, /:latency-override="currentMetricsLatency"/)
  assert.match(mobileHeader, /:latency-override="currentMetricsLatency"/)
})

test('group headers resolve the same Metrics source and latest sample as node cards', () => {
  assert.match(smartOutbound, /getProxyMetricsCandidateNames\(/)
  assert.match(smartOutbound, /getLatestProxyMetricsSample\(sourceName\)/)
  assert.match(smartOutbound, /proxyMetricsMap\.value\[sourceName\]/)
  assert.match(nodeCard, /getR5sLatencySamples\(\)\?\.samples\.at\(-1\)/)
  assert.doesNotMatch(nodeCard, /getLatencyByName\(sampleSourceName/)
})
