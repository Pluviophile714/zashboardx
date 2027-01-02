import assert from 'node:assert/strict'
import test from 'node:test'
import { getHealthCheckedSmartGroups } from '../../../packages/metrics-helper/src/proxyMonitoring.ts'
import { getProxyMetricsCandidateNames } from '../proxyMetricsCandidates.ts'

const proxies = {
  Selector: { type: 'Selector', all: ['Leaf', 'Smart', 'Aggregate'] },
  Fallback: { type: 'Fallback', all: ['Leaf', 'Smart'] },
  Aggregate: { type: 'Smart', all: ['Leaf'] },
  Smart: { type: 'Smart', all: ['Leaf'] },
  Leaf: { type: 'Trojan' },
}

const candidatesFor = (name: string, outbound: string, resolved: string) =>
  getProxyMetricsCandidateNames(
    proxies,
    name,
    outbound,
    resolved,
    getHealthCheckedSmartGroups(proxies),
  )

test('skips old ordinary group metrics when resolving to a leaf', () => {
  const metrics = new Map([
    ['Selector', 1],
    ['Fallback', 1],
    ['Leaf', 120],
  ])
  const candidates = candidatesFor('Selector', 'Fallback', 'Leaf')

  assert.deepEqual(candidates, ['Leaf'])
  assert.equal(
    candidates.find((name) => metrics.has(name)),
    'Leaf',
  )
  assert.deepEqual(candidatesFor('Selector', '', 'Selector'), [])
})

test('keeps Smart group metrics ahead of the active outbound and deduplicates candidates', () => {
  assert.deepEqual(candidatesFor('Smart', 'Leaf', 'Leaf'), ['Smart', 'Leaf'])
  assert.deepEqual(candidatesFor('Leaf', '', 'Leaf'), ['Leaf'])
  assert.deepEqual(candidatesFor('Aggregate', 'Leaf', 'Aggregate'), ['Leaf'])
})
