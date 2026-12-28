// The panel's steps on the made-up machine of fixture.ts.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  botSoul, botStates, changeStation, FOCUS_FILE, live, openPanel, readFactoryFile, repoInfo, saveTeam, saveFactoryFile, setPaused, startJob,
  soulPurpose, stateDir, stationProblems, takeFocus, teamView, type Env, type Job
} from './core'
import { git, makeMachine, SRC } from './fixture'
import { hashText } from './team'

const until = (env: Env, kind: Parameters<typeof startJob>[1], repo: string, line?: string) =>
  new Promise<Job>((resolve) => startJob(env, kind, repo, (j) => j.done && resolve(j), line))

test('looks at a repository before and after installing the dev line', async () => {
  const { env, repo, root } = makeMachine()
  try {
    assert.equal((await repoInfo(path.join(root, 'nope'))).problem, 'No such folder.')
    assert.equal((await repoInfo(root)).problem, 'Not a git repository.')
    let info = await repoInfo(repo)
    assert.deepEqual([info.ok, info.slug, info.base, info.installed], [true, 'acme/app', 'main', null])

    const job = await until(env, 'install', repo, 'dev')
    assert.equal(job.code, 0, job.out)
    info = await repoInfo(repo)
    assert.equal(info.installed?.line, 'dev')
    assert.deepEqual(info.missing, ['tools/dev/verify.sh', 'AGENTS.md', '.github/ISSUE_TEMPLATE/factory.md'])
    assert.equal(info.uncommitted, true)
    assert.equal(info.notPushed, true)
    assert.ok(fs.existsSync(path.join(repo, 'factory', 'spec', 'bot-run-log-v1.schema.json')))
    assert.equal(info.installed?.managed, true)
    fs.rmSync(path.join(repo, 'factory', '.factory-version'))
    assert.deepEqual((await repoInfo(repo)).installed, { engine: 'its own copy', line: 'dev', managed: false })
    git(repo, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD')
    assert.equal((await repoInfo(repo)).base, 'main')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('checks and saves the station table', async () => {
  const { env, repo, root } = makeMachine()
  try {
    await until(env, 'install', repo, 'dev')
    const table = readFactoryFile(repo, 'stations.tsv')!
    assert.deepEqual(stationProblems(table, repo), [])
    const broken = table + 'oops\tDinesh\tBuild\n'
    assert.ok(stationProblems(broken)[0].includes('3 columns'))
    // factory/ is not on origin yet: the checkout is the only copy, and is what a save writes.
    assert.deepEqual((await saveFactoryFile(env, repo, 'stations.tsv', broken, hashText(table))).ok, false)
    assert.equal(readFactoryFile(repo, 'stations.tsv'), table)
    const edited = table.replace(/^(build-opus\t[^\t]*\t[^\t]*\t[^\t]*\t[^\t]*\t)[^\t]*/m, '$10 9 * * *')
    assert.equal((await saveFactoryFile(env, repo, 'stations.tsv', edited, hashText(table))).ok, true)
    assert.ok(readFactoryFile(repo, 'stations.tsv')!.includes('0 9 * * *'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('finds the team in Orca, reads what each bot is, and never writes a bot file', async () => {
  const { env, repo, root } = makeMachine()
  const dinesh = path.join(env.home, '.orca', 'bots', 'dinesh')
  try {
    await until(env, 'install', repo, 'dev')
    const s = (await botStates(env, repo))
    assert.equal(s.length, 9)
    const by = Object.fromEntries(s.map((b) => [b.name, b]))
    assert.deepEqual([by.Dinesh.about, by.Dinesh.job, by.Dinesh.agent], ['Builds things.', 'Builds things.', 'claude'])
    assert.deepEqual([by.Monica.here, by.Monica.on, by.Monica.home, by.Monica.about], [false, '', null, ''])
    assert.match(by.Monica.job, /\S/)
    assert.ok(by.Dinesh.stations.includes('build-opus'))
    assert.deepEqual(s.filter((b) => b.coordinator).map((b) => b.name), ['Monica'])
    // A renamed coordinator (or a team.json from before the mark) is still the coordinator: its folder says so.
    assert.equal((await botStates(env, repo, [{ name: 'Mona', folder: 'monicai', role: '', purpose: 'Plans.' }]))[0].coordinator, true)

    assert.equal(await botSoul(env, 'dinesh'), 'Builds things.\n')
    assert.equal(await botSoul(env, 'Monica'), '')
    await teamView(env, repo)
    assert.deepEqual(fs.readdirSync(dinesh).sort(), ['SOUL.md', 'bot.json'])
    assert.equal(fs.readFileSync(path.join(dinesh, 'SOUL.md'), 'utf8'), 'Builds things.\n')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a bot joins the team only from Orca, which defines it; the factory records its role', async () => {
  const { env, repo, root } = makeMachine()
  const file = path.join(repo, 'factory', 'team.json')
  try {
    await until(env, 'install', repo, 'dev')
    // A team.json as a repository has it: its own words, fields the Team view does not edit, a bot Orca does not list.
    const written = {
      note: 'kept',
      bots: [{ name: 'Monica', folder: 'monicai', role: 'Navigator', purpose: 'Our words.', since: 2026 }, { name: 'Dinesh', folder: 'dinesh', role: 'Builder', purpose: 'Old words.' }],
      columns: [{ id: 'build', name: 'Build', note: '', color: 'blu' }],
      place: {}
    }
    fs.writeFileSync(file, JSON.stringify(written))
    const table = 'check\tMonica\tCheck\tsonnet:sonnet\tlow\t0 9 * * *\t10\t-\tchecker\t-\n'
    fs.writeFileSync(path.join(repo, 'factory', 'stations.tsv'), table)
    const save = async (bots: typeof written.bots, apply = true) => {
      const v = await teamView(env, repo)
      const rows = v.bots.flatMap((b) => b.rows).concat(v.orphans).map((s) => ({ orig: s.key, key: s.key, bot: s.bot, name: s.name, chain: s.chainText, effort: s.effort, cron: s.cron, grace: s.grace, precheck: s.precheck, section: s.section, task: s.task }))
      return saveTeam(env, repo, { rows, board: { bots, columns: v.board.columns, place: {} }, hash: v.hash, boardHash: v.boardHash }, apply)
    }
    const json = () => JSON.parse(fs.readFileSync(file, 'utf8'))

    // Name, purpose and folder typed over an entry are not taken; an unchanged team leaves the file as it was.
    assert.deepEqual((await save(written.bots.map((b) => ({ ...b, purpose: 'Mine.', folder: 'mine' })))).problems, ['nothing changed'])
    const made = await save([...written.bots, { name: 'Nova', folder: 'nova', role: '', purpose: 'Typed.', since: 0 }])
    assert.match(made.problems.join(), /Orca has no bot named Nova/)

    const picked = await save([written.bots[0], { ...written.bots[1], role: 'Builds' }, { name: 'helper', folder: 'dinesh', role: 'Aide', purpose: 'Typed.', since: 0 }])
    assert.equal(picked.ok, true, picked.problems.join('\n'))
    assert.deepEqual(json(), {
      ...written,
      bots: [written.bots[0], { ...written.bots[1], role: 'Builds' }, { name: 'Helper', folder: 'helper', role: 'Aide', purpose: 'Not a factory bot.' }]
    })

    // While a server does not answer, or Orca does not, nobody new joins; the ones there stay.
    fs.writeFileSync(path.join(root, 'unreachable.json'), JSON.stringify([{ name: 'srv' }]))
    const added = [...json().bots, { name: 'Laurie', folder: 'laurie', role: '', purpose: '' }, { name: 'Gone', folder: 'gone', role: '', purpose: '' }]
    assert.match((await save(added)).problems.join(), /Could not reach srv.*Gone/)
    fs.writeFileSync(env.orca, '#!/bin/sh\nexit 1\n')
    assert.match((await save(added)).problems.join('\n'), /bot list.*Laurie cannot be added/)
    const kept = await save(json().bots.map((b: { name: string }) => ({ ...b, role: b.name })))
    assert.equal(kept.ok, true, kept.problems.join('\n'))
    assert.deepEqual(json().bots.map((b: { purpose: string }) => b.purpose), ['Our words.', 'Old words.', 'Not a factory bot.'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('reads the scheduler and pauses it', async () => {
  const { env, repo, root } = makeMachine()
  try {
    let l = await live(env, repo)
    assert.deepEqual([l.automation, l.enabled, l.paused], ['a1', true, false])
    await setPaused(repo, true)
    assert.equal((await live(env, repo)).paused, true)
    await setPaused(repo, false)
    l = await live(env, repo)
    assert.equal(l.paused, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('builds the Team view and saves one station only after checking it', async () => {
  const { env, repo, root } = makeMachine()
  try {
    await until(env, 'install', repo, 'dev')
    const v = await teamView(env, repo)
    assert.equal(v.bots.length, 9)
    assert.deepEqual(v.problems, [])
    assert.deepEqual(v.orphans, [])
    const dinesh = v.bots.find((b) => b.name === 'Dinesh')!
    assert.ok(dinesh.rows.length >= 2 && dinesh.rows.every((r) => r.stage === 'Build'))
    assert.ok(dinesh.avatar?.startsWith('data:image/svg+xml;base64,'))
    assert.equal(v.bots.find((b) => b.name === 'Gavin')!.avatar, null)
    assert.ok(v.limits.some((l) => l.key === 'FACTORY_MAX_ROUNDS' && l.value === '2'))

    // A preview changes nothing; a bad label or bot is refused; a stale read is refused; a good edit is written.
    const before = readFactoryFile(repo, 'stations.tsv')!
    const p = await changeStation(env, repo, 'check', { chain: 'opus:opus,sonnet:sonnet' }, v.hash, false)
    assert.deepEqual([p.ok, p.diff.length], [true, 2])
    assert.equal(readFactoryFile(repo, 'stations.tsv'), before)
    const bad = await changeStation(env, repo, 'check', { chain: 'gpt:gpt-6' }, v.hash, true)
    assert.equal(bad.ok, false)
    assert.match(bad.problems[0], /model chain/)
    assert.equal((await changeStation(env, repo, 'check', {}, v.hash, true)).problems[0], 'nothing changed')
    assert.equal((await changeStation(env, repo, 'check', { cron: '0 9 * * *' }, 'stale:1', true)).conflict, true)
    const ok = await changeStation(env, repo, 'check', { cron: '0 9 * * *', effort: 'medium' }, v.hash, true)
    assert.equal(ok.ok, true)
    const after = readFactoryFile(repo, 'stations.tsv')!
    assert.ok(after.includes('\tGilfoyle\tCheck (large)\tfable:claude-fable-5-2,codex:gpt-6.3-astra,opus:opus\tmedium\t0 9 * * *\t'))
    assert.equal(after.split('\n').length, before.split('\n').length)
    assert.equal((await teamView(env, repo)).hash, ok.hash)

    // The Configure step's save now also checks bot names and model labels.
    const renamed = after.replace('\tGilfoyle\tCheck (large)', '\tGilfoyl\tCheck (large)')
    assert.match((await saveFactoryFile(env, repo, 'stations.tsv', renamed, ok.hash)).problems.join('\n'), /bot Gilfoyl is not in the team/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('edits the whole board: bots, columns and stations, saved together', async () => {
  const { env, repo, root } = makeMachine()
  try {
    await until(env, 'install', repo, 'dev')
    const v = await teamView(env, repo)
    assert.equal(v.boardSaved, false)
    assert.deepEqual(v.columns.map((c) => c.name), ['Plan', 'Build', 'Check', 'Ship', 'Ops'])
    assert.equal(v.source.kind, 'checkout')
    assert.equal(v.boardHash, '')
    const all = v.bots.flatMap((b) => b.rows).concat(v.orphans).sort((a, b) => a.line - b.line)
    const rows = all.map((s) => ({ orig: s.key, key: s.key, bot: s.bot, name: s.name, chain: s.chainText, effort: s.effort, cron: s.cron, grace: s.grace, precheck: s.precheck, section: s.section, task: s.task }))
    const board = { bots: v.board.bots.map((b) => ({ ...b })), columns: v.board.columns.map((c) => ({ ...c })), place: {} as Record<string, string> }
    const before = readFactoryFile(repo, 'stations.tsv')!

    // Nothing changed: refused.
    assert.deepEqual((await saveTeam(env, repo, { rows, board, hash: v.hash, boardHash: v.boardHash }, true)).problems, ['nothing changed'])

    // Rename a column, add one, add a bot with a station in it, give Gilfoyle's place to another bot, drop the digest.
    for (const name of ['Erin', 'Gil']) {
      const dir = path.join(env.home, '.orca', 'bots', name.toLowerCase())
      fs.mkdirSync(dir)
      fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify({ id: name.toLowerCase(), name, agent: 'claude' }))
      fs.writeFileSync(path.join(dir, 'SOUL.md'), `${name} helps.\n`)
    }
    board.columns[3].name = 'Release'
    board.columns.push({ id: 'growth', name: 'Growth', note: 'marketing', color: 'pnk' })
    board.bots.push({ name: 'Erin', folder: 'erin', role: 'Growth', purpose: 'Writes launch posts.' })
    board.bots.find((b) => b.name === 'Gilfoyle')!.name = 'Gil'
    const next = rows.filter((r) => r.key !== 'digest').map((r) => (r.bot === 'Gilfoyle' ? { ...r, bot: 'Gil' } : r))
    next.push({ key: 'launch-post', bot: 'Erin', name: 'Launch post', chain: 'sonnet:sonnet', effort: 'low', cron: '0 10 * * 1', grace: '720', precheck: '-', section: 'jared', task: 'a launch post' } as typeof rows[number])
    board.place['launch-post'] = 'growth'
    board.place['check'] = 'check' // its default: not written

    // A bad row is refused with nothing written.
    const bad = await saveTeam(env, repo, { rows: [...next, { key: 'Bad Key', bot: 'Nobody', name: 'x', chain: 'gpt:x', effort: 'high', cron: '* *', grace: '10', precheck: '-', section: 'x', task: '-' }], board, hash: v.hash, boardHash: v.boardHash }, true)
    assert.equal(bad.ok, false)
    const probs = bad.problems.join('\n')
    assert.match(probs, /station key "Bad Key"/)
    assert.match(probs, /bot Nobody is not in the team/)
    assert.match(probs, /model chain "gpt:x"/)
    assert.match(probs, /5 cron fields/)
    assert.equal(readFactoryFile(repo, 'stations.tsv'), before)

    const pre = await saveTeam(env, repo, { rows: next, board, hash: v.hash, boardHash: v.boardHash }, false)
    assert.equal(pre.ok, true, pre.problems.join('\n'))
    assert.ok(pre.diff.some((d) => d.kind === '-' && d.text.startsWith('digest\t')))
    assert.ok(pre.diff.some((d) => d.kind === '+' && d.text.startsWith('launch-post\tErin\t')))
    assert.ok(pre.boardDiff.length > 0)
    assert.equal(readFactoryFile(repo, 'stations.tsv'), before)

    const saved = await saveTeam(env, repo, { rows: next, board, hash: v.hash, boardHash: v.boardHash }, true)
    assert.equal(saved.ok, true, saved.problems.join('\n'))
    const after = readFactoryFile(repo, 'stations.tsv')!
    assert.ok(!after.includes('\ndigest\t'))
    assert.ok(after.includes('\ncheck\tGil\tCheck (large)\t'))
    assert.ok(after.startsWith(before.split('\n')[0] + '\n'), 'comments stay')
    const tj = JSON.parse(fs.readFileSync(path.join(repo, 'factory', 'team.json'), 'utf8'))
    assert.deepEqual(tj.place, { 'launch-post': 'growth' })
    assert.deepEqual(Object.keys(tj.bots[0]), ['name', 'folder', 'role', 'purpose'])
    assert.equal(tj.columns[3].name, 'Release')
    assert.ok(tj.bots.some((b: { name: string }) => b.name === 'Erin'))

    const v2 = await teamView(env, repo)
    assert.equal(v2.boardSaved, true)
    assert.equal(v2.bots.find((b) => b.name === 'Erin')!.rows[0].column, 'growth')
    assert.equal(v2.bots.find((b) => b.name === 'Gil')!.rows.length >= 2, true)
    assert.deepEqual(v2.orphans, [])
    // A stale read is refused.
    assert.equal((await saveTeam(env, repo, { rows: next, board, hash: v.hash, boardHash: v.boardHash }, true)).conflict, true)

  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('takes a "show this bot" ask once, and opens the Team panel through the orca CLI', async () => {
  const { env, repo, root } = makeMachine()
  try {
    assert.equal(await takeFocus([repo]), null)
    const st = path.join(repo, '.git', 'factory')
    fs.mkdirSync(st, { recursive: true })
    fs.writeFileSync(path.join(st, FOCUS_FILE), JSON.stringify({ bot: 'Dinesh', at: Date.now() }))
    assert.deepEqual(await takeFocus([path.join(root, 'nope'), repo]), { repo, bot: 'Dinesh' })
    assert.equal(await takeFocus([repo]), null)
    fs.writeFileSync(path.join(st, FOCUS_FILE), JSON.stringify({ bot: 'Dinesh', at: Date.now() - 3_600_000 }))
    assert.equal(await takeFocus([repo]), null)
    assert.equal(fs.existsSync(path.join(st, FOCUS_FILE)), false)

    assert.deepEqual(await openPanel(env, 'team'), { opened: true, detail: 'ngoclinh93qt.bot-factory' })
    assert.equal(fs.readFileSync(path.join(root, 'opened.log'), 'utf8').trim(), 'plugin open ngoclinh93qt.bot-factory --panel team --json')
    assert.equal((await openPanel(env, 'nope')).opened, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('offers every Orca bot to the Team view, with what it is for', async () => {
  const { env, repo, root } = makeMachine()
  try {
    await until(env, 'install', repo, 'dev')
    const v = await teamView(env, repo)
    assert.deepEqual(v.orcaBots.map((b) => [b.name, b.id]), [['Dinesh', 'dinesh'], ['Helper', 'helper'], ['Laurie', 'laurie']])
    const by = Object.fromEntries(v.orcaBots.map((b) => [b.name, b]))
    // Every bot is described by Orca; one of the plugin's team keeps that team's folder and role.
    assert.deepEqual([by.Helper.folder, by.Helper.role, by.Helper.purpose], ['helper', '', 'Not a factory bot.'])
    const own = v.bots.find((b) => b.name === 'Laurie')!
    assert.deepEqual([by.Laurie.folder, by.Laurie.role, by.Laurie.purpose], [own.folder, own.role, own.about])
    assert.equal(soulPurpose('---\na: b\n---\n# Title\n\nFirst line,\nsecond line.\n\n## Purpose\nLater.\n'), 'First line, second line.')
    assert.equal(soulPurpose('# Title\nNo blank line.\n'), 'No blank line.')
    assert.equal(soulPurpose(''), '')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
