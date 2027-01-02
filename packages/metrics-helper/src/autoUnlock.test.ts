import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AutoUnlockGuard, type AutoUnlockEvent } from './autoUnlock.js'
import { DEFAULT_PROBE_TEST_URL } from './config.js'
import type { MihomoProxy, MihomoProxySnapshot, ProxyNodeTarget } from './mihomoClient.js'

const start = Date.UTC(2026, 6, 4)
const round = 30_000
const node = (ms: number, delay: number): MihomoProxy => ({
  type: 'Trojan',
  alive: delay > 0,
  history: [{ time: new Date(start + ms).toISOString(), delay }],
})
const ipv6 = 'https://ipv6.google.com/generate_204'
const provider = '主用服务商'
const providerUrl = 'https://cp.cloudflare.com/generate_204'
const locked = 'Google-US聚合Smart'
const failed = '🇺🇸 USA 美国 05 [主]'

const setup = (options: Partial<ConstructorParameters<typeof AutoUnlockGuard>[0]> = {}) => {
  const events: AutoUnlockEvent[] = []
  const calls: unknown[] = []
  const proxies: Record<string, MihomoProxy> = {
    [locked]: { type: 'Smart', fixed: failed, all: [failed, 'Backup'] },
    Backup: node(0, 90),
  }
  const snapshot: MihomoProxySnapshot = {
    nodes: [],
    proxies,
    providerProxies: new Map([[failed, { proxy: node(0, 0), providerName: provider }]]),
    providerTestUrls: new Map([[provider, providerUrl]]),
    healthCheckedSmartGroups: new Set(),
  }
  const controls = {
    now: start,
    probe: ({ nodeName }: ProxyNodeTarget): boolean | Promise<boolean> => nodeName !== failed,
    delay: (success: boolean): number | null => (success ? 90 : null),
    live: (group: string): MihomoProxy => proxies[group],
  }
  const guard = new AutoUnlockGuard({
    enabled: true,
    failureThreshold: 3,
    cooldownSeconds: 60,
    probeTestUrl: DEFAULT_PROBE_TEST_URL,
    probeTimeoutMs: 5000,
    now: () => controls.now,
    onUnlock: (event) => events.push(event),
    client: {
      probeNodeTarget: async (target, testUrl, timeoutMs) => {
        calls.push(['probe', target, testUrl, timeoutMs])
        const success = await controls.probe(target)
        return {
          ...target,
          testUrl,
          success,
          delay: controls.delay(success),
          timestamp: new Date(controls.now).toISOString(),
        }
      },
      getProxy: async (group) => {
        calls.push(['get', group])
        return controls.live(group)
      },
      unfixedProxy: async (group) => {
        calls.push(['delete', group])
        proxies[group].fixed = ''
        return true
      },
    },
    ...options,
  })
  const setLeaf = (ms: number, delay: number) =>
    (snapshot.providerProxies.get(failed)!.proxy = node(ms, delay))
  const inspect = (ms: number) => {
    controls.now = start + ms
    return guard.inspect(snapshot)
  }
  const group = (name = locked) =>
    guard.getStatus().trackedGroups.find((entry) => entry.groupName === name)
  const probedNodes = () =>
    calls.flatMap((call) => {
      const [method, target] = call as [string, ProxyNodeTarget]
      return method === 'probe' ? [target.nodeName] : []
    })
  return { calls, controls, events, group, guard, inspect, probedNodes, proxies, setLeaf, snapshot }
}

test('keeps a healthy provider lock quiet and clears one failed sample after recovery', async () => {
  const fixture = setup()
  fixture.setLeaf(0, 80)
  await fixture.inspect(0)
  assert.equal(fixture.group()?.status, 'healthy')
  assert.deepEqual(fixture.calls, [])
  fixture.setLeaf(round, 0)
  await fixture.inspect(round)
  assert.equal(fixture.group()?.consecutiveFailures, 1)
  fixture.setLeaf(round * 2, 88)
  await fixture.inspect(round * 2)
  assert.equal(fixture.group()?.consecutiveFailures, 0)
  assert.deepEqual(fixture.calls, [])
})

