// Bot pictures through the repository, and which bots exist where. A local bare origin, a fake orca and a fake gh.
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { AVATAR_MAX, botAvatar, labelPictures, syncAvatars } from './avatars'
import { botPrompt, botStates, botsAway, getFactoryFile, saveFactoryFile, setBotModel, startJob, teamView, type Job } from './core'
import { git, makeMachine } from './fixture'
import { cleanImage } from './image'
import { activateWith } from './worker'

const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const chunk = (type: string, data: number[] | Buffer) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  return Buffer.concat([len, Buffer.from(type), Buffer.from(data), Buffer.alloc(4)])
}
const png = (n: number, ...extra: Buffer[]) => Buffer.concat([sig, chunk('IHDR', [n]), ...extra, chunk('IDAT', [0, 255]), chunk('IEND', [])])
const seg = (m: number, data: Buffer | number[]) => Buffer.concat([Buffer.from([0xff, m, 0, data.length + 2]), Buffer.from(data)])
const jpeg = (...extra: Buffer[]) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...extra, seg(0xdb, [0, 1]), seg(0xda, [1]), Buffer.from([7, 0xff, 0, 0xff, 0xd0, 8, 0xff, 0xd9])])
const jpg = jpeg()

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
    m.set(png(1, chunk('tEXt', Buffer.alloc(AVATAR_MAX))))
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
    assert.deepEqual(botsAway(await botStates(m.env)), { on: 'orca-serve-01', block: false, unreachable: false })
    fs.writeFileSync(path.join(m.root, 'unlisted.json'), JSON.stringify(['dinesh', 'laurie']))
    assert.deepEqual(botsAway(await botStates(m.env)), { on: 'orca-serve-01', block: true, unreachable: false })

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

test('nothing but the picture is published', async () => {
  const m = await pushed()
  try {
    const secret = Buffer.from('GPS 47.6,-122.3')
    m.set(Buffer.concat([png(1, chunk('eXIf', secret), chunk('tEXt', secret), chunk('iTXt', secret), chunk('zzZz', secret)), secret]))
    assert.equal((await syncAvatars(m.env, m.repo))?.ok, true)
    const sent = execFileSync('git', ['cat-file', 'blob', `${m.branches()[0]}:factory/avatars/dinesh.png`], { cwd: m.bare })
    assert.ok(sent.equals(png(1)))
    assert.equal(await syncAvatars(m.env, m.repo), null)
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('cleans jpeg and webp too, keeps the turn, and refuses what does not parse', () => {
  const secret = Buffer.from('SECRET')
  const exif = (turn: number) => seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0]), secret]))
  const dirty = Buffer.concat([jpeg(seg(0xe0, secret), exif(1), seg(0xed, secret), seg(0xfe, secret)), secret])
  assert.ok(cleanImage(dirty)!.data.equals(jpg))
  const kept = cleanImage(jpeg(exif(6)))!.data
  assert.ok(!kept.includes(secret) && kept.includes('Exif'))
  assert.ok(cleanImage(kept)!.data.equals(kept))

  const riff = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32LE(data.length)
    return Buffer.concat([Buffer.from(type), len, data, Buffer.alloc(data.length & 1)])
  }
  const webp = (...c: Buffer[]) => riff('RIFF', Buffer.concat([Buffer.from('WEBP'), ...c]))
  const frame = riff('VP8 ', Buffer.from([1, 2, 3]))
  const x = (flags: number) => riff('VP8X', Buffer.from([flags, 0, 0, 0]))
  const out = cleanImage(Buffer.concat([webp(x(0x3c), riff('ICCP', secret), frame, riff('EXIF', secret), riff('XMP ', secret)), secret]))!
  assert.ok(out.data.equals(webp(x(0x10), frame)))

  for (const bad of [png(1).subarray(0, -4), jpg.subarray(0, -2), webp(riff('EXIF', secret)), Buffer.from('not an image')]) assert.equal(cleanImage(bad), null)
})

