export const DEFAULT_PROBE_TEST_URL = 'https://www.gstatic.com/generate_204'

export type MetricsHelperConfig = {
  mihomoBaseUrl: string
  mihomoSecret: string
  bindHost: string
  port: number
  probeIntervalSeconds: number
  probeConcurrency: number
  probeTimeoutMs: number
  probeTestUrl: string
  fallbackProbeStaleSeconds: number
  probeWindowHours: number
  retentionDays: number
  databasePath: string
  metricsCacheTtlSeconds: number
  metricsCacheRefreshDebounceMs: number
  autoUnlockEnabled: boolean
  autoUnlockFailureThreshold: number
  autoUnlockCooldownSeconds: number
}

const parseInteger = (value: string | undefined, fallback: number, min: number) => {
  const parsed = Number(value)

  if (!Number.isInteger(parsed) || parsed < min) {
    return fallback
  }

  return parsed
}

const parseBoolean = (value: string | undefined, fallback: boolean) => {
  switch (value?.trim().toLowerCase()) {
    case 'false':
    case '0':
    case 'off':
    case 'no':
      return false
    case 'true':
    case '1':
    case 'on':
    case 'yes':
      return true
    default:
      return fallback
  }
}

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): MetricsHelperConfig => ({
  mihomoBaseUrl: env.MIHOMO_BASE_URL || 'http://127.0.0.1:9090',
  mihomoSecret: env.MIHOMO_SECRET || '',
  bindHost: env.METRICS_BIND_HOST || '0.0.0.0',
  port: parseInteger(env.METRICS_PORT, 8787, 1),
  probeIntervalSeconds: parseInteger(
    env.SCRAPE_INTERVAL_SECONDS ?? env.PROBE_INTERVAL_SECONDS,
    30,
    30,
  ),
  probeConcurrency: parseInteger(env.PROBE_CONCURRENCY, 8, 1),
  probeTimeoutMs: parseInteger(env.PROBE_TIMEOUT_MS, 5000, 500),
  probeTestUrl: env.PROBE_TEST_URL || DEFAULT_PROBE_TEST_URL,
  fallbackProbeStaleSeconds: parseInteger(env.FALLBACK_PROBE_STALE_SECONDS, 120, 30),
  probeWindowHours: parseInteger(env.PROBE_WINDOW_HOURS, 24, 1),
  retentionDays: parseInteger(env.METRICS_RETENTION_DAYS, 7, 1),
  databasePath: env.METRICS_DATABASE_PATH || '/data/metrics.sqlite',
  metricsCacheTtlSeconds: parseInteger(env.METRICS_CACHE_TTL_SECONDS, 10, 1),
  metricsCacheRefreshDebounceMs: parseInteger(env.METRICS_CACHE_REFRESH_DEBOUNCE_MS, 1500, 0),
  autoUnlockEnabled: parseBoolean(env.AUTO_UNLOCK_ENABLED, true),
  autoUnlockFailureThreshold: parseInteger(env.AUTO_UNLOCK_FAILURE_THRESHOLD, 3, 2),
  autoUnlockCooldownSeconds: parseInteger(
    env.AUTO_UNLOCK_COOLDOWN_SECONDS?.trim() || undefined,
    60,
    0,
  ),
})

export const resolveAutoUnlockEnabled = (defaultEnabled: boolean, saved: string | null) =>
  saved === '1' || (saved !== '0' && defaultEnabled)