test('counts real confirmations instead of duplicate history and its own probe echo', async () => {
  const fixture = setup()
  await fixture.inspect(0)
  assert.equal(fixture.group()?.consecutiveFailures, 1)
  await fixture.inspect(round)
  assert.equal(fixture.group()?.consecutiveFailures, 2)
  const failedProbe = ['probe', { nodeName: failed, providerName: provider }, providerUrl, 5000]
  assert.deepEqual(fixture.calls, [failedProbe])

  fixture.setLeaf(round + 2000, 0)
  await fixture.inspect(round * 2)
  assert.deepEqual(fixture.calls, [
    failedProbe,
    failedProbe,
    ['probe', { nodeName: 'Backup', providerName: undefined }, DEFAULT_PROBE_TEST_URL, 5000],
    ['get', locked],
    ['delete', locked],
  ])
  assert.equal(fixture.group(), undefined)
  assert.equal(fixture.events.length, 1)
  const [event] = fixture.events
  assert.ok(event.id)
  assert.deepEqual(event, {
    id: event.id,
    timestamp: new Date(start + round * 2).toISOString(),
    groupName: locked,
    groupType: 'Smart',
    fixedMember: failed,
    resolvedTarget: failed,
    failureCount: 3,
    reason: 'target_unavailable',
    healthyAlternative: 'Backup',
    healthyAlternativeTarget: 'Backup',
  })
  assert.deepEqual(fixture.guard.getStatus().recentEvents, [event])
})

test('an old failed sample cannot build a streak when the active confirmation succeeds', async () => {
  const fixture = setup()
  fixture.controls.probe = () => true
  for (const ms of [0, round, round * 2, round * 3]) await fixture.inspect(ms)
  assert.equal(fixture.group()?.status, 'healthy')
  assert.equal(fixture.group()?.consecutiveFailures, 0)
  assert.equal(fixture.calls.length, 1)
  assert.deepEqual(fixture.events, [])
})

for (const [groupType, selection] of [
  ['Smart', '谷歌-美1'],
  ['Fallback', '优-日本-手选'],
]) {
  test(groupType + ' follows a Selector past its stale health to the provider leaf', async () => {
    const fixture = setup({ failureThreshold: 2 })
    fixture.proxies[locked] = {
      type: groupType,
      fixed: selection,
      all: [selection, 'Healthy selector'],
    }
    fixture.proxies[selection] = { ...node(-172_800_000, 205), type: 'Selector', now: failed }
    fixture.proxies['Healthy selector'] = { ...node(0, 0), type: 'Selector', now: 'Backup' }
    await fixture.inspect(0)
    assert.equal(fixture.group()?.resolvedTarget, failed)
    assert.equal(fixture.group()?.consecutiveFailures, 1)
    await fixture.inspect(round)
    assert.deepEqual(fixture.calls[0], [
      'probe',
      { nodeName: failed, providerName: provider },
      providerUrl,
      5000,
    ])
    assert.equal(fixture.events[0]?.fixedMember, selection)
    assert.equal(fixture.events[0]?.healthyAlternative, 'Healthy selector')
    assert.equal(fixture.events[0]?.healthyAlternativeTarget, 'Backup')
  })
}

test('stops before DELETE when no sibling is healthy in the snapshot', async () => {
  const fixture = setup()
  fixture.proxies.Backup = node(0, 0)
  for (const ms of [0, round, round * 2]) {
    fixture.setLeaf(ms, 0)
    await fixture.inspect(ms)
  }
  assert.equal(fixture.group()?.status, 'blocked_no_alternative')
  assert.deepEqual(fixture.calls, [])
})

test('blocks widespread failure after at most three distinct healthy sibling probes', async () => {
  const fixture = setup({ failureThreshold: 2 })
  fixture.controls.probe = () => false
  for (const name of ['B2', 'B3', 'B4']) fixture.proxies[name] = node(0, 88)
  fixture.proxies.Duplicate = { type: 'Selector', now: 'Backup' }
  fixture.proxies[locked].all!.push('Duplicate', 'B2', 'B3', 'B4')
  await fixture.inspect(0)
  fixture.setLeaf(round, 0)
  await fixture.inspect(round)
  assert.equal(fixture.group()?.status, 'blocked_no_alternative')
  assert.deepEqual(
    fixture.calls.map((call) => (call as [string, ProxyNodeTarget])[1].nodeName),
    ['Backup', 'B2', 'B3'],
  )
  assert.deepEqual(fixture.events, [])
})

