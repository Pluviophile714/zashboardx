import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  closeProxyGroupChain,
  openProxyGroupChain,
  proxyGroupChainInitialChild,
  proxyGroupChainModalOpen,
  proxyGroupChainTarget,
} from '../proxy-group-chain.ts'

const modal = readFileSync(
  new URL('../../components/proxies/ProxyGroupChainModal.vue', import.meta.url),
  'utf8',
)

test('choosing a child from the chain strip only updates browse state', () => {
  const start = modal.indexOf('const browseInto')
  const end = modal.indexOf('const drillInto', start)
  assert.ok(start >= 0 && end > start)
  assert.doesNotMatch(modal.slice(start, end), /handlerProxySelect/)
  assert.match(modal.slice(start, end), /browsePath\.value = nextPath/)
  assert.match(modal.slice(start, end), /selectedProxy\.value = childName/)
})

test('the chain strip receives explicit browse path and child navigation', () => {
  assert.match(modal, /:path="browsePath"/)
  assert.match(modal, /@browse-children="openChildChoices"/)
  assert.match(modal, /:browse-only="isBrowseOnly"/)
})

test('opening at a child keeps the parent as the root and clears the child on a normal open', () => {
  try {
    openProxyGroupChain('Proxy', 'Alternate')
    assert.equal(proxyGroupChainModalOpen.value, true)
    assert.equal(proxyGroupChainTarget.value, 'Proxy')
    assert.equal(proxyGroupChainInitialChild.value, 'Alternate')

    openProxyGroupChain('Proxy')
    assert.equal(proxyGroupChainInitialChild.value, '')

    openProxyGroupChain('Proxy', 'Alternate')
    closeProxyGroupChain()
    assert.equal(proxyGroupChainModalOpen.value, false)
    assert.equal(proxyGroupChainTarget.value, '')
    assert.equal(proxyGroupChainInitialChild.value, '')
  } finally {
    closeProxyGroupChain()
  }
})
