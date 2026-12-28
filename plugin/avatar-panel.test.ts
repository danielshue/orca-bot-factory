// Bot pictures from Orca, and which installed copy of the plugin a panel is opened in.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { botAvatar } from './avatars'
import { openPanel } from './core'
import { makeMachine } from './fixture'

test('takes a bot’s uploaded Orca picture, matched by name', async () => {
  const { env, root } = makeMachine()
  try {
    const dir = path.join(env.home, '.orca', 'bots', 'gavin-9d7a')
    fs.mkdirSync(dir)
    const bot = (avatar: string) => fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify({ id: 'g', name: 'Gavin', avatar }))
    bot('upload:2e53')
    assert.equal(await botAvatar(env, 'gavin', null), null)
    const chunk = (type: string) => Buffer.concat([Buffer.alloc(4), Buffer.from(type), Buffer.alloc(4)])
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR'), chunk('IDAT'), chunk('IEND')])
    fs.writeFileSync(path.join(dir, 'avatar.png'), png)
    assert.equal(await botAvatar(env, 'gavin', null), `data:image/png;base64,${png.toString('base64')}`)
    bot('mascot:B1')
    assert.equal(await botAvatar(env, 'Gavin', null), null)
    bot('upload:2e53')
    fs.writeFileSync(path.join(dir, 'avatar.png'), Buffer.alloc(700_001))
    assert.equal(await botAvatar(env, 'Gavin', null), null)
    assert.equal(await botAvatar(env, 'Nobody', null), null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('opens the panel in the running copy, not a disabled one', async () => {
  const { env, root } = makeMachine()
  try {
    const list = (...plugins: [string, string][]) => {
      const out = JSON.stringify({ result: { plugins: plugins.map(([pluginKey, status]) => ({ pluginKey, status, panels: [{ id: 'team' }] })) } })
      fs.writeFileSync(env.orca, `#!/bin/sh\n[ "$2" = list ] && echo '${out}' || echo '{"ok":true}'\n`)
    }
    const installed = { ...env, src: path.join(root, 'plugins', 'me.bot-factory', 'abc123') }
    list(['old.bot-factory', 'disabled'], ['other.bot-factory', 'running'], ['me.bot-factory', 'running'])
    assert.deepEqual(await openPanel(installed, 'team'), { opened: true, detail: 'me.bot-factory' })
    list(['old.bot-factory', 'disabled'], ['me.bot-factory', 'running'])
    assert.deepEqual(await openPanel(env, 'team'), { opened: true, detail: 'me.bot-factory' })
    list(['old.bot-factory', 'disabled'])
    assert.equal((await openPanel(env, 'team')).opened, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