for (const recovered of [true, false]) {
  const outcome = recovered ? 'keeps the recovered lock' : 'unlocks when only the sibling recovers'
  test('rechecks the locked provider leaf after a WAN outage and ' + outcome, async () => {
    const fixture = setup()
    const selection = '谷歌-美1'
    fixture.proxies[locked] = {
      type: 'Smart',
      fixed: selection,
      all: [selection, 'Backup', 'B2', 'B3'],
    }
    fixture.proxies[selection] = { type: 'Selector', now: failed }
    fixture.proxies.B2 = node(0, 100)
    fixture.proxies.B3 = node(0, 110)
    fixture.controls.probe = () => false

    for (const ms of [0, round, 2 * round]) await fixture.inspect(ms)
    assert.equal(fixture.group()?.status, 'blocked_no_alternative')
    assert.equal(fixture.group()?.consecutiveFailures, 3)
    assert.deepEqual(fixture.probedNodes(), [failed, failed, 'Backup', 'B2', 'B3'])
    assert.equal(fixture.events.length, 0)

    fixture.calls.length = 0
    fixture.controls.probe = ({ nodeName }) => nodeName !== failed || recovered
    await fixture.inspect(3 * round)

    if (recovered) {
      assert.deepEqual(fixture.probedNodes(), [failed])
      assert.equal(fixture.calls.length, 1)
      assert.equal(fixture.group()?.status, 'healthy')
      assert.equal(fixture.group()?.consecutiveFailures, 0)
      assert.equal(fixture.proxies[locked].fixed, selection)
      assert.deepEqual(fixture.events, [])
    } else {
      assert.deepEqual(fixture.probedNodes(), [failed, 'Backup'])
      assert.deepEqual(fixture.calls.slice(2), [
        ['get', locked],
        ['delete', locked],
      ])
      assert.equal(fixture.events[0]?.healthyAlternativeTarget, 'Backup')
    }
  })
}

test('does not count a successful probe response with zero delay as a healthy alternative', async () => {
  const fixture = setup({ failureThreshold: 2 })
  fixture.controls.probe = () => true
  fixture.controls.delay = () => 0
  await fixture.inspect(0)
  await fixture.inspect(round)
  assert.deepEqual(fixture.probedNodes(), [failed, 'Backup'])
  assert.equal(fixture.group()?.status, 'blocked_no_alternative')
  assert.equal(fixture.proxies[locked].fixed, failed)
  assert.deepEqual(fixture.events, [])
})

test('tries distinct healthy leaves across unlocked sibling groups that share their first leaf', async () => {
  const fixture = setup({ failureThreshold: 2 })
  fixture.proxies[locked] = {
    type: 'Fallback',
    fixed: failed,
    all: [failed, 'First Smart', 'Second Smart'],
  }
  fixture.proxies['First Smart'] = { type: 'Smart', all: ['Backup', 'First only'] }
  fixture.proxies['Second Smart'] = {
    type: 'Smart',
    all: ['Deprioritized', 'Backup', 'Alias of Backup', 'Healthy leaf'],
  }
  fixture.proxies['First only'] = node(0, 90)
  fixture.proxies['Alias of Backup'] = { type: 'Selector', now: 'Backup' }
  fixture.proxies['Deprioritized'] = { ...node(0, 90), alive: false }
  fixture.proxies['Healthy leaf'] = node(0, 90)
  fixture.controls.probe = ({ nodeName }) => nodeName === 'Healthy leaf'

  await fixture.inspect(0)
  fixture.setLeaf(round, 0)
  await fixture.inspect(round)

  assert.deepEqual(fixture.probedNodes(), ['Backup', 'First only', 'Healthy leaf'])
  assert.deepEqual(fixture.calls.slice(3), [
    ['get', locked],
    ['delete', locked],
  ])
  assert.equal(fixture.events[0]?.healthyAlternative, 'Second Smart')
  assert.equal(fixture.events[0]?.healthyAlternativeTarget, 'Healthy leaf')
})

test('ignores IPv6-only failures and cold starts, including mixed history', async () => {
  const fixture = setup()
  fixture.snapshot.providerProxies.get(failed)!.proxy = { type: 'Trojan', alive: false }
  await fixture.inspect(0)
  assert.equal(fixture.group()?.status, 'unknown')
  const proxy = fixture.snapshot.providerProxies.get(failed)!.proxy
  const ipv6History = node(round, 0).history!
  proxy.history = ipv6History
  proxy.extra = { [ipv6]: { history: ipv6History } }
  await fixture.inspect(round)
  assert.equal(fixture.group()?.status, 'unknown')
  proxy.history = [...node(0, 100).history!, ...ipv6History]
  await fixture.inspect(round * 2)
  assert.equal(fixture.group()?.status, 'healthy')
  assert.equal(fixture.group()?.consecutiveFailures, 0)
  assert.deepEqual(fixture.calls, [])
})

