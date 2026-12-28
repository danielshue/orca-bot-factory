// Saving to the repository: read from origin, commit on a branch, one pull request; the checkout and main stay as they are.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { changeStation, getFactoryFile, repoInfo, saveFactoryFile, saveTeam, startJob, stationProblems, teamView, type Env, type Job } from './core'
import { git, makeMachine } from './fixture'
import { activateWith } from './worker'

/** A machine whose factory/ is on origin's main, as after Go live. */
async function pushed() {
  const m = makeMachine()
  await new Promise<Job>((done) => startJob(m.env, 'install', m.repo, (j) => j.done && done(j), 'dev'))
  git(m.repo, 'config', 'user.name', 't')
  git(m.repo, 'config', 'user.email', 't@t')
  git(m.repo, 'add', 'factory')
  git(m.repo, 'commit', '-q', '-m', 'factory')
  git(m.repo, 'push', '-q', 'origin', 'main')
  const bare = path.join(m.root, 'github.com', 'acme', 'app.git')
  const onBare = (ref: string, f: string) => git(bare, 'show', `${ref}:factory/${f}`)
  const branches = () => git(bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/bot-factory').split('\n').filter(Boolean)
  const gh = () => fs.readFileSync(path.join(m.root, 'gh.log'), 'utf8')
  /** Someone else's commit on main. */
  const elsewhere = (file: string, edit: (t: string) => string) => {
    const other = path.join(m.root, `other-${Math.random().toString(36).slice(2)}`)
    git(m.root, 'clone', '-q', bare, other)
    fs.writeFileSync(path.join(other, file), edit(fs.readFileSync(path.join(other, file), 'utf8')))
    git(other, '-c', 'user.name=o', '-c', 'user.email=o@o', 'commit', '-q', '-am', 'elsewhere')
    git(other, 'push', '-q', 'origin', 'main')
  }
  return { ...m, bare, onBare, branches, gh, elsewhere }
}
const save = async (env: Env, repo: string, name: 'config.sh' | 'stations.tsv', edit: (t: string) => string) => {
  const f = await getFactoryFile(env, repo, name)
  return saveFactoryFile(env, repo, name, edit(f.text!), f.hash)
}

test('a save is a commit on a branch with one pull request; main and the checkout are left alone', async () => {
  const m = await pushed()
  try {
    const main = git(m.bare, 'rev-parse', 'main')
    // The owner's uncommitted work, in the very file that is saved.
    const local = path.join(m.repo, 'factory', 'config.sh')
    fs.appendFileSync(local, '# mine, not committed\n')
    const mine = fs.readFileSync(local, 'utf8')
    const head = git(m.repo, 'rev-parse', 'HEAD')

    const first = await save(m.env, m.repo, 'config.sh', (t) => t + '# saved\n')
    assert.equal(first.ok, true, first.problems.join('\n'))
    assert.equal(first.pr?.number, 7)
    assert.match(first.note!, /applies after you merge it: https:\/\/github.com\/acme\/app\/pull\/7/)
    assert.match(m.gh(), /pr create --repo acme\/app --base main --head bot-factory\/settings-/)
    const [branch] = m.branches()
    assert.ok(m.onBare(branch, 'config.sh').endsWith('# saved'))
    assert.ok(!m.onBare(branch, 'config.sh').includes('not committed'))
    assert.equal(git(m.bare, 'rev-parse', 'main'), main)
    assert.equal(fs.readFileSync(local, 'utf8'), mine)
    assert.equal(git(m.repo, 'rev-parse', 'HEAD'), head)
    assert.equal(git(m.repo, 'worktree', 'list').split('\n').length, 1)
    assert.ok(!fs.existsSync(path.join(m.repo, '.git', 'factory', 'live')))

    // While it is open, what is shown includes it, and the next save joins it.
    const v = await teamView(m.env, m.repo)
    assert.equal(v.source.pending?.number, 7)
    const row = await changeStation(m.env, m.repo, 'check', { cron: '0 9 * * *' }, v.hash, true)
    assert.equal(row.ok, true, row.problems.join('\n'))
    assert.match(row.note!, /Added to pull request #7/)
    assert.deepEqual(m.branches(), [branch])
    assert.ok(m.onBare(branch, 'config.sh').endsWith('# saved'))
    assert.ok(m.onBare(branch, 'stations.tsv').includes('\t0 9 * * *\t'))

    // main moved elsewhere: merged into the branch with the next save.
    m.elsewhere('factory/PLAYBOOK.md', (t) => t + 'more\n')
    assert.equal((await save(m.env, m.repo, 'config.sh', (t) => t + '# again\n')).ok, true)
    assert.equal(git(m.bare, 'merge-base', '--is-ancestor', 'main', branch), '')
    assert.equal(git(m.repo, 'status', '--porcelain', '--', 'factory'), 'M factory/config.sh')
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('refuses a stale read, a conflict with main, and says which safety limits changed', async () => {
  const m = await pushed()
  try {
    const stale = await getFactoryFile(m.env, m.repo, 'config.sh')
    m.elsewhere('factory/config.sh', (t) => t + '# theirs\n')
    const r = await saveFactoryFile(m.env, m.repo, 'config.sh', stale.text + '# mine\n', stale.hash)
    assert.deepEqual([r.ok, r.conflict], [false, true])
    assert.deepEqual(m.branches(), [])

    assert.match((await save(m.env, m.repo, 'config.sh', (t) => t + 'if\n')).problems[0], /does not parse/)
    const limits = await save(m.env, m.repo, 'config.sh', (t) => t.replace(/^FACTORY_MAX_ROUNDS=\S*/m, 'FACTORY_MAX_ROUNDS=99'))
    assert.match(limits.note!, /Safety limits changed.*FACTORY_MAX_ROUNDS.*99/)
    assert.match(m.gh(), /Safety limits changed/)

    // main now changes the same line as the open pull request.
    m.elsewhere('factory/config.sh', (t) => t.replace(/^FACTORY_MAX_ROUNDS=\S*/m, 'FACTORY_MAX_ROUNDS=3'))
    const before = git(m.bare, 'rev-parse', m.branches()[0])
    const c = await save(m.env, m.repo, 'config.sh', (t) => t + '# x\n')
    assert.equal(c.ok, false)
    assert.match(c.problems[0], /#7 conflicts with main/)
    assert.equal(git(m.bare, 'rev-parse', m.branches()[0]), before)
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('says so when the commit cannot be signed, a hook fails or the push is refused; nothing is left behind', async () => {
  const m = await pushed()
  try {
    const hook = (file: string, body: string) => fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    const tryIt = () => save(m.env, m.repo, 'config.sh', (t) => t + '# x\n')
    const failed = async (what: RegExp) => {
      const r = await tryIt()
      assert.equal(r.ok, false)
      assert.match(r.problems[0], what)
      assert.deepEqual(m.branches(), [])
      assert.equal(git(m.repo, 'worktree', 'list').split('\n').length, 1)
    }
    git(m.repo, 'config', 'commit.gpgsign', 'true')
    git(m.repo, 'config', 'gpg.format', 'openpgp')
    git(m.repo, 'config', 'gpg.program', '/usr/bin/false')
    await failed(/could not commit[\s\S]*sign/)
    git(m.repo, 'config', 'commit.gpgsign', 'false')

    const pre = path.join(m.repo, '.git', 'hooks', 'pre-commit')
    hook(pre, 'echo the check said no >&2; exit 1')
    await failed(/the check said no/)
    fs.rmSync(pre)
    hook(path.join(m.bare, 'hooks', 'pre-receive'), 'echo protected >&2; exit 1')
    await failed(/could not push[\s\S]*protected/)
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('the whole board goes into one pull request, and a slow save is asked about', async () => {
  const m = await pushed()
  const host = mockHost({ results: { 'project.list': { projects: [], truncated: false } } })
  const worker = await mountWorker({ default: (orca) => activateWith(orca, m.env, 1_000_000, 1) }, { host })
  try {
    const v = await teamView(m.env, m.repo)
    const rows = v.bots.flatMap((b) => b.rows).concat(v.orphans).sort((a, b) => a.line - b.line)
      .map((s) => ({ orig: s.key, key: s.key, bot: s.bot, name: s.name, chain: s.chainText, effort: s.effort, cron: s.cron, grace: s.grace, precheck: s.precheck, section: s.section, task: s.task }))
    const board = { ...v.board, columns: v.board.columns.map((c, i) => (i ? c : { ...c, name: 'Shape' })) }
    const input = { repo: m.repo, rows, board, hash: v.hash, boardHash: v.boardHash, apply: true }
    let r = (await worker.request('team.save', input)) as { ok: boolean; running?: string; problems: string[]; note?: string }
    assert.ok(r.running)
    for (let i = 0; i < 200; i++) {
      const s = (await worker.request('save.status', { id: r.running })) as { done: boolean; result?: typeof r }
      if (s.done) {
        r = s.result!
        break
      }
      await new Promise((done) => setTimeout(done, 50))
    }
    assert.equal(r.ok, true, r.problems.join('\n'))
    assert.match(m.onBare(m.branches()[0], 'team.json'), /"Shape"/)
    assert.equal((await saveTeam(m.env, m.repo, { rows, board, hash: v.hash, boardHash: v.boardHash }, true)).conflict, true)
  } finally {
    await worker.deactivate()
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('cursor rows are valid, and Python caches are not edits', async () => {
  const m = await pushed()
  try {
    assert.deepEqual(stationProblems('a\tDinesh\tBuild\tcursor:auto,codex:x,sonnet:sonnet\tmedium\t* * * * *\t10\t-\tbuilder\t-\n'), [])
    fs.mkdirSync(path.join(m.repo, 'factory', 'bin', '__pycache__'))
    fs.writeFileSync(path.join(m.repo, 'factory', 'bin', '__pycache__', 'x.cpython-312.pyc'), 'x')
    let info = await repoInfo(m.repo)
    assert.deepEqual([info.uncommitted, info.notPushed], [false, false])
    // A checkout that is only behind origin has nothing to push.
    m.elsewhere('factory/PLAYBOOK.md', (t) => t + 'more\n')
    git(m.repo, 'fetch', '-q', 'origin')
    assert.equal((await repoInfo(m.repo)).notPushed, false)
    fs.appendFileSync(path.join(m.repo, 'factory', 'config.sh'), '# mine\n')
    info = await repoInfo(m.repo)
    assert.equal(info.uncommitted, true)
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})
