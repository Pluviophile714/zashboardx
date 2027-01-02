import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfig, resolveAutoUnlockEnabled } from './config.js'

test('defaults to a short observer collection interval', () => {
  const config = loadConfig({} as NodeJS.ProcessEnv)

  assert.equal(config.probeIntervalSeconds, 30)
  assert.equal(config.metricsCacheTtlSeconds, 10)
  assert.equal(config.metricsCacheRefreshDebounceMs, 1500)
})

test('uses scrape interval as the preferred observer collection interval', () => {
  const config = loadConfig({
    SCRAPE_INTERVAL_SECONDS: '60',
    PROBE_INTERVAL_SECONDS: '300',
  } as NodeJS.ProcessEnv)

  assert.equal(config.probeIntervalSeconds, 60)
})

test('keeps probe interval as a backward-compatible collection interval fallback', () => {
  const config = loadConfig({
    PROBE_INTERVAL_SECONDS: '120',
  } as NodeJS.ProcessEnv)

  assert.equal(config.probeIntervalSeconds, 120)
})

test('allows tuning metrics aggregation cache timing', () => {
  const config = loadConfig({
    METRICS_CACHE_REFRESH_DEBOUNCE_MS: '500',
    METRICS_CACHE_TTL_SECONDS: '5',
  } as NodeJS.ProcessEnv)

  assert.equal(config.metricsCacheTtlSeconds, 5)
  assert.equal(config.metricsCacheRefreshDebounceMs, 500)
})

test('defaults auto-unlock on and validates the environment overrides', () => {
  const defaults = loadConfig({})
  assert.equal(defaults.autoUnlockEnabled, true)
  assert.equal(defaults.autoUnlockFailureThreshold, 3)
  assert.equal(defaults.autoUnlockCooldownSeconds, 60)
  for (const value of ['False', '0', 'off', ' no ']) {
    assert.equal(loadConfig({ AUTO_UNLOCK_ENABLED: value }).autoUnlockEnabled, false)
  }
  for (const value of ['TRUE', '1', 'on', 'yes', 'invalid']) {
    assert.equal(loadConfig({ AUTO_UNLOCK_ENABLED: value }).autoUnlockEnabled, true)
  }
  const overrides = loadConfig({
    AUTO_UNLOCK_FAILURE_THRESHOLD: '2',
    AUTO_UNLOCK_COOLDOWN_SECONDS: '0',
  })
  assert.equal(overrides.autoUnlockFailureThreshold, 2)
  assert.equal(overrides.autoUnlockCooldownSeconds, 0)
  for (const value of ['-1', '1.5', 'invalid', '']) {
    const invalid = loadConfig({
      AUTO_UNLOCK_FAILURE_THRESHOLD: value,
      AUTO_UNLOCK_COOLDOWN_SECONDS: value,
    })
    assert.equal(invalid.autoUnlockFailureThreshold, 3)
    assert.equal(invalid.autoUnlockCooldownSeconds, 60)
  }
  assert.equal(loadConfig({ AUTO_UNLOCK_FAILURE_THRESHOLD: '1' }).autoUnlockFailureThreshold, 3)
  assert.equal(resolveAutoUnlockEnabled(true, '0'), false)
  assert.equal(resolveAutoUnlockEnabled(false, '1'), true)
  assert.equal(resolveAutoUnlockEnabled(false, null), false)
})
