// What the Bot Factory panel does, as plain functions over a repository folder: look at it, install the
// factory into it, edit its config, bring the bot team up and start or pause the scheduler.
// Commands run the factory's own scripts (install.sh, factory/bin/*.sh) and the orca CLI; nothing here
// talks to the network itself. Tests point `Env` at a made-up home and a fake orca.
import { execFile, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { exec, listSource, PATH, proposeFiles, readSource, source, type Pr, type Source } from './repo'
import {
  boardProblems, COLORS, columnOf, configValues, DEFAULT_COLUMNS, EFFORTS, editStation, hashText, jobOf, lineDiff, MODEL_LABELS, parseStations, rowProblems, SAFETY_KEYS, settingLines,
  slug, STAGES, textDiff, writeTable, type Board, type Column, type DiffLine, type RowEdit, type Stage, type Station, type StationEdit
} from './team'

export type Env = {
  /** Where `~/.orca/bots` lives. */
  home: string
  /** The orca CLI. */
  orca: string
  /** The GitHub CLI (`gh` when unset). */
  gh?: string
  /** This plugin's folder: install.sh, engine/, lines/, bots/. */
  src: string
}

/** The Orca CLI: $ORCA, else where the app installs it. On Linux it is `orca-ide`: a bare `orca` there is the GNOME
 *  screen reader (/usr/bin/orca), so it is never used; $ORCA_CLI_COMMAND (set in Orca's sessions) covers other places. */
export function findOrca(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exists: (f: string) => boolean = fs.existsSync, home = os.homedir()): string {
  if (env.ORCA) return env.ORCA
  const linux = platform === 'linux'
  const places = linux
    ? ['/opt/Orca/resources/bin/orca-ide', path.join(home, '.local', 'bin', 'orca-ide')]
    : ['/Applications/Orca.app/Contents/Resources/bin/orca']
  const session = linux && env.ORCA_CLI_COMMAND && path.isAbsolute(env.ORCA_CLI_COMMAND) ? [env.ORCA_CLI_COMMAND] : []
  return [...places, ...session].find(exists) ?? (linux ? 'orca-ide' : 'orca')
}

export function defaultEnv(): Env {
  return {
    home: process.env.BOT_FACTORY_HOME || os.homedir(),
    orca: findOrca(),
    src: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  }
}

const read = (f: string) => {
  try {
    return fs.readFileSync(f, 'utf8')
  } catch {
    return null
  }
}

/** Runs a short command; never throws. */
export function run(cmd: string, args: string[], cwd?: string, timeoutMs = 15_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, env: { ...process.env, PATH }, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 127) : 0
      resolve({ code, out: (String(stdout) + String(stderr)).trim() })
    })
  })
}

// ---------- the repository ----------

export type RepoInfo = {
  path: string
  ok: boolean
  problem?: string
  name: string
  slug: string | null
  base: string | null
  /** `managed` is false for a factory/ that install.sh did not write (the panel then never overwrites it). */
  installed: { engine: string; line: string; managed: boolean } | null
  /** The factory version on origin/<base>, which is what runs: '' before 0.6.0, null when a managed factory/ is not there. */
  running: string | null
  /** Files the dev line needs in the repo, missing ones listed. */
  missing: string[]
  /** factory/ has changes not committed, or is not on origin/<base> yet. */
  uncommitted: boolean
  notPushed: boolean
}