test('resets failures on a new fixed member or a changed Selector selection', async () => {
  const fixture = setup()
  fixture.proxies[locked].fixed = 'Selector'
  fixture.proxies[locked].all!.push('Selector', 'Another')
  fixture.proxies.Selector = { type: 'Selector', now: failed }
  fixture.proxies.Another = node(0, 0)
  await fixture.inspect(0)
  await fixture.inspect(round)
  assert.equal(fixture.group()?.consecutiveFailures, 2)
  fixture.proxies.Selector.now = 'Another'
  await fixture.inspect(round * 2)
  assert.equal(fixture.group()?.resolvedTarget, 'Another')
  assert.equal(fixture.group()?.consecutiveFailures, 1)
  fixture.proxies[locked].fixed = 'Another'
  await fixture.inspect(round * 3)
  assert.equal(fixture.group()?.consecutiveFailures, 1)
  assert.equal(fixture.calls.length, 1)
})

test('abandons a confirmed unlock if the live fixed member changed', async () => {
  const fixture = setup({ failureThreshold: 2 })
  fixture.controls.live = () => ({ fixed: 'Backup' })
  await fixture.inspect(0)
  await fixture.inspect(round)
  assert.deepEqual(fixture.calls.at(-1), ['get', locked])
  assert.deepEqual(fixture.events, [])
  assert.equal(fixture.group(), undefined)
})

test('disabling clears failures and invalidates an in-flight decision, even when re-enabled', async () => {
  const fixture = setup({ failureThreshold: 2 })
  await fixture.inspect(0)
  const started = Promise.withResolvers<void>()
  const probe = Promise.withResolvers<boolean>()
  fixture.controls.probe = () => {
    started.resolve()
    return probe.promise
  }
  const pending = fixture.inspect(round)
  await started.promise
  fixture.guard.setEnabled(false)
  assert.deepEqual(fixture.guard.getStatus().trackedGroups, [])
  await fixture.inspect(round * 2)
  fixture.guard.setEnabled(true)
  probe.resolve(false)
  await pending
  assert.equal(fixture.calls.length, 1)
  assert.deepEqual(fixture.events, [])
})

for (const type of ['Smart', 'LoadBalance']) {
  test(
    'an unlocked ' + type + ' stays locked in its parent while a usable leaf remains',
    async () => {
      const fixture = setup({ failureThreshold: 2 })
      fixture.proxies[locked] = { type: 'Fallback', fixed: 'Child', all: ['Child', 'DIRECT'] }
      fixture.proxies.Child = { type, all: [failed, 'Backup'], now: failed }
      await fixture.inspect(0)
      assert.equal(fixture.group()?.status, 'healthy')
      assert.deepEqual(fixture.calls, [])
      fixture.proxies.Backup = node(round, 0)
      await fixture.inspect(round)
      fixture.proxies.Backup = node(round * 2, 0)
      await fixture.inspect(round * 2)
      assert.deepEqual(fixture.calls, [
        ['get', locked],
        ['delete', locked],
      ])
      assert.equal(fixture.events[0]?.resolvedTarget, 'Child')
      assert.equal(fixture.events[0]?.healthyAlternative, 'DIRECT')
    },
  )
}

test('considers newer Smart group history only for a Smart that has its own health checks', async () => {
  const fixture = setup({ failureThreshold: 2 })
  fixture.proxies[locked] = { type: 'Fallback', fixed: 'Child', all: ['Child', 'PASS'] }
  fixture.proxies.Child = { ...node(round, 90), type: 'Smart', all: [failed] }
  fixture.snapshot.healthCheckedSmartGroups.add('Child')
  await fixture.inspect(round)
  assert.equal(fixture.group()?.status, 'unknown')
  fixture.snapshot.healthCheckedSmartGroups.clear()
  await fixture.inspect(round * 2)
  await fixture.inspect(round * 3)
  assert.deepEqual(
    fixture.calls.map((call) => (call as unknown[])[0]),
    ['probe', 'get', 'delete'],
  )
})