test('bots on paired computers count, namesakes here do not stand in, and an unanswered server blocks', async () => {
  const m = await pushed()
  try {
    m.set(png(1))
    fs.writeFileSync(path.join(m.root, 'clients.json'), JSON.stringify([{ name: 'm1', bots: [{ id: 'c1', name: 'Dinesh' }] }]))
    const two = await botStates(m.env)
    const dinesh = two.find((b) => b.name === 'Dinesh')!
    assert.deepEqual([dinesh.here, dinesh.on], [true, 'm1'])
    assert.equal(await syncAvatars(m.env, m.repo), null)
    // Only Laurie is here besides the namesake; take Laurie away and the namesake lifts nothing.
    fs.writeFileSync(path.join(m.root, 'unlisted.json'), JSON.stringify(['laurie']))
    assert.equal(botsAway(await botStates(m.env))?.block, true)

    fs.rmSync(path.join(m.root, 'clients.json'))
    fs.rmSync(path.join(m.root, 'unlisted.json'))
    fs.writeFileSync(path.join(m.root, 'unreachable.json'), JSON.stringify([{ name: 'orca-serve-01' }]))
    assert.deepEqual(botsAway(await botStates(m.env), ['orca-serve-01']), { on: 'orca-serve-01', block: true, unreachable: true })
    await assert.rejects(botPrompt(m.env), /Could not reach orca-serve-01/)
    assert.match((await teamView(m.env, m.repo)).botsProblem, /Could not reach orca-serve-01/)
    assert.equal(await syncAvatars(m.env, m.repo), null)
    const host = mockHost({ results: { 'project.list': { projects: [], truncated: false } } })
    const worker = await mountWorker({ default: (orca) => activateWith(orca, m.env, 1_000_000) }, { host })
    try {
      await assert.rejects(worker.request('job.start', { repo: m.repo, kind: 'golive' }), /Could not reach orca-serve-01/)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('no Go live when the bot list cannot be read', async () => {
  const m = await pushed()
  const host = mockHost({ results: { 'project.list': { projects: [], truncated: false } } })
  const worker = await mountWorker({ default: (orca) => activateWith(orca, m.env, 1_000_000) }, { host })
  try {
    fs.writeFileSync(m.env.orca, '#!/bin/sh\nexit 1\n')
    await assert.rejects(worker.request('job.start', { repo: m.repo, kind: 'golive' }), /bot list could not be read[\s\S]*second one/)
    const o = (await worker.request('overview.get', { repo: m.repo })) as { away: { block: boolean; unlisted?: boolean } }
    assert.deepEqual([o.away.block, o.away.unlisted], [true, true])
  } finally {
    await worker.deactivate()
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('saves are labelled no-issue-ref, and go ahead where that cannot be done', async () => {
  const m = await pushed()
  try {
    const labels = () => (fs.existsSync(path.join(m.root, 'labels')) ? fs.readFileSync(path.join(m.root, 'labels'), 'utf8').trim().split('\n') : [])
    const flag = (name: string, on: boolean) => (on ? fs.writeFileSync(path.join(m.root, name), '') : fs.rmSync(path.join(m.root, name)))
    flag('no-label', true)
    m.set(png(1))
    const first = await syncAvatars(m.env, m.repo)
    assert.deepEqual([first?.ok, m.created(), labels()], [true, 1, []])
    assert.match(first!.note, /^The no-issue-ref label was not added \(this repository has none\)\. Pull request #7/)

    // The open pull request gets it later, with no picture changed: from an earlier version, or a failed try.
    flag('no-label', false)
    assert.equal(await labelPictures(m.env, m.repo), '')
    assert.deepEqual(labels(), ['repos/acme/app/issues/7/labels'])

    flag('no-add', true)
    m.set(png(2))
    const second = await syncAvatars(m.env, m.repo)
    assert.equal(second?.ok, true)
    assert.match(second!.note, /could not be added \(add refused\)[\s\S]*Added to pull request #7/)
    flag('no-add', false)

    // A settings save has no issue either.
    const f = await getFactoryFile(m.env, m.repo, 'config.sh')
    const saved = await saveFactoryFile(m.env, m.repo, 'config.sh', f.text + '# x\n', f.hash)
    assert.equal(saved.ok, true, saved.problems.join('\n'))
    assert.equal(labels().length, 2)

    // A branch someone else pushed to is not labelled.
    const branch = m.branches().find((b) => b.includes('avatars'))!
    git(m.bare, 'update-ref', `refs/heads/${branch}`, 'refs/heads/main')
    fs.writeFileSync(path.join(m.root, 'prs.json'), JSON.stringify([{ number: 7, url: 'u', headRefName: branch, isCrossRepository: false }]))
    assert.equal(await labelPictures(m.env, m.repo), '')
    assert.equal(labels().length, 2)
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})
