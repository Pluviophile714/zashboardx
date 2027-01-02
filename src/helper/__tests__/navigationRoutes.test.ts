import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const helperSource = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
test('does not render the internal app route in browser navigation', () => {
  assert.match(helperSource, /if \(r === ROUTE_NAME\.app\) return false/)
})
