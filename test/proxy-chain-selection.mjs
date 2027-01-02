import assert from 'node:assert/strict'
import { sleep, waitFor } from './lib/cdp.mjs'
import { startHarness } from './lib/harness.mjs'

const harness = await startHarness({ groups: 4, nodes: 8, connections: 0 })
const { proxies, nodeNames, proxySelections, proxyUnlocks } = harness.mock
const root = 'Group-000'
const fallback = 'US Fallback'
const fallbackChild = 'US Smart'
const smart = 'Google-US聚合Smart'
const first = '谷歌-美1'
const second = '谷歌-美2'
const firstLeaf = '🇺🇸 USA 美国 05 [主]'
const secondLeaf = nodeNames[4]
const inactiveGroups = [
  { name: 'Google Backup Fallback', type: 'Fallback', leaf: nodeNames[1] },
  { name: 'Google Backup URLTest', type: 'url-test', leaf: nodeNames[2] },
]

Object.assign(proxies[root], { all: [fallback], now: fallback })
proxies[fallback] = {
  ...proxies[root],
  name: fallback,
  type: 'Fallback',
  all: [nodeNames[1], fallbackChild],
  hidden: true,
}
proxies[fallbackChild] = {
  ...proxies[root],
  name: fallbackChild,
  type: 'Smart',
  all: [nodeNames[2], nodeNames[3]],
  now: nodeNames[2],
  hidden: true,
}
proxies.GLOBAL.all.splice(1, 0, 'Google')
proxies.Google = {
  ...proxies[root],
  name: 'Google',
  all: [smart, ...inactiveGroups.map(({ name }) => name)],
  now: smart,
}
for (const { name, type, leaf } of inactiveGroups) {
  proxies[name] = { ...proxies.Google, name, type, all: [leaf], now: leaf, fixed: '', hidden: true }
}
proxies[smart] = { ...proxies[fallbackChild], name: smart, all: [first, second] }
proxies[first] = {
  ...proxies.Google,
  name: first,
  all: [firstLeaf, nodeNames[5]],
  now: firstLeaf,
  hidden: true,
}
proxies[second] = {
  ...proxies.Google,
  name: second,
  all: [secondLeaf, nodeNames[6]],
  now: secondLeaf,
  hidden: true,
}
const firstLeafHistory = Array.from({ length: 30 }, (_, index) => ({
  time: new Date(Date.now() - (30 - index) * 60_000).toISOString(),
  delay: 73,
}))
proxies[firstLeaf] = {
  name: firstLeaf,
  type: 'Trojan',
  alive: true,
  history: firstLeafHistory,
}

