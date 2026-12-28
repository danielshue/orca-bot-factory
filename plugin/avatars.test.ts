// Bot pictures through the repository, and which bots exist where. A local bare origin, a fake orca and a fake gh.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { AVATAR_MAX, botAvatar, syncAvatars } from './avatars'
import { botPrompt, botStates, botsAway, setBotModel, startJob, teamView, type Job } from './core'
import { git, makeMachine } from './fixture'
import { activateWith } from './worker'

const png = (n: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n, 0, 255])
const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2])

/** factory/ on origin's main, and Dinesh with an uploaded picture. */
async function pushed() {
  const m = makeMachine()
  await new Promise<Job>((done) => startJob(m.env, 'install', m.repo, (j) => j.done && done(j), 'dev'))
  git(m.repo, 'config', 'user.name', 't')
  git(m.repo, 'config', 'user.email', 't@t')
  git(m.repo, 'add', 'factory')
  git(m.repo, 'commit', '-q', '-m', 'factory')
  git(m.repo, 'push', '-q', 'origin', 'main')
  const bare = path.join(m.root, 'github.com', 'acme', 'app.git')
  const dir = path.join(m.env.home, '.orca', 'bots', 'dinesh')
  const set = (data: Buffer, file = 'avatar.png') => {
    for (const f of fs.readdirSync(dir).filter((f) => f.startsWith('avatar.'))) fs.rmSync(path.join(dir, f))
    fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify({ id: 'dinesh', name: 'Dinesh', agent: 'claude', avatar: 'upload:x' }))
    fs.writeFileSync(path.join(dir, file), data)
  }
  const branches = () => git(bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/bot-factory').split('\n').filter(Boolean)
  const files = (ref: string) => git(bare, 'ls-tree', '--name-only', ref, 'factory/avatars/').split('\n').filter(Boolean)
  const created = () => (fs.existsSync(path.join(m.root, 'gh.log')) ? fs.readFileSync(path.join(m.root, 'gh.log'), 'utf8').split('\n').filter((l) => l.startsWith('pr create')).length : 0)
  return { ...m, bare, dir, set, branches, files, created }
}
const url = (b: Buffer, t = 'png') => `data:image/${t};base64,${b.toString('base64')}`

