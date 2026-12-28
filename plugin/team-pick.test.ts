// The Team view's "Pick from Orca", run from the functions in team.html.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { SRC } from './fixture'

type Bot = { name: string; folder: string; role: string; purpose: string }

function load(): (b: Bot, o: Bot) => void {
  const html = fs.readFileSync(path.join(SRC, 'plugin', 'team.html'), 'utf8')
  const cut = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)))
  const code = cut('function renameBot', 'function moveCol') + cut('const filled = new WeakMap', 'function botDrawer')
  return new Function('S', code + 'return pickBot')({ d: { rows: [] }, focus: '' })
}

const monica = { name: 'Monica', folder: 'monicai', role: 'Navigator', purpose: 'Plans.' }
const helper = { name: 'Helper', folder: 'helper', role: '', purpose: 'Helps.' }
const blank = () => ({ name: 'New bot', folder: 'new-bot', role: '', purpose: '' })

test('a second pick replaces what the first pick filled', () => {
  const pick = load()
  const b = blank()
  pick(b, monica)
  assert.deepEqual(b, monica)
  pick(b, helper)
  assert.deepEqual(b, helper)
  pick(b, monica)
  assert.deepEqual(b, monica)
})

test('a pick keeps what the owner typed', () => {
  const pick = load()
  const b = { ...blank(), role: 'Mine' }
  pick(b, monica)
  b.purpose = 'My words.'
  b.folder = 'my-folder'
  pick(b, helper)
  assert.deepEqual(b, { name: 'Helper', folder: 'my-folder', role: 'Mine', purpose: 'My words.' })
})
