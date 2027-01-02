import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const readSource = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

const latencyTag = readSource('../../components/proxies/LatencyTag.vue')
const desktopHeader = readSource('../../components/proxies/ProxyGroupHeader.vue')
const mobileHeader = readSource('../../components/proxies/ProxyGroupHeaderForMobile.vue')
const nodeCard = readSource('../../components/proxies/ProxyNodeCard.vue')
const renderList = readSource('../../composables/use-render-proxy-list.ts')

test('desktop and mobile group headers use the shared Metrics latency resolution', () => {
  for (const header of [desktopHeader, mobileHeader]) {
    assert.match(header, /<LatencyTag[^>]*:name="proxyGroup.now"[^>]*:group-name="proxyGroup.name"/)
  }
})

test('latency tags and proxy list availability share the same resolver', () => {
  assert.match(latencyTag, /getProxyDisplayLatency\(props.name \?\? '', props.groupName\)/)
  assert.match(renderList, /getProxyDisplayLatency\(name, groupName\)/)
  assert.match(nodeCard, /proxyLatencyTest\(props.name, \{ groupName: props.groupName \}\)/)
  assert.match(nodeCard, /getSmartFallbackSource\(props.name\)/)
})
