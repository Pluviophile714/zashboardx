import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveSmartFallbackSource } from '../smartLatencyFallback.ts'

const proxies = {
  ProxyGame: { type: 'Selector', now: 'Aggregate', all: ['Aggregate'] },
  Aggregate: { type: 'Smart', now: 'Smart - Select', all: ['Select', 'Loop', 'NestedSmart'] },
  Select: { type: 'Selector', now: 'Recommended', all: ['Recommended'] },
  Loop: { type: 'Selector', now: 'Aggregate', all: ['Aggregate'] },
  NestedSmart: { type: 'Smart', now: 'Smart - Select', all: ['Select'] },
  Recommended: { type: 'Trojan' },
  Active: { type: 'Trojan' },
}

const resolve = ({
  name = 'ProxyGame',
  active = '',
  recommended = 'Select',
  own = false,
  activeHasSamples = true,
} = {}) =>
  resolveSmartFallbackSource(
    name,
    proxies,
    () => own,
    () => active,
    (group) => (group === 'NestedSmart' ? 'Select' : recommended),
    (node) => node === 'Recommended' || (node === 'Active' && activeHasSamples),
  )

test('prefers the active connection leaf over the ranked branch', () => {
  assert.deepEqual(resolve({ active: 'Active' }), { name: 'Active', source: 'active' })
})

test('resolves the Smart recommendation through a selected subgroup to the leaf', () => {
  const expected = { name: 'Recommended', source: 'recommended' }
  assert.deepEqual(resolve(), expected)
  assert.deepEqual(resolve({ name: 'Aggregate' }), expected)
  assert.deepEqual(resolve({ recommended: 'NestedSmart' }), expected)
  assert.deepEqual(resolve({ active: 'Unknown' }), expected)
  assert.deepEqual(resolve({ active: 'Active', activeHasSamples: false }), expected)
})

test('does not replace own Smart samples or affect ordinary groups', () => {
  assert.equal(resolve({ own: true, active: 'Active' }), undefined)
  assert.equal(resolve({ name: 'Select' }), undefined)
  assert.equal(resolve({ name: 'Recommended' }), undefined)
})

test('rejects unknown members, placeholder names, and cycles', () => {
  assert.equal(resolve({ recommended: 'Active' }), undefined)
  assert.equal(resolve({ recommended: 'Smart - Select' }), undefined)
  assert.equal(resolve({ recommended: 'Loop' }), undefined)
})

test('can walk Smart now through an ordinary group before rankings appear', () => {
  const selected = { ...proxies, Aggregate: { ...proxies.Aggregate, now: 'Select' } }
  assert.deepEqual(
    resolveSmartFallbackSource(
      'Aggregate',
      selected,
      () => false,
      () => '',
      () => '',
      () => true,
    ),
    { name: 'Recommended', source: 'recommended' },
  )
})

test('follows a fixed member through a nested Smart without borrowing an unrelated leaf', () => {
  const selected = {
    ...proxies,
    Aggregate: { ...proxies.Aggregate, now: 'NestedSmart', fixed: 'NestedSmart' },
    NestedSmart: { ...proxies.NestedSmart, now: 'Select', fixed: 'Select' },
  }
  const resolveFixed = (hasNodeSamples: (name: string) => boolean, own = false) =>
    resolveSmartFallbackSource(
      'ProxyGame',
      selected,
      () => own,
      () => 'Active',
      () => 'Active',
      hasNodeSamples,
    )
  assert.deepEqual(
    resolveFixed(() => true),
    { name: 'Recommended', source: 'fixed' },
  )
  assert.equal(
    resolveFixed((name) => name === 'Active'),
    undefined,
  )
  assert.equal(
    resolveFixed(() => true, true),
    undefined,
  )
  selected.NestedSmart.fixed = 'Loop'
  assert.equal(
    resolveFixed(() => true),
    undefined,
  )
})
