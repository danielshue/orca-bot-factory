// The worker over a mock Orca host, on the made-up machine of fixture.ts.
import * as fs from 'node:fs'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { makeMachine } from './fixture'
import type { Job } from './core'
import { activateWith } from './worker'

test('lists repos, installs, refuses a second step at once, and holds Go live until factory/ is pushed', async () => {
  const { env, repo, root } = makeMachine()
  const host = mockHost({ results: { 'project.list': { projects: [{ id: 'p', name: 'app', kind: 'git', hostId: null, path: repo }, { id: 'f', name: 'notes', kind: 'folder', hostId: null, path: '/x' }, { id: 'l', name: 'web', kind: 'git', hostId: 'local', path: '/w' }, { id: 'r', name: 'far', kind: 'git', hostId: 'ssh-box', path: '/f' }], truncated: false } } })
  const worker = await mountWorker({ default: (orca) => activateWith(orca, env) }, { host })
  try {
    assert.deepEqual(await worker.request('repos.list'), { repos: [{ name: 'app', path: repo }, { name: 'web', path: '/w' }] })
    const before = (await worker.request('overview.get', { repo })) as { repo: { installed: unknown }; lines: string[]; live: unknown }
    assert.deepEqual([before.repo.installed, before.lines.includes('dev'), before.live], [null, true, null])

    const tests = worker.request('job.start', { repo, kind: 'tests' })
    await assert.rejects(tests, /install the factory first/)
    const job = (await worker.request('job.start', { repo, kind: 'install', line: 'dev' })) as Job
    await assert.rejects(worker.request('job.start', { repo, kind: 'install' }), /still running/)
    for (let i = 0; i < 100 && !worker.posts.some((p) => (p.payload as Job).id === job.id && (p.payload as Job).done); i++) await new Promise((r) => setTimeout(r, 100))
    const done = worker.posts.map((p) => p.payload as Job).find((j) => j.id === job.id && j.done)!
    assert.equal(done.code, 0)

    await assert.rejects(worker.request('job.start', { repo, kind: 'golive' }), /commit and push/)
    fs.rmSync(`${repo}/factory/.factory-version`)
    await assert.rejects(worker.request('job.start', { repo, kind: 'install' }), /not installed by Bot Factory/)
    await assert.rejects(worker.request('file.get', { repo, name: '../.ssh/id_rsa' as 'config.sh' }), /not an editable file/)
    const f = (await worker.request('file.get', { repo, name: 'config.sh' })) as { text: string }
    assert.ok(f.text.includes('FACTORY_REPO='))
    const after = (await worker.request('overview.get', { repo })) as { live: { automation: string } }
    assert.equal(after.live.automation, 'a1')

    // The Team view: the last repository chosen is the default; a station edit is previewed, then written.
    const tv = (await worker.request('team.get', {})) as { hash: string; bots: { name: string; rows: { key: string }[] }[] }
    assert.ok(tv.bots.find((b) => b.name === 'Gilfoyle')!.rows.some((r) => r.key === 'check'))
    const pre = (await worker.request('team.station', { repo, key: 'check', edit: { cron: '0 9 * * *' }, hash: tv.hash })) as { ok: boolean; diff: unknown[] }
    assert.deepEqual([pre.ok, pre.diff.length], [true, 2])
    await assert.rejects(worker.request('team.station', { repo, key: 'check', edit: { cron: 9 as unknown as string }, hash: tv.hash }), /short text/)
    const saved = (await worker.request('team.station', { repo, key: 'check', edit: { cron: '0 9 * * *' }, hash: tv.hash, apply: true })) as { ok: boolean }
    assert.equal(saved.ok, true)
    assert.deepEqual(await worker.request('bot.models'), {})
    const set = (await worker.request('bot.setModel', { name: 'Dinesh', model: 'opus', effort: '' })) as { model: string }
    assert.equal(set.model, 'opus')
    assert.equal(((await worker.request('bot.models')) as Record<string, { model: string }>).dinesh.model, 'opus')
    assert.equal(await worker.request('team.focus'), null)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