export async function repoInfo(repo: string): Promise<RepoInfo> {
  const info: RepoInfo = { path: repo, ok: false, name: path.basename(repo), slug: null, base: null, installed: null, running: null, missing: [], uncommitted: false, notPushed: false }
  if (!repo || !path.isAbsolute(repo) || !fs.existsSync(repo)) return { ...info, problem: 'No such folder.' }
  const top = await run('git', ['-C', repo, 'rev-parse', '--show-toplevel'])
  if (top.code) return { ...info, problem: 'Not a git repository.' }
  if (fs.realpathSync(top.out) !== fs.realpathSync(repo)) return { ...info, problem: `Pick the repository's top folder: ${top.out}` }
  const url = (await run('git', ['-C', repo, 'remote', 'get-url', 'origin'])).out
  const m = /github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/.exec(url)
  info.slug = m ? m[1] : null
  const head = await run('git', ['-C', repo, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  info.base = head.code ? null : head.out.replace(/^origin\//, '')
  if (!info.base)
    for (const b of ['main', 'master'])
      if (!(await run('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`])).code) {
        info.base = b
        break
      }
  const ver = read(path.join(repo, 'factory', '.factory-version'))
  if (ver) {
    const v = Object.fromEntries(ver.trim().split('\n').map((l) => l.split(' ') as [string, string]))
    info.installed = { engine: v.engine ?? '?', line: v.line ?? '?', managed: true }
  } else if (fs.existsSync(path.join(repo, 'factory', 'bin', 'lib.sh'))) {
    info.installed = { engine: 'its own copy', line: fs.existsSync(path.join(repo, 'factory', 'bin', 'claim.sh')) ? 'dev' : '?', managed: false }
  }
  if (info.installed?.line === 'dev')
    info.missing = ['tools/dev/verify.sh', 'AGENTS.md', '.github/ISSUE_TEMPLATE/factory.md'].filter((f) => !fs.existsSync(path.join(repo, f)))
  if (info.installed) {
    info.uncommitted = Boolean((await run('git', ['-C', repo, 'status', '--porcelain', '--', 'factory', ':(exclude,glob)factory/**/__pycache__/**', ':(exclude,glob)factory/**/*.pyc'])).out)
    if (info.base) {
      const onBase = await run('git', ['-C', repo, 'cat-file', '-e', `origin/${info.base}:factory/config.sh`])
      const diff = await run('git', ['-C', repo, 'diff', '--quiet', `origin/${info.base}...HEAD`, '--', 'factory'])
      info.notPushed = onBase.code !== 0 || diff.code !== 0
      if (info.installed.managed) info.running = await runningVersion(repo, info.base)
    }
  }
  info.ok = Boolean(info.slug)
  if (!info.slug) info.problem = 'The repository needs a GitHub remote named origin.'
  return info
}

async function runningVersion(repo: string, base: string): Promise<string | null> {
  const v = await run('git', ['-C', repo, 'show', `origin/${base}:factory/.factory-version`])
  return v.code ? null : (/^version (\S+)$/m.exec(v.out)?.[1] ?? '')
}

/** This plugin's own version. */
export function pluginVersion(env: Env): string {
  return JSON.parse(read(path.join(env.src, 'orca-plugin.json')) ?? '{}').version ?? ''
}

/** Whether `have` (a version, '' for one from before versions were recorded) is older than `want`. */
export function olderThan(have: string, want: string): boolean {
  const n = (v: string) => v.split('.').map((x) => Number.parseInt(x, 10) || 0)
  const [a, b] = [n(have), n(want)]
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0)
  return false
}

/** The repository runs a factory this plugin installed, in an older version than the plugin's. */
export const updateReady = (info: RepoInfo, version: string) => info.ok && info.running !== null && olderThan(info.running, version)

// ---------- what this machine has ----------

export type Check = { id: string; label: string; ok: boolean; detail: string; fix?: string; optional?: boolean }

/** How to get what a check misses, in this platform's terms. */
export function checkFixes(platform: NodeJS.Platform = process.platform): Record<'gh' | 'jq' | 'git' | 'python3' | 'orca', string> {
  return platform === 'linux'
    ? { gh: 'sudo apt install gh (or your package manager)', jq: 'sudo apt install jq', git: 'sudo apt install git', python3: 'sudo apt install python3', orca: 'Keep Orca running; the CLI is /opt/Orca/resources/bin/orca-ide (or set ORCA to it)' }
    : { gh: 'brew install gh', jq: 'brew install jq', git: 'xcode-select --install', python3: 'xcode-select --install', orca: 'Keep Orca open; the CLI is in Orca.app/Contents/Resources/bin' }
}

export async function checks(env: Env): Promise<Check[]> {
  const fix = checkFixes()
  const has = async (cmd: string, args: string[]) => run(cmd, args)
  const [gh, auth, jq, git, py, orca, claude, codex] = await Promise.all([
    has('gh', ['--version']),
    has('gh', ['auth', 'status']),
    has('jq', ['--version']),
    has('git', ['--version']),
    has('python3', ['--version']),
    has(env.orca, ['status', '--json']),
    has('claude', ['--version']),
    has('codex', ['--version'])
  ])
  const first = (s: string) => s.split('\n')[0].slice(0, 120)
  return [
    { id: 'gh', label: 'GitHub CLI', ok: !gh.code, detail: gh.code ? 'not found' : first(gh.out), fix: fix.gh },
    { id: 'gh-auth', label: 'GitHub sign-in', ok: !auth.code, detail: auth.code ? 'not signed in' : 'signed in', fix: 'gh auth login, then gh auth refresh -s project' },
    { id: 'jq', label: 'jq', ok: !jq.code, detail: jq.code ? 'not found' : first(jq.out), fix: fix.jq },
    { id: 'git', label: 'git', ok: !git.code, detail: git.code ? 'not found' : first(git.out), fix: fix.git },
    { id: 'python3', label: 'Python 3', ok: !py.code, detail: py.code ? 'not found' : first(py.out), fix: fix.python3 },
    { id: 'orca', label: 'Orca CLI', ok: !orca.code, detail: orca.code ? 'cannot reach Orca' : env.orca, fix: fix.orca },
    { id: 'claude', label: 'Claude Code', ok: !claude.code, detail: claude.code ? 'not found' : first(claude.out), fix: 'Install Claude Code and sign in', optional: true },
    { id: 'codex', label: 'Codex', ok: !codex.code, detail: codex.code ? 'not found (remove codex: models from stations.tsv)' : first(codex.out), optional: true }
  ]
}

export function lines(env: Env): string[] {
  try {
    return fs.readdirSync(path.join(env.src, 'lines')).filter((d) => fs.existsSync(path.join(env.src, 'lines', d, 'stations.tsv'))).sort()
  } catch {
    return []
  }
}

// ---------- config files ----------

export const EDITABLE = ['config.sh', 'stations.tsv'] as const
export type Editable = (typeof EDITABLE)[number]

export function readFactoryFile(repo: string, name: Editable): string | null {
  return read(path.join(repo, 'factory', name))
}

/** Problems with a station table: each row has 10 tab-separated columns, a known precheck, a model chain of known
 *  labels and an effort, and (when `bots` is given) a bot of the team. `bin` is the repository, or what factory/bin holds. */
export function stationProblems(text: string, bin?: string | ReadonlySet<string>, bots?: readonly string[]): string[] {
  const out: string[] = []
  const keys = new Set<string>()
  const has = (f: string) => (typeof bin === 'string' ? fs.existsSync(path.join(bin, 'factory', 'bin', f)) : bin!.has(f))
  text.split('\n').forEach((l, i) => {
    if (!l.trim() || l.startsWith('#')) return
    const c = l.split('\t')
    if (c.length !== 10) return void out.push(`line ${i + 1}: ${c.length} columns, needs 10 separated by tabs`)
    if (keys.has(c[0])) out.push(`line ${i + 1}: key ${c[0]} is used twice`)
    keys.add(c[0])
    if (c[5].trim().split(/\s+/).length !== 5) out.push(`line ${i + 1}: schedule "${c[5]}" needs 5 cron fields`)
    if (bin && c[7] !== '-' && !has(c[7].split(' ')[0])) out.push(`line ${i + 1}: precheck ${c[7]} is not in factory/bin`)
    for (const p of rowProblems(c, bots)) out.push(`line ${i + 1}: ${p}`)
  })
  return out
}

// ---------- the files on GitHub ----------

/** What the factory files of a repository are now (origin fetched first). */
export async function factorySource(env: Env, repo: string): Promise<Source> {
  const info = await repoInfo(repo)
  if (!info.ok) throw Object.assign(new Error(info.problem ?? 'not a usable repository'), { code: 'invalid_params' })
  return source(env.gh ?? 'gh', repo, info.base ?? 'main', info.slug!)
}

const fileText = (repo: string, src: Source, name: string) => readSource(repo, src, `factory/${name}`)

export async function getFactoryFile(env: Env, repo: string, name: Editable): Promise<{ text: string | null; hash: string; source: Source }> {
  const src = await factorySource(env, repo)
  const text = await fileText(repo, src, name)
  return { text, hash: text === null ? '' : hashText(text), source: src }
}

/** `running`: the save is still going (a repository's hooks can take long); ask `save.status` with it. */
export type Outcome = { ok: boolean; problems: string[]; note?: string; pr?: Pr | null; running?: string }

/** One save at a time for a repository: two at once would each open a pull request. */
const saving = new Map<string, Promise<unknown>>()
export function oneAtATime<T>(repo: string, work: () => Promise<T>): Promise<T> {
  const next = (saving.get(repo) ?? Promise.resolve()).then(work, work)
  saving.set(repo, next.catch(() => undefined))
  return next
}

/** The safety limits one config.sh sets differently from another. */
function limitChanges(was: string, now: string): string[] {
  const out: string[] = []
  for (const k of [...SAFETY_KEYS, 'FACTORY_PROTECT_BRANCH', 'FACTORY_PROTECT_ADMINS']) {
    if (JSON.stringify(settingLines(was, k)) === JSON.stringify(settingLines(now, k))) continue
    const [a, b] = [was, now].map((t) => (configValues(t, [k])[0]?.value ?? '(unset)').replace(/\s+/g, ' '))
    out.push(a === b ? `- ${k}: the lines that set it changed (it reads as ${a})` : `- ${k}: ${a} -> ${b}`)
  }
  return out
}

/** Puts changed factory files where the source says they live. */
async function store(env: Env, repo: string, src: Source, files: Partial<Record<Editable | typeof BOARD_FILE, string>>): Promise<Outcome> {
  const entries = Object.entries(files) as [string, string][]
  if (src.blocked) return { ok: false, problems: [src.blocked] }
  if (src.kind === 'checkout') {
    for (const [name, text] of entries) {
      const f = path.join(repo, 'factory', name)
      fs.writeFileSync(f + '.tmp', text)
      fs.renameSync(f + '.tmp', f)
    }
    return { ok: true, problems: [], pr: null, note: `Saved in your checkout: factory/ is not on origin/${src.base} yet. Commit and push it.` }
  }
  const names = entries.map(([n]) => `factory/${n}`)
  const r = await proposeFiles(env.gh ?? 'gh', repo, src, Object.fromEntries(entries.map(([n, t]) => [`factory/${n}`, t])), `Bot Factory: change ${names.join(', ')}`, limitChanges)
  if (!r.ok) return { ok: false, problems: [r.problem] }
  return { ok: true, problems: [], pr: r.pr, note: r.note }
}

/** The Configure step's save. `hash` is the fingerprint of the text the panel read. */
export function saveFactoryFile(env: Env, repo: string, name: Editable, text: string, hash: string): Promise<Outcome & { hash?: string; conflict?: boolean }> {
  return oneAtATime(repo, async () => {
    if (!EDITABLE.includes(name)) return { ok: false, problems: ['not an editable file'] }
    const src = await factorySource(env, repo)
    if (src.blocked) return { ok: false, problems: [src.blocked] }
    const before = await fileText(repo, src, name)
    if (before === null) return { ok: false, problems: ['install the factory first'] }
    if (hashText(before) !== hash) return { ok: false, conflict: true, problems: [`factory/${name} changed since the panel read it; reload and edit again`] }
    const next = text.endsWith('\n') ? text : text + '\n'
    if (next === before) return { ok: false, problems: ['nothing changed'] }
    const problems =
      name === 'stations.tsv'
        ? stationProblems(next, new Set(await listSource(repo, src, 'factory/bin')), boardFrom(env, await fileText(repo, src, BOARD_FILE)).board.bots.map((b) => b.name))
        : (await exec('bash', ['-n', '-c', next], repo)).code
          ? ['config.sh does not parse as a shell script']
          : []
    if (problems.length) return { ok: false, problems }
    const r = await store(env, repo, src, { [name]: next })
    return { ...r, hash: r.ok ? hashText(next) : undefined }
  })
}

// ---------- the bot team ----------

export type TeamBot = { name: string; folder: string; role: string; purpose: string; coordinator?: boolean }
export type BotState = TeamBot & {
  /** Orca lists it on this machine. */
  here: boolean
  /** The server or computer a bot of this name is on, when one is not on this one; '' else. It can be `here` too. */
  on: string
  /** Its folder in ~/.orca/bots, when it lives here. */
  home: string | null
  /** Its id in Orca. */
  id: string | null
  /** The agent it runs on in Orca (`claude`, `codex`, `omp`…), when Orca has it. */
  agent: string | null
  soul: 'factory' | 'other' | 'none'
  /** Station keys in this repo's table that run on it. */
  stations: string[]
  /** The bot the owner talks to. Follows the soul (the folder), so it holds for a renamed bot and an older team.json. */
  coordinator: boolean
  /** What it does, in a sentence. */
  job: string
}

export function team(env: Env): TeamBot[] {
  const t = JSON.parse(read(path.join(env.src, 'bots', 'team.json')) ?? '{"bots":[]}')
  return Array.isArray(t.bots) ? t.bots : []
}

/** A bot Orca lists. `on` names the server or computer it lives on, '' for this machine; `home` is its folder here. */
export type OrcaBot = { id: string; name: string; agent: string | null; on: string; purpose: string; home: string | null }
/** `unreachable` names the servers that did not answer: their bots are missing from the list, not gone. */
export type BotList = OrcaBot[] & { unreachable: string[] }

/** `orca bot list`: the truth for which bots exist and where. A folder in ~/.orca/bots that Orca does not list is a
 *  leftover. null when Orca cannot be asked. */
export async function orcaBots(env: Env): Promise<BotList | null> {
  const r = await run(env.orca, ['bot', 'list', '--json'], undefined, 30_000)
  type Listed = { id?: unknown; name?: unknown; agent?: unknown; specialty?: unknown; server?: { on?: string; name?: string }; client?: { on?: string; name?: string } }
  let list: Listed[]
  let unreachable: string[]
  try {
    const j = JSON.parse(r.out)
    if (r.code || !Array.isArray(j.result.bots)) return null
    // Paired computers' bots come in a list of their own, one per computer.
    const clients: { name?: string; bots?: Listed[] }[] = j.result.clients ?? []
    list = [...j.result.bots, ...clients.flatMap((c) => (c.bots ?? []).map((b) => ({ ...b, client: { name: c.name } })))]
    unreachable = (j.result.unreachable ?? []).map((s: { name?: string }) => String(s.name || 'a paired server'))
  } catch {
    return null
  }
  const dir = path.join(env.home, '.orca', 'bots')
  const homes = new Map<string, string>()
  let folders: string[] = []
  try {
    folders = fs.readdirSync(dir)
  } catch {
    /* no bot lives here */
  }
  for (const d of folders) {
    try {
      const id = JSON.parse(fs.readFileSync(path.join(dir, d, 'bot.json'), 'utf8')).id
      if (typeof id === 'string') homes.set(id, path.join(dir, d))
    } catch {
      /* not a bot */
    }
  }
  const out = list.flatMap((b) => {
    if (typeof b.id !== 'string' || typeof b.name !== 'string') return []
    const far = b.server ?? b.client
    const on = far ? String(far.on || far.name || 'another computer') : ''
    return [{ id: b.id, name: b.name, agent: typeof b.agent === 'string' ? b.agent : null, on, purpose: typeof b.specialty === 'string' ? b.specialty : '', home: on ? null : (homes.get(b.id) ?? null) }]
  })
  return Object.assign(out, { unreachable })
}

/** The listed bot of a name; the one on this machine comes first. */
export const botNamed = (listed: readonly OrcaBot[], name: string): OrcaBot | undefined => {
  const all = listed.filter((b) => b.name.toLowerCase() === name.toLowerCase())
  return all.find((b) => !b.on) ?? all[0]
}

export const NO_LIST = "Orca's bot list could not be read (orca bot list), so which bots exist is not known"

/** The model and effort a bot's chats use, as Orca confirmed them. */
export type ChatModel = { model: string | null; effort: string | null; at: number }

/** Sets the model and/or effort an existing bot uses for its chats (`orca bot set`); an empty one keeps its value.
 *  Stations are not touched: each run names its own model. Orca cannot change the bot's agent this way. */
export async function setBotModel(env: Env, name: string, model: string, effort: string): Promise<ChatModel & { id: string }> {
  const invalid = (m: string) => Object.assign(new Error(m), { code: 'invalid_params' })
  const m = model.trim()
  if (!m && !effort) throw invalid('choose a model or an effort')
  if (m && !/^[A-Za-z0-9][^\s]{0,199}$/.test(m)) throw invalid('a model id has no spaces and starts with a letter or digit')
  if (effort && !(EFFORTS as readonly string[]).includes(effort)) throw invalid(`effort "${effort}" is not one of ${EFFORTS.join(', ')}`)
  const listed = await orcaBots(env)
  if (!listed) throw invalid(NO_LIST)
  const bot = botNamed(listed, name)
  if (!bot) throw invalid(`Orca has no bot named ${name}`)
  if (bot.on) throw invalid(`${name} is on ${bot.on}: change its chat model there`)
  const id = bot.id
  const r = await run(env.orca, ['bot', 'set', '--bot', id, ...(m ? ['--model', m] : []), ...(effort ? ['--effort', effort] : []), '--json'], undefined, 30_000)
  let j: { ok?: boolean; error?: { message?: string }; result?: { bot?: { launch?: { model?: string; options?: { effort?: string } } } } } | null = null
  try {
    j = JSON.parse(r.out)
  } catch {
    /* an older CLI, or Orca not reachable */
  }
  if (r.code || !j?.ok) throw Object.assign(new Error(j?.error?.message ?? (r.out.split('\n')[0].slice(0, 200) || 'orca bot set did not work')), { code: 'failed' })
  const launch = j.result?.bot?.launch
  return { id, model: launch?.model ?? (m || null), effort: launch?.options?.effort ?? (effort || null), at: Date.now() }
}

export async function botStates(env: Env, repo?: string, bots: TeamBot[] = team(env), stations?: string, listed?: OrcaBot[] | null): Promise<BotState[]> {
  const have = (listed === undefined ? await orcaBots(env) : listed) ?? []
  const lead = team(env).find((b) => b.coordinator)?.folder
  const table = stations ?? (repo ? readFactoryFile(repo, 'stations.tsv') ?? '' : '')
  const byBot = new Map<string, string[]>()
  for (const l of table.split('\n')) {
    if (!l.trim() || l.startsWith('#')) continue
    const c = l.split('\t')
    if (c.length > 1) byBot.set(c[1].toLowerCase(), [...(byBot.get(c[1].toLowerCase()) ?? []), c[0]])
  }
  return bots.map((b) => {
    const o = botNamed(have, b.name)
    const home = o?.home ?? null
    const mine = read(path.join(env.src, 'bots', b.folder, 'SOUL.md'))
    const theirs = home ? read(path.join(home, 'SOUL.md')) : null
    return {
      ...b, here: Boolean(o && !o.on), on: have.find((x) => x.on && x.name.toLowerCase() === b.name.toLowerCase())?.on ?? '', home, id: o?.id ?? null, agent: o?.agent ?? null, soul: theirs === null ? 'none' : theirs === mine ? 'factory' : 'other',
      stations: byBot.get(b.name.toLowerCase()) ?? [], coordinator: b.folder === lead, job: jobOf(b)
    }
  })
}

/** The first paragraph of a SOUL.md, headings and front matter left out: what Orca says a bot is for. */
export function soulPurpose(soul: string): string {
  const out: string[] = []
  for (const l of soul.replace(/^---\r?\n[\s\S]*?\n---\r?\n/, '').split('\n')) {
    const t = l.trim()
    if (t && !t.startsWith('#')) out.push(t)
    else if (out.length) break
  }
  return out.join(' ').slice(0, 600)
}

/** Every bot Orca lists, for the Team view to pick from. A bot of the plugin's own team keeps that team's folder, role
 *  and purpose; any other takes its purpose from its SOUL.md, or from the list when it lives elsewhere. A name team.save
 *  would refuse is left out. */
export async function pickableBots(env: Env, listed?: OrcaBot[] | null): Promise<BotState[]> {
  const have = (listed === undefined ? await orcaBots(env) : listed) ?? []
  const factory = team(env)
  const found: TeamBot[] = []
  for (const { name } of have) {
    if (!name.trim() || name.length > 60 || /[\t\n\r]/.test(name) || found.some((f) => f.name.toLowerCase() === name.toLowerCase())) continue
    const o = botNamed(have, name)!
    const own = factory.find((b) => b.name.toLowerCase() === name.toLowerCase())
    const purpose = () => (o.home ? soulPurpose(read(path.join(o.home, 'SOUL.md')) ?? '') : o.purpose.slice(0, 600))
    found.push(own ? { name: o.name, folder: own.folder, role: own.role, purpose: own.purpose } : { name: o.name, folder: slug(o.name), role: '', purpose: purpose() })
  }
  return botStates(env, undefined, found.sort((a, b) => a.name.localeCompare(b.name)), undefined, have)
}

/** Why this machine may not be where the factory goes live: its bots are elsewhere, or a server that may hold the
 *  missing ones did not answer. `block` when no scheduler may be made here; a namesake of a bot elsewhere does not count
 *  as that bot living here. */
export function botsAway(bots: readonly BotState[], unreachable: readonly string[] = []): { on: string; block: boolean; unreachable: boolean } | null {
  if (unreachable.length && bots.some((b) => !b.here && !b.on)) return { on: unreachable.join(', '), block: true, unreachable: true }
  const away = bots.filter((b) => b.on)
  return away.length ? { on: [...new Set(away.map((b) => b.on))].join(', '), block: !bots.some((b) => b.here && !b.on), unreachable: false } : null
}

export const NO_LIST_GO_LIVE = `${NO_LIST}: a scheduler here could be a second one. Go live once Orca answers`

export const unsure = (servers: string) => `Could not reach ${servers}: a bot that seems missing may live there`

const q = (s: string) => `"${s.replace(/(["\\$`])/g, '\\$1')}"`