test('follows a nested automatic lock along fixed and keeps builtins, missing targets and loops safe', async () => {
  const fixture = setup()
  fixture.proxies[locked] = { type: 'URL-Test', fixed: 'Child', all: ['Child', 'DIRECT'] }
  fixture.proxies.Child = {
    type: 'Fallback',
    fixed: failed,
    now: 'Backup',
    all: [failed, 'Backup'],
  }
  await fixture.inspect(0)
  assert.equal(fixture.group()?.resolvedTarget, failed)
  for (const target of [
    'DIRECT',
    'REJECT',
    'REJECT-DROP',
    'PASS',
    'COMPATIBLE',
    'GLOBAL',
    'Missing',
    'Cycle',
  ]) {
    fixture.proxies[locked].fixed = target
    fixture.proxies[locked].all = [target]
    fixture.proxies.Child.fixed = ''
    fixture.proxies.Cycle = { type: 'Selector', now: locked }
    await fixture.inspect(round)
    assert.equal(fixture.group()?.consecutiveFailures ?? 0, 0)
  }
  assert.deepEqual(fixture.calls, [])
  fixture.proxies[locked].fixed = ''
  await fixture.inspect(round * 2)
  assert.deepEqual(fixture.guard.getStatus().trackedGroups, [])
})

test('cooldown survives a scrape with no locks and an immediate manual relock', async () => {
  const fixture = setup({ failureThreshold: 2, cooldownSeconds: 90 })
  await fixture.inspect(0)
  await fixture.inspect(round)
  await fixture.inspect(round * 2)
  fixture.proxies[locked].fixed = failed
  fixture.setLeaf(round * 3 - 1, 0)
  await fixture.inspect(round * 3)
  fixture.setLeaf(round * 3 + 1, 0)
  await fixture.inspect(round * 3 + 1)
  assert.equal(fixture.group()?.status, 'cooldown')
  assert.equal(fixture.events.length, 1)
  await fixture.inspect(round * 4)
  assert.equal(fixture.events.length, 2)
})

for (const passiveRecovery of [false, true]) {
  const recovery = passiveRecovery
    ? 'from a passive success during cooldown'
    : 'by rechecking at cooldown expiry'
  test('keeps a recovered lock ' + recovery, async () => {
    const fixture = setup({ failureThreshold: 2, cooldownSeconds: 90 })
    await fixture.inspect(0)
    await fixture.inspect(round)
    assert.equal(fixture.events.length, 1)
    fixture.calls.length = 0

    fixture.proxies[locked].fixed = failed
    fixture.setLeaf(2 * round, 0)
    await fixture.inspect(2 * round)
    fixture.setLeaf(3 * round, 0)
    await fixture.inspect(3 * round)
    assert.equal(fixture.group()?.consecutiveFailures, 2)
    await fixture.inspect(3 * round + 5000)
    assert.equal(fixture.group()?.status, 'cooldown')
    assert.deepEqual(fixture.calls, [])

    fixture.controls.probe = () => true
    if (passiveRecovery) {
      fixture.setLeaf(3 * round + 10000, 90)
      await fixture.inspect(3 * round + 10000)
      assert.equal(fixture.group()?.status, 'healthy')
    }
    await fixture.inspect(4 * round)

    assert.deepEqual(fixture.probedNodes(), passiveRecovery ? [] : [failed])
    assert.equal(fixture.calls.length, passiveRecovery ? 0 : 1)
    assert.equal(fixture.group()?.consecutiveFailures, 0)
    assert.equal(fixture.group()?.status, 'healthy')
    assert.equal(fixture.proxies[locked].fixed, failed)
    assert.equal(fixture.events.length, 1)
  })
}

test('retains only the 50 most recent unlocks in memory', async () => {
  const fixture = setup({ failureThreshold: 2 })
  delete fixture.proxies[locked]
  for (let index = 0; index < 51; index++) {
    fixture.proxies['Group ' + index] = { type: 'Smart', fixed: failed, all: [failed, 'PASS'] }
  }
  await fixture.inspect(0)
  fixture.setLeaf(round, 0)
  await fixture.inspect(round)
  const { recentEvents } = fixture.guard.getStatus()
  assert.equal(fixture.events.length, 51)
  assert.equal(recentEvents.length, 50)
  assert.equal(recentEvents[0].groupName, 'Group 50')
  assert.equal(recentEvents.at(-1)?.groupName, 'Group 1')
})
