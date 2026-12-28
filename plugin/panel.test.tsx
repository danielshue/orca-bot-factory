// The panel over stand-in worker answers: the six steps, the bot prompt, and Go live held back.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

const bots = ['Monica', 'Dinesh'].map((name, i) => ({
  name, folder: name.toLowerCase(), role: i ? 'Builder' : 'Navigator', purpose: 'p', job: i ? 'Builds things.' : 'Shapes ideas.', coordinator: !i, here: Boolean(i), on: '', home: i ? '/h/dinesh' : null, id: i ? 'dinesh' : null, agent: i ? 'claude' : null, soul: (i ? 'other' : 'none') as 'other' | 'none', stations: i ? ['build-opus'] : []
}))

test('walks the steps for an installed, unpushed repo', async () => {
  const host = mockHost({
    storage: {},
    requests: {
      'repos.list': () => ({ repos: [{ name: 'app', path: '/r/app' }] }),
      'checks.get': () => ({ checks: [{ id: 'gh', label: 'GitHub CLI', ok: true, detail: 'gh 2.63' }, { id: 'jq', label: 'jq', ok: false, detail: 'not found', fix: 'brew install jq' }] }),
      'overview.get': ({ repo }) => ({
        repo: repo ? { path: repo, ok: true, name: 'app', slug: 'acme/app', base: 'main', installed: { engine: 'abc', line: 'dev', managed: true }, running: null, missing: ['AGENTS.md'], uncommitted: true, notPushed: true } : null,
        lines: ['dev'],
        bots,
        live: repo ? { automation: null, enabled: false, paused: false, lastTick: null } : null,
        jobs: [],
        away: null,
        update: { version: '0.6.0', ready: false, auto: false }
      }),
      'file.get': () => ({ text: 'FACTORY_TZ="UTC"\n', source: { kind: 'repo', rev: 'r', baseSha: 'r', base: 'main', slug: 'acme/app', pending: null, ignored: [], blocked: '' }, hash: 'h' }),
      'bots.prompt': () => ({ prompt: 'orca bot create --offer --name "Monica"' })
    }
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'Repository' }, '/r/app')
  const s = view.summary().join('\n')
  for (const t of ['1. This machine', '2. Install into the repository', '3. Configure and test', '4. The bot team', '5. GitHub labels and board', '6. Go live'])
    assert.ok(s.includes(t), `${t} missing from:\n${s}`)
  assert.ok(view.find({ text: /only need to talk to Monica, the coordinator/ }))
  assert.equal(view.valueOf({ label: 'config.sh contents' }), 'FACTORY_TZ="UTC"\n')
  await view.press({ text: 'Show the prompt' })
  assert.ok(view.find({ text: /bot create --offer/ }))
  assert.ok(view.find({ text: /commit and push factory\// }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