test('a picture set in Orca goes into one pull request, once; merged, every machine reads it', async () => {
  const m = await pushed()
  try {
    assert.equal(await syncAvatars(m.env, m.repo), null)
    m.set(png(1))
    const first = await syncAvatars(m.env, m.repo)
    assert.equal(first?.ok, true, first?.note)
    const [branch] = m.branches()
    assert.match(branch, /^bot-factory\/avatars-/)
    assert.deepEqual(m.files(branch), ['factory/avatars/dinesh.png'])
    assert.equal(git(m.repo, 'status', '--porcelain'), '')
    // Looked at again: nothing is sent twice.
    assert.equal(await syncAvatars(m.env, m.repo), null)

    // A changed picture joins the open pull request; a changed type replaces the old file.
    m.set(jpg, 'avatar.jpg')
    assert.equal((await syncAvatars(m.env, m.repo))?.ok, true)
    assert.deepEqual(m.branches(), [branch])
    assert.deepEqual(m.files(branch), ['factory/avatars/dinesh.jpg'])
    assert.equal(m.created(), 1)

    // Merged: the repository's picture wins over the one in Orca and the plugin's.
    git(m.bare, 'update-ref', 'refs/heads/main', `refs/heads/${branch}`)
    git(m.repo, 'fetch', '-q', 'origin')
    fs.writeFileSync(path.join(m.root, 'prs.json'), '[]')
    const at = { repo: m.repo, base: 'main', folder: 'dinesh' }
    m.set(png(2))
    assert.equal(await botAvatar(m.env, 'Dinesh', at), url(jpg, 'jpeg'))
    assert.equal(await botAvatar(m.env, 'Dinesh', null), url(png(2)))
    m.set(jpg, 'avatar.jpg')
    assert.equal(await syncAvatars(m.env, m.repo), null)
    assert.equal(m.created(), 1)
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('a rejected picture is not offered again, and a failed pull request is retried', async () => {
  const m = await pushed()
  try {
    m.set(png(1))
    fs.writeFileSync(path.join(m.root, 'no-create'), '')
    assert.equal((await syncAvatars(m.env, m.repo))?.ok, false)
    fs.rmSync(path.join(m.root, 'no-create'))
    const again = await syncAvatars(m.env, m.repo)
    assert.equal(again?.ok, true, again?.note)
    assert.equal(m.branches().length, 1)
    // The owner closes it and deletes the branch: the same picture stays unsent.
    fs.writeFileSync(path.join(m.root, 'prs.json'), '[]')
    git(m.bare, 'update-ref', '-d', `refs/heads/${m.branches()[0]}`)
    assert.equal(await syncAvatars(m.env, m.repo), null)
    m.set(png(2))
    assert.equal((await syncAvatars(m.env, m.repo))?.ok, true)
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('only real pictures of a sendable size, of bots Orca lists on this machine', async () => {
  const m = await pushed()
  try {
    m.set(Buffer.from('not an image'))
    assert.equal(await syncAvatars(m.env, m.repo), null)
    m.set(Buffer.concat([png(1), Buffer.alloc(AVATAR_MAX)]))
    assert.equal(await syncAvatars(m.env, m.repo), null)
    m.set(png(1))
    const secret = path.join(m.root, 'secret')
    fs.writeFileSync(secret, png(9))
    fs.rmSync(path.join(m.dir, 'avatar.png'))
    fs.symlinkSync(secret, path.join(m.dir, 'avatar.png'))
    assert.equal(await syncAvatars(m.env, m.repo), null)
    // A leftover folder of a bot that now lives on a server: not listed here.
    fs.rmSync(path.join(m.dir, 'avatar.png'))
    m.set(png(1))
    fs.writeFileSync(path.join(m.root, 'unlisted.json'), JSON.stringify(['dinesh']))
    fs.writeFileSync(path.join(m.root, 'remote.json'), JSON.stringify([{ id: 'r1', name: 'Dinesh', agent: 'cursor', specialty: 'Builds.', server: { name: 'orca-serve-01', on: 'orca-serve-01' } }]))
    assert.equal(await syncAvatars(m.env, m.repo), null)
    assert.equal(await botAvatar(m.env, 'Dinesh', null), null)
    assert.deepEqual(m.branches(), [])

    const [d] = await botStates(m.env, m.repo, [{ name: 'Dinesh', folder: 'dinesh', role: '', purpose: '' }])
    assert.deepEqual([d.here, d.on, d.home, d.id, d.soul], [false, 'orca-serve-01', null, 'r1', 'none'])
    assert.ok(!(await botPrompt(m.env)).includes('"Dinesh"'))
    await assert.rejects(setBotModel(m.env, 'Dinesh', 'opus', ''), /is on orca-serve-01/)
    const v = await teamView(m.env, m.repo)
    assert.equal(v.orcaBots.find((b) => b.name === 'Dinesh')!.on, 'orca-serve-01')
    // Laurie is still here; with every factory bot away this machine gets no scheduler.
    assert.deepEqual(botsAway(await botStates(m.env)), { on: 'orca-serve-01', block: false })
    fs.writeFileSync(path.join(m.root, 'unlisted.json'), JSON.stringify(['dinesh', 'laurie']))
    assert.deepEqual(botsAway(await botStates(m.env)), { on: 'orca-serve-01', block: true })

    // When Orca cannot be asked, no folder is taken for a bot.
    fs.writeFileSync(m.env.orca, '#!/bin/sh\nexit 1\n')
    assert.equal((await botStates(m.env))[0].here, false)
    await assert.rejects(botPrompt(m.env), /bot list/)
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('the worker sends pictures by itself, and refuses Go live where the bots are not', async () => {
  const m = await pushed()
  const host = mockHost({ results: { 'project.list': { projects: [{ id: 'p', name: 'app', kind: 'git', hostId: null, path: m.repo }], truncated: false } } })
  m.set(png(1))
  const worker = await mountWorker({ default: (orca) => activateWith(orca, m.env, 1) }, { host })
  try {
    for (let i = 0; i < 200 && !m.created(); i++) await new Promise((done) => setTimeout(done, 100))
    assert.equal(m.created(), 1)
    fs.writeFileSync(path.join(m.root, 'unlisted.json'), JSON.stringify(['dinesh', 'laurie']))
    fs.writeFileSync(path.join(m.root, 'remote.json'), JSON.stringify([{ id: 'r2', name: 'Laurie', server: { on: 'orca-serve-01' } }]))
    await assert.rejects(worker.request('job.start', { repo: m.repo, kind: 'golive' }), /bots are on orca-serve-01/)
  } finally {
    await worker.deactivate()
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})
