import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getFirstPathDivergence,
  isSameGroupPath,
  pathThroughChild,
  pathToGroup,
  resolveProxyGroupBrowseAction,
} from '../proxyGroupBrowse.ts'

test('a child group under Smart or other automatic groups still opens for browsing', () => {
  assert.equal(resolveProxyGroupBrowseAction('Smart', true, false), 'drill')
  assert.equal(resolveProxyGroupBrowseAction('URLTest', true, false), 'drill')
})

test('a Fallback member group can be selected without drilling into it', () => {
  assert.equal(resolveProxyGroupBrowseAction('Fallback', true, false), 'select')
  assert.equal(resolveProxyGroupBrowseAction('Fallback', true, true, true), 'select')
  assert.equal(resolveProxyGroupBrowseAction('Fallback', true, true, false), 'drill')
})

test('selector group clicks select the live member unless the branch is view-only', () => {
  assert.equal(resolveProxyGroupBrowseAction('Selector', true, false), 'select')
  assert.equal(resolveProxyGroupBrowseAction('Selector', false, false), 'select')
  assert.equal(resolveProxyGroupBrowseAction('Selector', true, true), 'drill')
  assert.equal(resolveProxyGroupBrowseAction('Selector', false, true), 'ignore')
})

test('browsing a sibling truncates the displayed path without changing the active path', () => {
  const active = ['AI', 'ISP-US', 'ISP-US-Manual', 'US-Main']
  const path = pathThroughChild(active, 'ISP-US', 'US-Smart')

  assert.deepEqual(path, ['AI', 'ISP-US', 'US-Smart'])
  assert.deepEqual(pathToGroup(active, 'ISP-US'), ['AI', 'ISP-US'])
  assert.deepEqual(getFirstPathDivergence(path!, active), { parent: 'ISP-US', child: 'US-Smart' })
  assert.equal(isSameGroupPath(path!, active), false)
})

test('prevents a browser path from revisiting an ancestor', () => {
  assert.equal(pathThroughChild(['AI', 'ISP-US'], 'ISP-US', 'AI'), null)
})

test('detects a divergent branch even when its last group is shared with the live route', () => {
  assert.deepEqual(
    getFirstPathDivergence(['AI', 'Backup', 'Shared'], ['AI', 'Primary', 'Shared']),
    { parent: 'AI', child: 'Backup' },
  )
  assert.equal(getFirstPathDivergence(['AI', 'Primary'], ['AI', 'Primary', 'Shared']), null)
})
