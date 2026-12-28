// Where the Orca CLI is found, and the fix text, per platform.
import { assert, test } from 'orca/testing'
import { checkFixes, findOrca } from './core'

test('finds the Orca CLI on each platform, never the Linux screen reader', () => {
  const app = '/Applications/Orca.app/Contents/Resources/bin/orca'
  const opt = '/opt/Orca/resources/bin/orca-ide'
  const local = '/home/a/.local/bin/orca-ide'
  const has = (...files: string[]) => (f: string) => files.includes(f)
  const linux = (files: string[], env: NodeJS.ProcessEnv = {}) => findOrca(env, 'linux', has(...files, '/usr/bin/orca'), '/home/a')
  assert.equal(findOrca({ ORCA: '/x/orca' }, 'linux', has(opt), '/home/a'), '/x/orca')
  assert.equal(findOrca({}, 'darwin', has(app), '/Users/a'), app)
  assert.equal(findOrca({}, 'darwin', has(), '/Users/a'), 'orca')
  assert.equal(linux([opt, local]), opt)
  assert.equal(linux([local]), local)
  assert.equal(linux(['/s/orca'], { ORCA_CLI_COMMAND: '/s/orca' }), '/s/orca')
  assert.equal(linux([], { ORCA_CLI_COMMAND: 'orca' }), 'orca-ide')
  assert.match(checkFixes('linux').orca, /orca-ide/)
  assert.ok(Object.values(checkFixes('linux')).every((f) => !/brew|xcode|Orca\.app/.test(f)))
  assert.equal(checkFixes('darwin').jq, 'brew install jq')
})