/** What to paste into any Orca bot's chat so it offers the missing bots as cards. */
export async function botPrompt(env: Env, names?: string[]): Promise<string> {
  const listed = await orcaBots(env)
  // Offering to create them all would double the ones there are.
  if (!listed) throw Object.assign(new Error(NO_LIST), { code: 'failed' })
  const want = (await botStates(env, undefined, undefined, undefined, listed)).filter((b) => !b.here && !b.on && (!names || names.includes(b.name)))
  if (!want.length) return ''
  if (listed.unreachable.length) throw Object.assign(new Error(unsure(listed.unreachable.join(', '))), { code: 'failed' })
  const cmds = want.map((b) => `${env.orca} bot create --offer --name ${q(b.name)} --purpose ${q(b.purpose)}`)
  return [
    `Please offer me these ${want.length} bots for my Orca Bot Factory team, one card each, by running these commands exactly as written. Do not change the names. Then stop; I will press Create bot on each card.`,
    '',
    ...cmds
  ].join('\n')
}

/** Copies the factory soul over each existing bot's SOUL.md (the old one kept once as SOUL.orig.md). */
export async function applySouls(env: Env): Promise<{ applied: string[]; skipped: string[] }> {
  const applied: string[] = []
  const skipped: string[] = []
  for (const b of await botStates(env)) {
    if (!b.home) {
      skipped.push(b.name)
      continue
    }
    if (b.soul === 'factory') continue
    const target = path.join(b.home, 'SOUL.md')
    const keep = path.join(b.home, 'SOUL.orig.md')
    if (fs.existsSync(target) && !fs.existsSync(keep)) fs.copyFileSync(target, keep)
    fs.copyFileSync(path.join(env.src, 'bots', b.folder, 'SOUL.md'), target)
    applied.push(b.name)
  }
  return { applied, skipped }
}

