import assert from 'node:assert/strict'
import test from 'node:test'
import { getHealthCheckedSmartGroups } from '../../../packages/metrics-helper/src/proxyMonitoring.ts'

test('recognizes every auto-check parent spelling and follows direct membership only', () => {
  for (const type of ['Fallback', 'URLTest', 'url-test', 'LoadBalance', 'load-balance', 'SMART']) {
    const proxies = {
      Parent: { type, all: ['Checked', 'Selector', 'Missing'] },
      Checked: { type: 'SmArT', all: ['Leaf'] },
      Selector: { type: 'Selector', all: ['Aggregate', 'Checked', 'Parent'] },
      Aggregate: { type: 'Smart', all: ['Aggregate', 'Selector'] },
      Leaf: { type: 'Trojan' },
    }
    assert.deepEqual([...getHealthCheckedSmartGroups(proxies)], ['Checked'], type)
  }
})

test('classifies cross-references between Smart groups without following cycles', () => {
  assert.deepEqual(
    [
      ...getHealthCheckedSmartGroups({
        One: { type: 'Smart', all: ['Two'] },
        Two: { type: 'Smart', all: ['One'] },
        Lonely: { type: 'Smart', all: ['Lonely'] },
      }),
    ],
    ['Two', 'One'],
  )
})
