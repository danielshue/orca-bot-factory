// The Team view's replace of one bot by another of Orca's, run from the functions in team.html.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { SRC } from './fixture'

test('a replacement is the picked bot, with the stations and role of the one it replaces', () => {
  const html = fs.readFileSync(path.join(SRC, 'plugin', 'team.html'), 'utf8')
  const code = html.slice(html.indexOf('const entryOf'), html.indexOf('function addDrawer'))
  const rows = [{ bot: 'Monica' }, { bot: 'Other' }]
  const replace = new Function('S', code + 'return replaceBot')({ d: { rows }, focus: '' })
  const b = { name: 'Monica', folder: 'monicai', role: 'Navigator', purpose: 'Plans.' }
  replace(b, { name: 'Helper', folder: 'helper', role: '', purpose: 'Helps.', id: 'helper' })
  assert.deepEqual(b, { name: 'Helper', folder: 'helper', role: 'Navigator', purpose: 'Helps.' })
  assert.deepEqual(rows.map((r) => r.bot), ['Helper', 'Other'])
  // Nothing in the Team view types a bot: no name, purpose or folder field.
  assert.ok(!/id="b-(name|purpose|folder)"|txt\('b-(name|purpose|folder)'|New bot/.test(html))
})