try {
  await harness.setMockControl({ stableLatency: true })
  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 844, mobile: true },
  ]) {
    proxies[fallback].now = viewport.mobile ? fallbackChild : nodeNames[1]
    delete proxies[fallback].fixed
    proxies[smart].now = 'Smart - Select'
    proxies[smart].fixed = ''
    proxies[firstLeaf].history = firstLeafHistory
    for (const { name, leaf } of inactiveGroups)
      Object.assign(proxies[name], { now: leaf, fixed: '' })
    const before = proxySelections.length
    const beforeUnlock = proxyUnlocks.length
    const speedtestMode = viewport.mobile ? 'core' : 'dashboard'
    const page = await harness.openProxiesPage({
      viewport,
      settings: {
        'config/show-selected-for-now-node': 'true',
        'config/speedtest-mode': speedtestMode,
      },
    })
    const dialog = '[role="dialog"].modal-open'
    const panel = (name) => `${dialog} [data-group-name="${name}"]`
    const arrowLabel = (member) => `button[aria-label="View groups under ${member}"]`
    const arrow = (group, member) => `${panel(group)} ${arrowLabel(member)}`
    const card = (group, member) =>
      `${panel(group)} .cursor-pointer:has(> div > ${arrowLabel(member)})`
    const body = (group, member) => `${card(group, member)} > div > div:first-child`
    const status = `${dialog} [role="status"]`
    const header = (group) => `${panel(group)} > div:first-child`
    const lock = (group) => `${header(group)} svg:has(path[d^="M16.5 10.5V6.75"])`
    const breadcrumb = (group) =>
      `${dialog} .proxy-chain-node-wrap:has(${arrowLabel(group)}) > button.proxy-chain-node`
    const breadcrumbs = () =>
      page.evaluate(
        `[...document.querySelectorAll('${dialog} .proxy-chain-node-wrap > button.proxy-chain-node')].map((el) => el.innerText.trim())`,
      )
    const query = (selector) => `document.querySelector(${JSON.stringify(selector)})`
    const expectPage = async (expression, message) => {
      assert.notEqual(await waitFor(() => page.evaluate(expression)), null, message)
    }
    const ready = (selector) =>
      expectPage(`Boolean(${query(selector)}?.getClientRects().length)`, `not visible: ${selector}`)
    const absent = (selector) => expectPage(`!${query(selector)}`, `still present: ${selector}`)
    const click = async (selector) => {
      await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
      await ready(selector)
      await page.evaluate(
        `${query(selector)}.scrollIntoView({ block: 'nearest', inline: 'nearest' })`,
      )
      await expectPage(
        `(() => {
          const el = ${query(selector)}
          if (!el) return false
          const rect = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(
            Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2),
          ))
        })()`,
        `click target is covered: ${selector}`,
      )
      await page.clickSelector(selector)
    }
    const open = async (group, selected) => {
      await click(`[data-group-name="${group}"] button[aria-label="Browse nested groups"]`)
      await ready(panel(selected))
      await sleep(400)
    }
    const close = async () => {
      await click(`${dialog} button[aria-label="close"]`)
      await absent(dialog)
      await sleep(400)
    }
    const runLatencyTest = async (selector) => {
      await click(selector)
      await ready(`${selector} .loading`)
      await absent(`${selector} .loading`)
    }

    await open(root, fallback)
    await click(arrow(fallback, fallbackChild))
    await ready(panel(fallbackChild))
    assert.equal(proxySelections.length, before)
    assert.equal(proxies[fallback].fixed, undefined)

    await close()
    await open(root, fallback)
    await click(body(fallback, fallbackChild))
    await ready(lock(fallback))
    await absent(panel(fallbackChild))
    assert.deepEqual(proxySelections.slice(before), [{ groupName: fallback, name: fallbackChild }])
    assert.equal(proxies[root].now, fallback)
    assert.equal(proxies[fallbackChild].now, nodeNames[2])
    await click(arrow(fallback, fallbackChild))
    await ready(panel(fallbackChild))
    assert.equal(proxySelections.length, before + 1)
    assert.equal(proxyUnlocks.length, beforeUnlock)
    await close()
    console.log(
      `${viewport.width}px Fallback: arrow browses without writes; body fixes the parent only`,
    )

    const smartBefore = proxySelections.length
    const assertSelections = (members) => {
      assert.deepEqual(
        proxySelections.slice(smartBefore),
        members.map((name) => ({ groupName: smart, name })),
      )
      assert.equal(proxies.Google.now, smart)
      assert.equal(proxies[first].now, firstLeaf)
      assert.equal(proxies[second].now, secondLeaf)
    }

    await open('Google', smart)
    await click(arrow(smart, first))
    await ready(panel(first))
    await ready(`${status} button`)
    assert.match(await page.evaluate(`${query(status)}.innerText`), /View only/)
    assertSelections([])
    assert.equal(proxyUnlocks.length, beforeUnlock)

    await click(breadcrumb(smart))
    await click(body(smart, first))
    await ready(lock(smart))
    await ready(`${card(smart, first)}.bg-primary`)
    await absent(status)
    await absent(panel(first))
    const headerText = await page.evaluate(`${query(header(smart))}.innerText`)
    assert.ok(headerText.includes(first) && headerText.includes(firstLeaf), headerText)
    assertSelections([first])

    await click(breadcrumb('Google'))
    await expectPage(
      `(() => {
        const card = ${query(card('Google', smart))}
        const tag = card?.querySelector('.latency-tag')
        return tag?.innerText.trim() === '73' && tag.title.includes(${JSON.stringify(firstLeaf)}) &&
          card.querySelectorAll('.latency-strip-pill.bg-low-latency').length === 30
      })()`,
      'expected the fixed leaf latency and 30 populated strip segments',
    )
    await click(arrow('Google', smart))
    await click(arrow(smart, second))
    await ready(panel(second))
    assertSelections([first])
    assert.equal(proxyUnlocks.length, beforeUnlock)
    await expectPage(
      `${query(`${status} button`)}?.innerText.trim() === 'Switch to this branch'`,
      'expected the branch switch button',
    )
    await click(`${status} button`)
    await absent(status)
    assertSelections([first, second])

    await click(breadcrumb(smart))
    await ready(lock(smart))
    await ready(`${card(smart, second)}.bg-primary`)
    await click(body(smart, first))
    await ready(`${card(smart, first)}.bg-primary`)
    await close()
    await open('Google', smart)
    assert.deepEqual(await breadcrumbs(), ['Google', smart, first])

    const expectSmartPanel = async (member, preview = member) => {
      await ready(lock(smart))
      await ready(`${card(smart, member)}.bg-primary`)
      await absent(status)
      await absent(panel(first))
      await absent(panel(second))
      assert.deepEqual(
        await breadcrumbs(),
        preview ? ['Google', smart, preview] : ['Google', smart],
      )
      assert.equal(proxies[smart].fixed, member)
    }

    await click(body(smart, second))
    await expectSmartPanel(second)
    await click(body(smart, first))
    await expectSmartPanel(first)

    await harness.setMockControl({ latencyDelayMs: 350 })
    await runLatencyTest(`${header(smart)} .latency-tag`)
    await absent(lock(smart))
    await absent(`${card(smart, first)}.bg-primary`)
    await absent(status)
    assert.deepEqual(await breadcrumbs(), ['Google', smart])
    assert.equal(proxies[smart].now, 'Smart - Select')
    assert.equal(proxies[smart].fixed, '')
    assert.deepEqual(proxyUnlocks.slice(beforeUnlock), [{ groupName: smart, method: 'DELETE' }])
    await click(body(smart, second))
    await expectSmartPanel(second, '')
    assertSelections([first, second, first, second, first, second])

    await close()
    await open('Google', smart)
    assert.deepEqual(await breadcrumbs(), ['Google', smart, second])
    await click(breadcrumb(smart))
    await runLatencyTest(`${card(smart, second)} .latency-tag`)
    await expectSmartPanel(second, '')

    await click(arrow(smart, second))
    await ready(panel(second))
    await absent(status)
    const externalUnlock = await fetch(`${harness.mock.url}/proxies/${encodeURIComponent(smart)}`, {
      method: 'DELETE',
    })
    assert.equal(externalUnlock.status, 204)
    await runLatencyTest(`${panel(second)} .cursor-pointer .latency-tag`)
    await ready(`${status} button`)
    assert.match(
      await page.evaluate(`${query(status)}.innerText`),
      /View only.*Switch to this branch/s,
    )
    assert.deepEqual(await breadcrumbs(), ['Google', smart, second])
    assertSelections([first, second, first, second, first, second])
    await close()
    await harness.setMockControl({ latencyDelayMs: 0 })
    console.log(
      `${viewport.width}px Smart (${speedtestMode}): zero-write browse, fixed-leaf strip, reopened swaps, unlock/relock, breadcrumb refresh and external unlock passed`,
    )

    await open('Google', smart)
    for (const { name, leaf } of inactiveGroups) {
      await click(breadcrumb('Google'))
      await click(arrow('Google', name))
      await ready(panel(name))
      await ready(status)
      const leafButton = `${panel(name)} button[aria-label="Select ${leaf} in ${name}"]`
      const beforeLeaf = proxySelections.length
      assert.equal(proxies[name].now, leaf)
      assert.equal(proxies[name].fixed, '')
      await click(leafButton)
      await ready(lock(name))
      await absent(leafButton)
      await ready(status)
      assert.deepEqual(proxySelections.slice(beforeLeaf), [{ groupName: name, name: leaf }])
      assert.equal(proxies.Google.now, smart)
    }
    await page.close()
    console.log(
      `${viewport.width}px inactive Fallback and URLTest: already-routed leaf can be pinned with the check button`,
    )
  }
} finally {
  await harness.close()
}
