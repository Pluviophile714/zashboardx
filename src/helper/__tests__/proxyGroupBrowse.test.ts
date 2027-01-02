import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canSelectBranchLeaf,
  getFirstPathDivergence,
  isSameGroupPath,
  pathThroughChild,
  pathToGroup,
  resolveProxyGroupBrowseAction,
} from '../proxyGroupBrowse.ts'

for (const [type, liveGroup, inactiveGroup] of [
  ['Smart', 'select', 'select'],
  ['URLTest', 'select', 'select'],
  ['url-test', 'select', 'select'],
  ['Fallback', 'select', 'select'],
  ['Selector', 'select', 'drill'],
  ['LoadBalance', 'drill', 'drill'],
  ['load-balance', 'drill', 'drill'],
] as const) {
  test(type + ' card actions on live, inactive, and shared branches', () => {
    for (const [browseOnly, allowBranchSelection, groupAction, leafAction] of [
      [false, false, liveGroup, 'select'],
      [true, true, inactiveGroup, 'ignore'],
      [true, false, 'drill', 'ignore'],
    ] as const) {
      assert.equal(
        resolveProxyGroupBrowseAction(type, true, browseOnly, allowBranchSelection),
        groupAction,
      )
      assert.equal(
        resolveProxyGroupBrowseAction(type, false, browseOnly, allowBranchSelection),
        leafAction,
      )
    }
  })
}

test('offers a leaf pin in an inactive automatic group even when the member is already routed', () => {
  for (const type of ['Smart', 'Fallback', 'URLTest', 'url-test']) {
    assert.equal(canSelectBranchLeaf({ type, now: 'Leaf', fixed: '' }, 'Leaf'), true)
    assert.equal(canSelectBranchLeaf({ type, now: 'Leaf', fixed: 'Other' }, 'Leaf'), true)
    assert.equal(canSelectBranchLeaf({ type, now: 'Leaf', fixed: 'Leaf' }, 'Leaf'), false)
  }
})

test('offers only a different leaf in a Selector and no leaf in a LoadBalance group', () => {
  assert.equal(canSelectBranchLeaf({ type: 'Selector', now: 'Leaf' }, 'Leaf'), false)
  assert.equal(canSelectBranchLeaf({ type: 'Selector', now: 'Other' }, 'Leaf'), true)
  assert.equal(canSelectBranchLeaf({ type: 'LoadBalance', now: 'Other' }, 'Leaf'), false)
  assert.equal(canSelectBranchLeaf(undefined, 'Leaf'), false)
})

test('a replaced or removed preview child diverges only while viewing the child', () => {
  const preview = ['Google', 'Smart', 'US1']
  for (const live of [
    ['Google', 'Smart', 'US2'],
    ['Google', 'Smart'],
  ]) {
    assert.equal(getFirstPathDivergence(pathToGroup(preview, 'Smart'), live), null)
    assert.deepEqual(getFirstPathDivergence(pathToGroup(preview, 'US1'), live), {
      parent: 'Smart',
      child: 'US1',
    })
  }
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
