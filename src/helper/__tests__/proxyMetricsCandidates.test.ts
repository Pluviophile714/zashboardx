import assert from 'node:assert/strict'
import test from 'node:test'
import { getProxyMetricsCandidateNames } from '../proxyMetricsCandidates.ts'

const proxies = {
  Selector: { type: 'Selector', all: ['Leaf', 'Smart'] },
  Fallback: { type: 'Fallback', all: ['Leaf'] },
  Smart: { type: 'Smart', all: ['Leaf'] },
  Leaf: { type: 'Trojan' },
}

test('skips old ordinary group metrics when resolving to a leaf', () => {
  const metrics = new Map([
    ['Selector', 1],
    ['Fallback', 1],
    ['Leaf', 120],
  ])
  const candidates = getProxyMetricsCandidateNames(proxies, 'Selector', 'Fallback', 'Leaf')

  assert.deepEqual(candidates, ['Leaf'])
  assert.equal(
    candidates.find((name) => metrics.has(name)),
    'Leaf',
  )
  assert.deepEqual(getProxyMetricsCandidateNames(proxies, 'Selector', '', 'Selector'), [])
})

test('keeps Smart group metrics ahead of the active outbound and deduplicates candidates', () => {
  assert.deepEqual(getProxyMetricsCandidateNames(proxies, 'Smart', 'Leaf', 'Leaf'), [
    'Smart',
    'Leaf',
  ])
  assert.deepEqual(getProxyMetricsCandidateNames(proxies, 'Leaf', '', 'Leaf'), ['Leaf'])
})