// ---------- live ----------

export type Live = { automation: string | null; enabled: boolean; paused: boolean; lastTick: string | null }

export async function stateDir(repo: string): Promise<string | null> {
  const r = await run('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
  return r.code ? null : path.join(r.out, 'factory')
}

export async function live(env: Env, repo: string): Promise<Live> {
  const st = await stateDir(repo)
  const name = `${path.basename(repo)} · Nhịp`
  const out: Live = { automation: null, enabled: false, paused: false, lastTick: null }
  const r = await run(env.orca, ['automations', 'list', '--json'])
  try {
    const list = JSON.parse(r.out).result?.automations ?? JSON.parse(r.out).result ?? []
    const a = (Array.isArray(list) ? list : []).find((x: { name?: string }) => x.name === name)
    if (a) ((out.automation = a.id), (out.enabled = a.enabled !== false))
  } catch {
    /* Orca not reachable */
  }
  if (st) {
    out.paused = fs.existsSync(path.join(st, 'nhip', 'paused'))
    const t = read(path.join(st, 'nhip', 'last'))?.trim() || ''
    // tick.sh writes epoch seconds; show a readable UTC time.
    out.lastTick = /^\d{9,}$/.test(t) ? new Date(Number(t) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : t || null
  }
  return out
}

export async function setPaused(repo: string, paused: boolean): Promise<void> {
  const st = await stateDir(repo)
  if (!st) throw Object.assign(new Error('not a git repository'), { code: 'invalid_params' })
  const f = path.join(st, 'nhip', 'paused')
  fs.mkdirSync(path.dirname(f), { recursive: true })
  if (paused) fs.writeFileSync(f, new Date().toISOString() + ' paused from the Bot Factory panel\n')
  else fs.rmSync(f, { force: true })
}

// ---------- long commands, streamed ----------

export type JobKind = 'install' | 'update' | 'tests' | 'github' | 'golive'
export type Job = { id: string; kind: JobKind; repo: string; started: number; done: boolean; code: number | null; out: string }

const MAX_OUT = 200_000

/** The command a job runs: [program, args, cwd]. */
export function jobCommand(env: Env, kind: JobKind, repo: string, line = 'dev'): [string, string[], string] {
  switch (kind) {
    case 'install':
      return ['bash', [path.join(env.src, 'install.sh'), '--line', line, repo], repo]
    case 'update':
      return ['bash', [path.join(env.src, 'update.sh'), repo], repo]
    case 'tests':
      return ['bash', ['-c', 'fail=0; for t in factory/tests/*-test.sh; do if bash "$t" >/tmp/bf-test.$$ 2>&1; then echo "ok   $(basename "$t")"; else echo "FAIL $(basename "$t")"; tail -8 /tmp/bf-test.$$ | sed "s/^/     /"; fail=1; fi; done; rm -f /tmp/bf-test.$$; exit $fail'], repo]
    case 'github':
      return ['bash', [path.join(repo, 'factory', 'bin', 'setup-github.sh')], repo]
    case 'golive':
      return ['bash', [path.join(repo, 'factory', 'bin', 'setup-bots.sh')], repo]
  }
}

export function startJob(env: Env, kind: JobKind, repo: string, onChange: (j: Job) => void, line?: string): Job {
  const [cmd, args, cwd] = jobCommand(env, kind, repo, line)
  const job: Job = { id: `${kind}-${Date.now().toString(36)}`, kind, repo, started: Date.now(), done: false, code: null, out: `$ ${[cmd, ...args].map((a) => (/\s/.test(a) ? q(a) : a)).join(' ')}\n` }
  const p = spawn(cmd, args, { cwd, env: { ...process.env, PATH, ORCA: env.orca } })
  let timer: NodeJS.Timeout | null = null
  const tell = () => {
    if (timer) return
    timer = setTimeout(() => ((timer = null), onChange({ ...job })), 250)
  }
  const add = (b: Buffer) => {
    job.out = (job.out + b.toString()).slice(-MAX_OUT)
    tell()
  }
  p.stdout.on('data', add)
  p.stderr.on('data', add)
  p.on('error', (e) => add(Buffer.from(`\n${e.message}\n`)))
  p.on('close', (code) => {
    if (timer) clearTimeout(timer)
    timer = null
    job.done = true
    job.code = code ?? 1
    onChange({ ...job })
  })
  return job
}

// ---------- the Team view ----------

export type TeamMember = BotState & {
  /** bots/<folder>/avatar.svg as a data URL, when there is one. */
  avatar: string | null
  /** Its stations in this repo's table, in table order. */
  rows: (Station & { column: string })[]
}
export type TeamView = {
  repo: RepoInfo
  stages: readonly Stage[]
  /** The board's columns, left to right (factory/team.json, else the five stages). */
  columns: Column[]
  /** factory/team.json as read (or the defaults), and whether the file exists. */
  board: Board
  boardSaved: boolean
  bots: TeamMember[]
  /** The bots Orca lists, here or elsewhere, in the team or not. */
  orcaBots: BotState[]
  /** Why the bots could not be looked up, '' when they were. */
  botsProblem: string
  /** Rows whose bot is not in the team (shown apart, so nothing goes missing). */
  orphans: (Station & { column: string })[]
  /** config.sh safety limits: shown, never edited here. */
  limits: { key: string; value: string }[]
  /** Fingerprint of stations.tsv as read; a save with an older one is refused. */
  hash: string
  /** Fingerprint of factory/team.json as read ('' when there is none). */
  boardHash: string
  /** Problems the table has now, as the Configure step would report them. */
  problems: string[]
  labels: readonly string[]
  efforts: readonly string[]
  colors: readonly string[]
  /** PLAYBOOK sections the table uses, and the precheck scripts in factory/bin, to pick from. */
  sections: string[]
  prechecks: string[]
  source: Source
  /** An older save's local copy of the table, which the scheduler still runs in place of the base branch's. */
  localOverride: string
}

function avatarOf(env: Env, folder: string): string | null {
  const svg = read(path.join(env.src, 'bots', folder, 'avatar.svg'))
  return svg && svg.length < 16_384 ? `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` : null
}

export const BOARD_FILE = 'team.json'

/** factory/team.json, or the defaults: the plugin's team, the five stages, every station in its section's stage. */
export function boardFrom(env: Env, text: string | null): { board: Board; saved: boolean; text: string | null } {
  const dflt: Board = { bots: team(env), columns: DEFAULT_COLUMNS.map((c) => ({ ...c })), place: {} }
  if (text === null) return { board: dflt, saved: false, text }
  try {
    const j = JSON.parse(text)
    const board: Board = {
      bots: Array.isArray(j.bots) ? j.bots.map((b: Partial<TeamBot>) => ({ name: String(b.name ?? ''), folder: String(b.folder ?? slug(String(b.name ?? ''))), role: String(b.role ?? ''), purpose: String(b.purpose ?? '') })) : dflt.bots,
      columns: Array.isArray(j.columns) && j.columns.length ? j.columns.map((c: Partial<Column>) => ({ id: String(c.id ?? ''), name: String(c.name ?? ''), note: String(c.note ?? ''), color: String(c.color ?? 'blu') })) : dflt.columns,
      place: j.place && typeof j.place === 'object' ? Object.fromEntries(Object.entries(j.place).map(([k, v]) => [k, String(v)])) : {}
    }
    return { board, saved: true, text }
  } catch {
    return { board: dflt, saved: false, text }
  }
}

function sectionsOf(rows: Station[]): string[] {
  const set = new Set(rows.map((r) => r.section).filter((x) => x && x !== '-'))
  return [...set].sort()
}
const prechecksOf = (bin: string[]) => bin.filter((f) => /^(has-|next-pr|stuck|solo)/.test(f) && f.endsWith('.sh')).sort()

export async function teamView(env: Env, repo: string): Promise<TeamView> {
  const info = await repoInfo(repo)
  if (!info.ok) throw Object.assign(new Error(info.problem ?? 'not a usable repository'), { code: 'invalid_params' })
  if (!info.installed) throw Object.assign(new Error('install the factory first'), { code: 'invalid_params' })
  const src = await factorySource(env, repo)
  const table = (await fileText(repo, src, 'stations.tsv')) ?? ''
  const { board, saved, text } = boardFrom(env, await fileText(repo, src, BOARD_FILE))
  const bin = await listSource(repo, src, 'factory/bin')
  const st = await stateDir(repo)
  const local = st ? path.join(st, 'live', 'stations.tsv') : ''
  const rows = parseStations(table).map((r) => ({ ...r, column: columnOf(board, r.key, r.section) }))
  const names = board.bots.map((b) => b.name)
  const listed = await orcaBots(env)
  const states = await botStates(env, repo, board.bots, table, listed)
  return {
    repo: info,
    stages: STAGES,
    columns: board.columns,
    board,
    boardSaved: saved,
    bots: states.map((b) => ({ ...b, avatar: avatarOf(env, b.folder), rows: rows.filter((r) => r.bot.toLowerCase() === b.name.toLowerCase()) })),
    orcaBots: await pickableBots(env, listed),
    botsProblem: !listed ? NO_LIST : listed.unreachable.length && states.some((b) => !b.here && !b.on) ? unsure(listed.unreachable.join(', ')) : '',
    orphans: rows.filter((r) => !names.some((n) => n.toLowerCase() === r.bot.toLowerCase())),
    limits: configValues((await fileText(repo, src, 'config.sh')) ?? '', SAFETY_KEYS),
    hash: hashText(table),
    boardHash: text === null ? '' : hashText(text),
    problems: stationProblems(table, new Set(bin), names),
    labels: MODEL_LABELS,
    efforts: EFFORTS,
    colors: COLORS,
    sections: sectionsOf(rows),
    prechecks: prechecksOf(bin),
    source: src,
    localOverride: local && fs.existsSync(local) ? path.dirname(local) : ''
  }
}

export type StationChange = Outcome & { diff: DiffLine[]; hash: string; conflict?: boolean }

/** Checks one station's edit against the table as it is now, and with `apply` writes it. Refused when the file changed
 *  since the panel read it (`hash`), when the edit leaves the table with a problem, or when it changes nothing. */
export function changeStation(env: Env, repo: string, key: string, edit: StationEdit, hash: string, apply: boolean): Promise<StationChange> {
  return oneAtATime(repo, async () => {
    const src = await factorySource(env, repo)
    if (apply && src.blocked) return { ok: false, problems: [src.blocked], diff: [], hash }
    const before = await fileText(repo, src, 'stations.tsv')
    if (before === null) return { ok: false, problems: ['install the factory first'], diff: [], hash: '' }
    if (hashText(before) !== hash)
      return { ok: false, conflict: true, problems: ['stations.tsv changed since the Team view read it; reload and edit again'], diff: [], hash: hashText(before) }
    const after = editStation(before, key, edit)
    const diff = lineDiff(before, after)
    const names = boardFrom(env, await fileText(repo, src, BOARD_FILE)).board.bots.map((b) => b.name)
    // Only problems on the edited row block the save: an old problem elsewhere is the Configure step's to fix.
    const row = diff.find((d) => d.kind === '+')?.line
    const bin = new Set(await listSource(repo, src, 'factory/bin'))
    const problems = stationProblems(after, bin, names).filter((p) => !row || p.startsWith(`line ${row}:`))
    if (!diff.length) return { ok: false, problems: ['nothing changed'], diff, hash }
    if (problems.length || !apply) return { ok: !problems.length, problems, diff, hash }
    const r = await store(env, repo, src, { 'stations.tsv': after })
    return { ...r, diff, hash: r.ok ? hashText(after) : hash }
  })
}

export type TeamSave = { rows: RowEdit[]; board: Board; hash: string; boardHash: string }
export type TeamChange = Outcome & {
  /** The change to factory/stations.tsv and to factory/team.json. */
  diff: DiffLine[]
  boardDiff: DiffLine[]
  hash: string
  boardHash: string
  conflict?: boolean
}

/** The board as written to team.json: stable key order, places only for stations that exist and differ from their default. */
export function boardText(board: Board, rows: RowEdit[]): string {
  const keys = new Set(rows.map((r) => r.key))
  const place: Record<string, string> = {}
  for (const r of rows) {
    const p = board.place[r.key]
    if (p && keys.has(r.key) && p !== columnOf({ columns: board.columns, place: {} }, r.key, r.section)) place[r.key] = p
  }
  const out = {
    bots: board.bots.map((b) => ({ name: b.name.trim(), folder: (b.folder || slug(b.name)).trim(), role: b.role.trim(), purpose: b.purpose.trim() })),
    columns: board.columns.map((c) => ({ id: c.id.trim(), name: c.name.trim(), note: c.note.trim(), color: c.color })),
    place
  }
  return JSON.stringify(out, null, 2) + '\n'
}

/** The whole Team board at once: the station rows (added, removed, changed), the team and the columns. Checks it all, shows the
 *  diffs, and with `apply` proposes factory/stations.tsv and factory/team.json to the repository (see repo.ts). */
export function saveTeam(env: Env, repo: string, input: TeamSave, apply: boolean): Promise<TeamChange> {
  return oneAtATime(repo, () => saveBoard(env, repo, input, apply))
}

async function saveBoard(env: Env, repo: string, input: TeamSave, apply: boolean): Promise<TeamChange> {
  const src = await factorySource(env, repo)
  const empty = { diff: [], boardDiff: [], hash: '', boardHash: '' }
  if (apply && src.blocked) return { ok: false, problems: [src.blocked], ...empty }
  const before = await fileText(repo, src, 'stations.tsv')
  const cur = boardFrom(env, await fileText(repo, src, BOARD_FILE))
  if (before === null) return { ok: false, problems: ['install the factory first'], ...empty }
  const curBoardHash = cur.text === null ? '' : hashText(cur.text)
  if (hashText(before) !== input.hash || curBoardHash !== input.boardHash)
    return { ok: false, conflict: true, problems: ['stations.tsv or team.json changed since the Team view read it; reload and edit again'], ...empty, hash: hashText(before), boardHash: curBoardHash }
  const problems: string[] = []
  const keys = new Set<string>()
  for (const r of input.rows) {
    const k = String(r.key ?? '').trim()
    if (!/^[a-z0-9][a-z0-9-]*$/.test(k)) problems.push(`station key "${k}" needs lowercase letters, digits or - (it names the lease and state files)`)
    if (keys.has(k)) problems.push(`station key ${k} is used twice`)
    keys.add(k)
    if (!String(r.name ?? '').trim()) problems.push(`station ${k} needs a name`)
  }
  problems.push(...boardProblems(input.board))
  let after = before
  try {
    after = writeTable(before, input.rows.map((r) => ({ ...r, key: String(r.key).trim() })))
  } catch (e) {
    problems.push(e instanceof Error ? e.message : String(e))
  }
  const names = input.board.bots.map((b) => b.name.trim())
  const diff = textDiff(before, after)
  const changed = new Set(diff.filter((d) => d.kind === '+').map((d) => d.line))
  // Rows the save writes must pass every check; an old problem on a row it keeps is the Configure step's to fix.
  for (const p of stationProblems(after, new Set(await listSource(repo, src, 'factory/bin')), names)) {
    const m = /^line (\d+):/.exec(p)
    if (!m || changed.has(Number(m[1]))) problems.push(p)
  }
  // A bot taken out of the team may not keep stations.
  for (const r of input.rows) if (!names.some((n) => n.toLowerCase() === String(r.bot).trim().toLowerCase()) && !problems.some((p) => p.includes(`bot ${String(r.bot).trim()} is not in the team`)))
    problems.push(`station ${r.key}: bot ${r.bot} is not in the team; give the station another bot or remove it`)
  const nextBoard = boardText(input.board, input.rows)
  // With no team.json yet, a board equal to the defaults is no change (the file is written only once something differs).
  const boardSame = (cur.text ?? boardText(cur.board, input.rows)) === nextBoard
  const boardDiff = boardSame ? [] : textDiff(cur.text ?? '', nextBoard).filter((d) => cur.text !== null || d.kind === '+')
  const hash = hashText(before)
  const boardHash = curBoardHash
  if (!diff.length && boardSame) return { ok: false, problems: ['nothing changed'], diff, boardDiff, hash, boardHash }
  if (problems.length || !apply) return { ok: !problems.length, problems, diff, boardDiff, hash, boardHash }
  const r = await store(env, repo, src, { ...(diff.length ? { 'stations.tsv': after } : {}), ...(boardSame ? {} : { [BOARD_FILE]: nextBoard }) })
  if (!r.ok) return { ...r, diff, boardDiff, hash, boardHash }
  return { ...r, diff, boardDiff, hash: hashText(after), boardHash: boardSame ? boardHash : hashText(nextBoard) }
}

// ---------- opening the Team view from elsewhere ----------

/** Where Bot Metrics (or anything else on this machine) leaves "show this bot" for the Team view:
 *  `<git common dir>/factory/team-focus.json` = `{ "bot": "Dinesh", "at": <ms> }`. Read once, then removed. */
export const FOCUS_FILE = 'team-focus.json'
const FOCUS_MS = 5 * 60_000

export async function takeFocus(repos: string[], now = Date.now()): Promise<{ repo: string; bot: string | null } | null> {
  let best: { repo: string; bot: string | null; at: number; file: string } | null = null
  for (const repo of repos) {
    const st = await stateDir(repo)
    if (!st) continue
    const file = path.join(st, FOCUS_FILE)
    const raw = read(file)
    if (raw === null) continue
    try {
      const j = JSON.parse(raw)
      const at = Number(j.at)
      if (now - at <= FOCUS_MS && (!best || at > best.at)) best = { repo, bot: typeof j.bot === 'string' ? j.bot.slice(0, 60) : null, at, file }
      else if (now - at > FOCUS_MS) fs.rmSync(file, { force: true })
    } catch {
      fs.rmSync(file, { force: true })
    }
  }
  if (!best) return null
  fs.rmSync(best.file, { force: true })
  return { repo: best.repo, bot: best.bot }
}

/** Shows one of this plugin's panels with `orca plugin open`, the one way Orca offers to show a panel from outside
 *  it. The key is this copy's own: an installed copy runs from `plugins/<publisher>.bot-factory/<hash>/`. A development
 *  folder is not named so; then `orca plugin list` gives the copy that is not disabled, a running one first. */
export async function openPanel(env: Env, panel: string): Promise<{ opened: boolean; detail: string }> {
  const list = await run(env.orca, ['plugin', 'list', '--json'])
  let key = ''
  try {
    const j = JSON.parse(list.out)
    const plugins: { pluginKey?: string; status?: string; panels?: { id?: string }[] }[] = j.result?.plugins ?? j.plugins ?? []
    const mine = plugins.filter((p) => typeof p.pluginKey === 'string' && /(^|\.)bot-factory$/.test(p.pluginKey) && (p.panels ?? []).some((x) => x.id === panel))
    const own = path.basename(path.dirname(env.src))
    const on = mine.filter((p) => p.status !== 'disabled')
    key = (mine.find((p) => p.pluginKey === own) ?? on.find((p) => p.status === 'running') ?? on[0])?.pluginKey ?? ''
  } catch {
    /* Orca not reachable */
  }
  if (!key) return { opened: false, detail: 'Bot Factory is not installed or enabled in this Orca, or Orca is not reachable.' }
  const r = await run(env.orca, ['plugin', 'open', key, '--panel', panel, '--json'])
  return { opened: r.code === 0, detail: r.code === 0 ? key : r.out.slice(0, 300) }
}
