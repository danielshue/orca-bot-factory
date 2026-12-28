// Saving to the repository: read from origin, commit on a branch, one pull request; the checkout and main stay as they are.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { changeStation, factorySource, getFactoryFile, repoInfo, saveFactoryFile, saveTeam, startJob, stationProblems, teamView, type Env, type Job } from './core'
import { git, makeMachine } from './fixture'
import { proposeFiles, readSource } from './repo'
import { configValues, settingLines } from './team'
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
    // A second assignment below is what the shell uses.
    assert.match((await save(m.env, m.repo, 'config.sh', (t) => t + 'export FACTORY_WIP_PRS=50\n')).note!, /FACTORY_WIP_PRS: 3 -> 50/)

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

test('a base that moves while a save is under way is never reverted', async () => {
  const m = await pushed()
  try {
    assert.equal((await save(m.env, m.repo, 'config.sh', (t) => t + '# one\n')).ok, true)
    const src = await factorySource(m.env, m.repo)
    const seen = (await readSource(m.repo, src, 'factory/config.sh'))!
    m.elsewhere('factory/config.sh', (t) => t.replace('FACTORY_OWNER=', '# theirs\nFACTORY_OWNER='))
    git(m.repo, 'fetch', '-q', 'origin')
    assert.equal((await proposeFiles(m.env.gh!, m.repo, src, { 'factory/config.sh': seen + '# two\n' }, 't', 'b')).ok, true)
    const [branch] = m.branches()
    git(m.bare, 'fetch', '-q', '.', 'main')
    const work = path.join(m.root, 'merged')
    git(m.root, 'clone', '-q', m.bare, work)
    git(work, '-c', 'user.name=o', '-c', 'user.email=o@o', 'merge', '-q', '--no-edit', `origin/${branch}`)
    const merged = fs.readFileSync(path.join(work, 'factory', 'config.sh'), 'utf8')
    assert.ok(merged.includes('# theirs') && merged.includes('# one') && merged.includes('# two'))
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('runs generated and relative hooks in the temporary worktree, or refuses', async () => {
  const m = await pushed()
  try {
    const hooks = path.join(m.repo, '.husky', '_')
    git(m.repo, 'config', 'core.hooksPath', '.husky/_')
    const tryIt = () => save(m.env, m.repo, 'config.sh', (t) => t + '# x\n')
    // Set, but not there: nothing may be skipped.
    assert.match((await tryIt()).problems[0], /not in your checkout/)
    fs.mkdirSync(hooks, { recursive: true })
    fs.writeFileSync(path.join(hooks, '.gitignore'), '*\n')
    for (const name of ['pre-commit', 'commit-msg', 'pre-push']) {
      fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ${name} said no >&2; exit 1\n`, { mode: 0o755 })
      assert.match((await tryIt()).problems[0], new RegExp(`${name} said no`))
      assert.deepEqual(m.branches(), [])
      fs.rmSync(path.join(hooks, name))
    }
    git(m.repo, 'config', 'core.hooksPath', '../elsewhere')
    assert.match((await tryIt()).problems[0], /make it an absolute path/)
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('a settings branch that changes other files is left alone; a failed pull request is not doubled', async () => {
  const m = await pushed()
  try {
    fs.writeFileSync(path.join(m.root, 'no-create'), '')
    const first = await save(m.env, m.repo, 'config.sh', (t) => t + '# one\n')
    assert.match(first.note!, /pull request was not opened[\s\S]*create refused/)
    const [branch] = m.branches()
    fs.rmSync(path.join(m.root, 'no-create'))
    const second = await save(m.env, m.repo, 'config.sh', (t) => t + '# two\n')
    assert.equal(second.pr?.number, 7, second.problems.join('\n'))
    assert.deepEqual(m.branches(), [branch])
    assert.ok(m.onBare(branch, 'config.sh').includes('# one\n# two'))

    // Someone pushes another file to the pull request's branch.
    const other = path.join(m.root, 'pusher')
    git(m.root, 'clone', '-q', '-b', branch, m.bare, other)
    fs.writeFileSync(path.join(other, 'package.json'), '{}\n')
    git(other, 'add', 'package.json')
    git(other, '-c', 'user.name=o', '-c', 'user.email=o@o', 'commit', '-q', '-m', 'other')
    git(other, 'push', '-q', 'origin', 'HEAD')
    const theirs = git(m.bare, 'rev-parse', branch)
    fs.writeFileSync(path.join(m.root, 'prs.json'), fs.readFileSync(path.join(m.root, 'prs.json'), 'utf8'))
    const third = await save(m.env, m.repo, 'config.sh', (t) => t + '# three\n')
    assert.equal(third.ok, true, third.problems.join('\n'))
    assert.match(third.note!, /#7 also changes other files/)
    assert.equal(git(m.bare, 'rev-parse', branch), theirs)
    assert.equal(m.branches().length, 2)
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('removes the worktree a killed save left behind', async () => {
  const m = await pushed()
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-factory-save-2147483646-'))
    git(m.repo, 'worktree', 'add', '-q', '--detach', path.join(dir, 'save'), 'HEAD')
    assert.equal((await save(m.env, m.repo, 'config.sh', (t) => t + '# x\n')).ok, true)
    assert.equal(git(m.repo, 'worktree', 'list').split('\n').length, 1)
    assert.ok(!fs.existsSync(dir))
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true })
  }
})

test('safety limits are read as the shell reads them', () => {
  const v = (t: string) => configValues(t, ['FACTORY_MAX_ROUNDS'])[0]?.value
  assert.equal(v('FACTORY_MAX_ROUNDS=2\nFACTORY_MAX_ROUNDS=9\n'), '9')
  assert.equal(v('FACTORY_MAX_ROUNDS=2\nexport FACTORY_MAX_ROUNDS=9 # FACTORY_MAX_ROUNDS=1\n'), '9')
  assert.equal(v('FACTORY_MAX_ROUNDS=2\n  true; FACTORY_MAX_ROUNDS="7"\n'), '7')
  assert.equal(v('FACTORY_MAX_ROUNDS=8\nFACTORY_MAX_ROUNDS="${FACTORY_MAX_ROUNDS:-2}"\n'), '8')
  assert.equal(v(': "${FACTORY_MAX_ROUNDS:=4}"\n'), '4')
  assert.equal(settingLines('FACTORY_MAX_ROUNDS=2\nunset FACTORY_MAX_ROUNDS\necho "$FACTORY_MAX_ROUNDS"\n', 'FACTORY_MAX_ROUNDS').length, 2)
})
