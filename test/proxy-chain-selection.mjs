import assert from 'node:assert/strict'
import { sleep, waitFor } from './lib/cdp.mjs'
import { startHarness } from './lib/harness.mjs'

const harness = await startHarness({ groups: 4, nodes: 8, connections: 0 })
const { proxies, nodeNames, proxySelections } = harness.mock
const parent = 'US Fallback'
const child = 'US Smart'
const root = 'Group-000'

Object.assign(proxies[root], { all: [parent], now: parent })
proxies[parent] = {
  ...proxies[root],
  name: parent,
  type: 'Fallback',
  all: [nodeNames[1], child],
  hidden: true,
}
proxies[child] = {
  ...proxies[root],
  name: child,
  type: 'Smart',
  all: [nodeNames[2], nodeNames[3]],
  now: nodeNames[2],
  hidden: true,
}

try {
  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 844, mobile: true },
  ]) {
    proxies[parent].now = viewport.mobile ? child : nodeNames[1]
    delete proxies[parent].fixed
    const before = proxySelections.length
    const page = await harness.openProxiesPage({ viewport })
    const dialog = '[role="dialog"].modal-open'
    const panel = (name) => `${dialog} [data-group-name="${name}"]`
    const browseArrow = `${panel(parent)} button[aria-label="View groups under ${child}"]`
    const ready = async (selector) => {
      assert.notEqual(
        await waitFor(() =>
          page.evaluate(
            `Boolean(document.querySelector(${JSON.stringify(selector)})?.getClientRects().length)`,
          ),
        ),
        null,
        `not visible: ${selector}`,
      )
    }
    const click = async (selector) => {
      await ready(selector)
      await page.clickSelector(selector)
    }
    const open = async () => {
      await click(`[data-group-name="${root}"] button[aria-label="Browse nested groups"]`)
      await ready(panel(parent))
      await sleep(400)
    }
    const close = async () => {
      await click(`${dialog} button[aria-label="close"]`)
      assert.notEqual(
        await waitFor(() => page.evaluate(`!document.querySelector('${dialog}')`)),
        null,
      )
    }
    await open()
    await click(browseArrow)
    await ready(panel(child))
    assert.equal(proxySelections.length, before)
    assert.equal(proxies[parent].fixed, undefined)

    await close()
    await open()
    await click(
      `${panel(parent)} .cursor-pointer:has(> div > button[aria-label="View groups under ${child}"]) > div > div:first-child`,
    )
    assert.notEqual(await waitFor(() => proxies[parent].fixed === child), null)
    await ready(panel(parent))
    assert.equal(await page.evaluate(`Boolean(document.querySelector('${panel(child)}'))`), false)
    assert.deepEqual(proxySelections.slice(before), [{ groupName: parent, name: child }])
    assert.equal(proxies[root].now, parent)
    assert.equal(proxies[child].now, nodeNames[2])
    await click(browseArrow)
    await ready(panel(child))
    assert.equal(proxySelections.length, before + 1)
    await page.close()
    console.log(`${viewport.width}px: arrow browses without writes; body fixes the parent only`)
  }
} finally {
  await harness.close()
}
