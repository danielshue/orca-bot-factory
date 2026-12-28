// The repository on GitHub is where factory/config.sh, stations.tsv and team.json live. They are read from a freshly
// fetched origin/<base>, and a save is a commit on a branch with a pull request: never a push to <base>, never a change
// to the owner's checkout. Saves made while that pull request is open are added to it.
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export const PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', process.env.PATH ?? ''].join(':')
export const BRANCH_PREFIX = 'bot-factory/settings-'
/** A kind of branch saves go to: its name's start, and all it may change. */
export type Kind = { prefix: string; allows: (file: string) => boolean }
const SETTINGS: Kind = { prefix: BRANCH_PREFIX, allows: (f) => ['factory/config.sh', 'factory/stations.tsv', 'factory/team.json'].includes(f) }
const HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'pre-merge-commit', 'pre-push']
const WORK = 'bot-factory-save-'
/** A save has no issue to name. A repository whose PR text check wants one exempts a PR with this label. */
const NO_ISSUE = 'no-issue-ref'
/** A ref in this clone for each settings branch it pushed, at the commit it pushed. */
const PUSHED = 'refs/bot-factory/pushed/'
const MINUTE = 60_000

export type Pr = { number: number; url: string }
export type Source = {
  /** 'checkout': factory/ is not on origin yet, so the files of the checkout are all there is. */
  kind: 'repo' | 'checkout'
  /** What the files were read from: a tree-ish, '' for the checkout. */
  rev: string
  base: string
  slug: string
  /** The commit of origin/<base> this was read at; a save builds on exactly this one. */
  baseSha: string
  /** The branch of earlier saves (number 0: pushed, but it has no pull request yet); what is shown includes it. */
  pending: (Pr & { branch: string; head: string }) | null
  /** Settings branches that are not added to, each with why. */
  ignored: string[]
  /** Why a save would be refused now, '' when it would not. */
  blocked: string
}

/** Runs a command, its output as it is (never trimmed, so a file read keeps its bytes); never throws, never asks. */
export function exec(cmd: string, args: string[], cwd: string, timeoutMs = 30_000, extra: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  // HUSKY=0 in the plugin's environment must not turn the repository's hooks off.
  const env: Record<string, string | undefined> = { ...process.env, PATH, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', ...extra }
  delete env.HUSKY
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 16 << 20, env }, (e, stdout, stderr) => {
      const code = e ? (typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : 127) : 0
      resolve({ code, out: String(stdout), err: String(stderr).trim() || (e ? e.message : '') })
    })
    child.stdin?.end()
  })
}

const git = (repo: string, args: string[], timeoutMs?: number, env?: Record<string, string>) => exec('git', ['-C', repo, ...args], repo, timeoutMs, env)
const line = async (repo: string, args: string[]) => (await git(repo, args)).out.replace(/\n$/, '')
/** The end of what a failed command said: a hook's verdict is at the end. */
const why = (r: { err: string; out: string }) => `${r.out}\n${r.err}`.trim().slice(-900)
const fetchBranch = (repo: string, b: string) => git(repo, ['fetch', '-q', 'origin', `+refs/heads/${b}:refs/remotes/origin/${b}`], MINUTE)

/** One file of the source, null when it is not there. */
export async function readSource(repo: string, src: Source, rel: string): Promise<string | null> {
  if (src.kind === 'checkout') {
    try {
      return fs.readFileSync(path.join(repo, rel), 'utf8')
    } catch {
      return null
    }
  }
  const r = await git(repo, ['cat-file', 'blob', `${src.rev}:${rel}`])
  return r.code ? null : r.out
}

/** The names in a folder of the source. */
export async function listSource(repo: string, src: Source, rel: string): Promise<string[]> {
  if (src.kind === 'checkout') {
    try {
      return fs.readdirSync(path.join(repo, rel))
    } catch {
      return []
    }
  }
  const r = await git(repo, ['ls-tree', '--name-only', src.rev, `${rel}/`])
  return r.code ? [] : r.out.split('\n').filter(Boolean).map((f) => path.basename(f))
}

type Branch = Pr & { branch: string }

/** The branches earlier saves may be added to, newest first: those of open pull requests, then pushed ones that never
 *  had a pull request (opening it failed). */
async function candidates(gh: string, repo: string, slug: string, base: string, prefix: string): Promise<Branch[]> {
  const ask = async (args: string[]) => {
    const r = await exec(gh, ['pr', 'list', '--repo', slug, ...args], repo)
    if (r.code) throw new Error(`could not ask GitHub for pull requests (gh): ${why(r)}`)
    return JSON.parse(r.out) as { number: number; url: string; headRefName: string; isCrossRepository: boolean }[]
  }
  const ours = (b: string) => b.startsWith(prefix) && /^[\w./-]+$/.test(b)
  const open = (await ask(['--base', base, '--state', 'open', '--limit', '100', '--json', 'number,url,headRefName,isCrossRepository']))
    // Only this repository's own branches: a fork's branch of the same name is not ours.
    .filter((p) => !p.isCrossRepository && ours(p.headRefName))
    .sort((a, b) => b.number - a.number)
    .map((p) => ({ number: p.number, url: p.url, branch: p.headRefName }))
  const remote = await git(repo, ['ls-remote', '--heads', 'origin', `refs/heads/${prefix}*`], MINUTE)
  if (remote.code) throw new Error(`could not list the branches of origin: ${why(remote)}`)
  const loose = remote.out
    .split('\n')
    .map((l) => l.split('\t')[1]?.slice('refs/heads/'.length) ?? '')
    .filter((b) => ours(b) && !open.some((p) => p.branch === b))
    .sort()
    .reverse()
  const orphans: Branch[] = []
  // A branch of a closed or merged pull request stays closed. Only the newest few are asked about.
  for (const b of loose.slice(0, 5))
    if (!(await ask(['--head', b, '--state', 'all', '--json', 'number,url,headRefName,isCrossRepository'])).length)
      orphans.push({ number: 0, url: `https://github.com/${slug}/compare/${base}...${b}?expand=1`, branch: b })
  return [...open, ...orphans]
}

const named = (p: Branch) => (p.number ? `pull request #${p.number}` : `branch ${p.branch}`)

/** The base with a branch merged in, as a tree; null on a conflict. The files the branch changes are merged one by one
 *  (this works with any git, unlike `merge-tree --write-tree`). */
async function mergedTree(repo: string, baseSha: string, head: string, files: string[]): Promise<string | null> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-factory-view-'))
  const index = { GIT_INDEX_FILE: path.join(tmp, 'index') }
  try {
    const old = await line(repo, ['merge-base', baseSha, head])
    const id = async (c: string, f: string) => {
      const r = await git(repo, ['rev-parse', '-q', '--verify', `${c}:${f}`])
      return r.code ? '' : r.out.trim()
    }
    if ((await git(repo, ['read-tree', baseSha], undefined, index)).code) return null
    for (const f of files) {
      const [o, a, b] = [await id(old, f), await id(baseSha, f), await id(head, f)]
      if (a === b || o === b) continue
      let take = b
      if (o !== a) {
        if (!o || !a || !b) return null
        const parts = [a, o, b].map((_, i) => path.join(tmp, String(i)))
        for (const [i, blob] of [a, o, b].entries()) fs.writeFileSync(parts[i], (await git(repo, ['cat-file', 'blob', blob])).out)
        const m = await git(repo, ['merge-file', '-p', ...parts])
        if (m.code) return null
        fs.writeFileSync(parts[0], m.out)
        take = await line(repo, ['hash-object', '-w', '--no-filters', parts[0]])
      }
      const put = take ? ['update-index', '--add', '--cacheinfo', `100644,${take},${f}`] : ['update-index', '--force-remove', f]
      if ((await git(repo, put, undefined, index)).code) return null
    }
    const tree = await git(repo, ['write-tree'], undefined, index)
    return tree.code ? null : tree.out.trim()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

/** Fetches origin and says what the factory files are now. Commits are pinned here: a later fetch changes nothing. */
export async function source(gh: string, repo: string, base: string, slug: string, kind: Kind = SETTINGS): Promise<Source> {
  const src: Source = { kind: 'repo', rev: '', baseSha: '', base, slug, pending: null, ignored: [], blocked: '' }
  const fetched = await fetchBranch(repo, base)
  if (fetched.code) src.blocked = `could not fetch origin/${base}, so this may be out of date: ${why(fetched)}`
  const at = await git(repo, ['rev-parse', '-q', '--verify', `refs/remotes/origin/${base}^{commit}`])
  src.baseSha = src.rev = at.code ? '' : at.out.trim()
  if (!src.baseSha || (await git(repo, ['cat-file', '-e', `${src.baseSha}:factory/stations.tsv`])).code)
    // Not on origin at all: the checkout is the only copy. A failed fetch is no reason to think so.
    return fetched.code ? src : { ...src, kind: 'checkout', rev: '' }
  try {
    for (const c of await candidates(gh, repo, slug, base, kind.prefix)) {
      // Saving to a branch runs hooks and installs packages on its files, and puts its changes forward as the owner's:
      // only one this clone pushed, still as it pushed it.
      const mine = await git(repo, ['rev-parse', '-q', '--verify', PUSHED + c.branch])
      let head = ''
      if (!mine.code) {
        const got = await fetchBranch(repo, c.branch)
        if (got.code) return { ...src, blocked: `could not fetch ${c.branch}: ${why(got)}` }
        head = await line(repo, ['rev-parse', `refs/remotes/origin/${c.branch}`])
      }
      if (mine.code || head !== mine.out.trim()) {
        src.ignored.push(`${named(c)} (this machine did not push what is on it)`)
        continue
      }
      const changed = await git(repo, ['diff', '--name-only', '--no-renames', '-z', `${src.baseSha}...${head}`])
      const names = changed.out.split('\0').filter(Boolean)
      if (changed.code || !names.every(kind.allows)) {
        src.ignored.push(`${named(c)} (it also changes other files)`)
        continue
      }
      if (!names.length) continue
      src.pending = { ...c, head }
      const tree = await mergedTree(repo, src.baseSha, head, names)
      if (!tree) return { ...src, blocked: `${named(c)} conflicts with ${base}: resolve or ${c.number ? 'close' : 'delete'} it on GitHub, then reload` }
      return { ...src, rev: tree }
    }
  } catch (e) {
    return { ...src, blocked: src.blocked || (e instanceof Error ? e.message : String(e)) }
  }
  return src
}

/** Puts the label on a pull request of ours, where the repository has it. '' when it is on, else what to tell. */
async function exempt(gh: string, repo: string, slug: string, number: number): Promise<string> {
  const short = (r: { err: string; out: string }) => why(r).replace(/\s+/g, ' ').slice(-120)
  // Adding a label a repository does not have would create it: look first.
  const has = await exec(gh, ['api', `repos/${slug}/labels/${NO_ISSUE}`], repo, MINUTE)
  if (has.code) return `The ${NO_ISSUE} label was not added (${/HTTP 404/.test(has.err) ? 'this repository has none' : short(has)}). `
  const add = await exec(gh, ['api', '-X', 'POST', `repos/${slug}/issues/${number}/labels`, '-f', `labels[]=${NO_ISSUE}`], repo, MINUTE)
  return add.code ? `The ${NO_ISSUE} label could not be added (${short(add)}). ` : ''
}

/** Labels the open pull requests of a kind that this clone pushed and nobody else has pushed to: ones opened before the
 *  label was added, or whose labelling failed. */
export async function exemptOpen(gh: string, repo: string, base: string, slug: string, prefix: string): Promise<string> {
  let notes = ''
  for (const c of (await candidates(gh, repo, slug, base, prefix)).filter((c) => c.number)) {
    const mine = await git(repo, ['rev-parse', '-q', '--verify', PUSHED + c.branch])
    if (mine.code || (await fetchBranch(repo, c.branch)).code || (await line(repo, ['rev-parse', `refs/remotes/origin/${c.branch}`])) !== mine.out.trim()) continue
    notes += await exempt(gh, repo, slug, c.number)
  }
  return notes
}

export type Saved = { ok: true; pr: Pr | null; note: string } | { ok: false; problem: string }

/** The safety limits that differ between two config.sh, a line each. */
export type Limits = (before: string, after: string) => string[]

type Ran = { code: number; out: string; err: string }

async function install(wt: string): Promise<Ran | null> {
  const has = (f: string) => fs.existsSync(path.join(wt, f))
  const [cmd, ...args] = has('pnpm-lock.yaml')
    ? ['pnpm', 'install', '--frozen-lockfile', '--prefer-offline']
    : has('yarn.lock')
      ? ['yarn', 'install', '--frozen-lockfile']
      : has('package-lock.json')
        ? ['npm', 'ci', '--prefer-offline']
        : []
  return cmd ? exec(cmd, args, wt, 10 * MINUTE) : null
}

const hooksSetting = async (dir: string) => line(dir, ['config', '--type=path', '--get', 'core.hooksPath'])

/** Makes the temporary worktree run the hooks the checkout runs. Returns why it cannot, '' when it will. */
async function prepareHooks(repo: string, wt: string): Promise<string> {
  const top = await line(repo, ['rev-parse', '--show-toplevel'])
  const common = fs.realpathSync(path.resolve(repo, await line(repo, ['rev-parse', '--git-common-dir'])))
  const before = await hooksSetting(repo)
  const at = before ? path.resolve(top, before) : path.join(common, 'hooks')
  if (HOOKS.some((h) => fs.existsSync(path.join(at, h)) || fs.existsSync(path.join(wt, '.husky', h)))) {
    // Hooks usually need the repository's packages.
    const r = await install(wt)
    if (r?.code) return `could not install the packages the repository's hooks need: ${why(r)}`
  }
  const set = await hooksSetting(repo)
  if ((await hooksSetting(wt)) !== set) return 'core.hooksPath is not the same in a new worktree as in your checkout, so your hooks cannot be run for this save'
  // Unset or absolute: every worktree uses the same folder.
  if (!set || path.isAbsolute(set)) return ''
  const mine = path.resolve(top, set)
  const rel = path.relative(top, mine)
  if (!rel || rel.split(path.sep)[0] === '..' || rel.split(path.sep)[0] === '.git') return `core.hooksPath is "${set}", which a temporary worktree cannot run; make it an absolute path`
  const dest = path.join(wt, rel)
  if (!fs.existsSync(mine)) return fs.existsSync(dest) ? '' : `core.hooksPath is "${set}", which is not in your checkout: install the repository's hooks there, then save again`
  let near = dest
  while (!fs.existsSync(near)) near = path.dirname(near)
  if (!(fs.realpathSync(near) + path.sep).startsWith(fs.realpathSync(wt) + path.sep)) return `${rel} is reached through a link; your hooks were not copied`
  // Generated hooks (husky's .husky/_) are in no commit: take the checkout's. What the commit has is kept.
  fs.cpSync(mine, dest, { recursive: true, force: false, errorOnExist: false })
  return ''
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as { code?: string }).code === 'EPERM'
  }
}

/** Removes the worktrees of saves whose process ended before it could; no other worktree is touched. */
async function dropStale(repo: string): Promise<void> {
  for (const l of (await git(repo, ['worktree', 'list', '--porcelain'])).out.split('\n')) {
    const wt = l.startsWith('worktree ') ? l.slice(9) : ''
    const dir = path.dirname(wt)
    const pid = Number(new RegExp(`^${WORK}(\\d+)-`).exec(path.basename(dir))?.[1])
    if (path.basename(wt) !== 'save' || !pid || alive(pid)) continue
    await git(repo, ['worktree', 'remove', '--force', '--force', wt], 5 * MINUTE)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** Commits `files` (path in the repository → text) and puts them in a pull request against the base branch. The work
 *  happens in a temporary worktree; commit and push run with the repository's own settings, signing and hooks. */
export async function proposeFiles(
  gh: string,
  repo: string,
  src: Source,
  /** Path in the repository → what it holds, null to remove it. */
  files: Record<string, string | Buffer | null>,
  title: string,
  limitsOf: Limits,
  prefix = BRANCH_PREFIX
): Promise<Saved> {
  if (src.blocked) return { ok: false, problem: src.blocked }
  await dropStale(repo)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${WORK}${process.pid}-`))
  const wt = path.join(tmp, 'save')
  const no = (problem: string): Saved => ({ ok: false, problem: `${problem}\nNothing was changed on GitHub or in your checkout.` })
  const fail = (step: string, r: { err: string; out: string }) => no(`${step}: ${why(r)}`)
  try {
    const added = await git(repo, ['worktree', 'add', '-q', '--detach', wt, src.pending?.head ?? src.baseSha], 5 * MINUTE)
    if (added.code) return fail('could not make a temporary worktree', added)
    const hooks = await prepareHooks(repo, wt)
    if (hooks) return no(hooks)
    if (src.pending && (await git(wt, ['merge-base', '--is-ancestor', src.baseSha, 'HEAD'])).code) {
      const m = await git(wt, ['merge', '-q', '--no-edit', src.baseSha], 10 * MINUTE)
      if (m.code) return fail(`could not merge ${src.base} into ${src.pending.branch}`, m)
      // The base may have new packages or hooks.
      const again = await prepareHooks(repo, wt)
      if (again) return no(again)
    }
    const root = fs.realpathSync(wt)
    for (const [rel, data] of Object.entries(files)) {
      const f = path.join(root, rel)
      let near = path.dirname(f)
      while (!fs.existsSync(near)) near = path.dirname(near)
      // A link committed in the repository must not send the write elsewhere.
      if (fs.realpathSync(near) !== near || fs.lstatSync(f, { throwIfNoEntry: false })?.isSymbolicLink()) return no(`${rel} is reached through a link; not written`)
      if (data === null) fs.rmSync(f, { force: true })
      else {
        fs.mkdirSync(path.dirname(f), { recursive: true })
        fs.writeFileSync(f, data)
      }
    }
    const staged = await git(wt, ['add', '-f', '-A', '--', ...Object.keys(files)])
    if (staged.code) return fail('could not stage the change', staged)
    const changed = (await git(wt, ['diff', '--cached', '--quiet'])).code !== 0
    // A pushed branch whose pull request failed to open needs only that.
    if (!changed && !(src.pending && !src.pending.number)) return no('nothing changed')
    if (changed) {
      const commit = await git(wt, ['commit', '-q', '-m', title], 10 * MINUTE)
      if (commit.code) return fail('could not commit (commit signing or a commit hook failed on this machine)', commit)
    }
    // The pull request speaks for the whole branch, not for this save: compare what it will hold with the base.
    const config = async (c: string) => (await git(wt, ['cat-file', 'blob', `${c}:factory/config.sh`])).out
    const base = await config(src.baseSha)
    const limits = limitsOf(base, await config('HEAD'))
    const names = (await line(wt, ['diff', '--name-only', src.baseSha, 'HEAD'])).split('\n').filter(Boolean)
    const describe = (l: string[]) => [`Saved from the Bot Factory panel: ${names.join(', ')}. It applies once this is merged.`, ...(l.length ? ['', '**Safety limits changed:**', ...l] : [])].join('\n')
    const edit = (n: number, l: string[]) => exec(gh, ['api', '-X', 'PATCH', `repos/${src.slug}/pulls/${n}`, '-f', `body=${describe(l)}`], repo, MINUTE)
    const open = src.pending?.number
    if (open) {
      // Before the push, warn about the old and the new limits, so the pull request never holds one it does not name.
      const both = [...new Set([...limitsOf(base, await config(src.pending!.head)), ...limits])]
      if (both.length) {
        const r = await edit(open, both)
        if (r.code && limits.length) return fail(`could not write the safety-limit warning into pull request #${open}, so nothing was pushed`, r)
      }
    }
    const warn = limits.length ? ` Safety limits changed, check them in the pull request: ${limits.map((l) => l.slice(2)).join('; ')}.` : ''
    const branch = src.pending?.branch ?? `${prefix}${new Date().toISOString().replace(/\D/g, '').slice(0, 17)}`
    // A push hook may run the repository's whole check first.
    const push = await git(wt, ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`], 60 * MINUTE)
    if (push.code) return fail(`could not push ${branch} (origin refused it, or a push hook failed)`, push)
    // Without this the next save starts a new branch, which is the safe side.
    await git(wt, ['update-ref', PUSHED + branch, 'HEAD'])
    const left = src.ignored.length ? ` Left alone, not added to: ${src.ignored.join('; ')}.` : ''
    if (open) {
      const r = await edit(open, limits)
      const stale = r.code ? ` Its description could not be updated (${why(r)}).` : ''
      const label = await exempt(gh, repo, src.slug, open)
      return { ok: true, pr: { number: open, url: src.pending!.url }, note: `${label}Added to pull request #${open}. It applies after you merge it: ${src.pending!.url}${stale}${left}${warn}` }
    }
    const made = await exec(gh, ['pr', 'create', '--repo', src.slug, '--base', src.base, '--head', branch, '--title', title, '--body', describe(limits)], repo, MINUTE)
    const url = /https:\/\/\S+\/pull\/(\d+)/.exec(made.out)
    if (made.code || !url) return { ok: true, pr: null, note: `Pushed to ${branch}, but the pull request was not opened (${why(made)}). Open it: https://github.com/${src.slug}/compare/${src.base}...${branch}?expand=1${left}${warn}` }
    const label = await exempt(gh, repo, src.slug, Number(url[1]))
    return { ok: true, pr: { number: Number(url[1]), url: url[0] }, note: `${label}Pull request #${url[1]} opened. It applies after you merge it: ${url[0]}${left}${warn}` }
  } finally {
    await git(repo, ['worktree', 'remove', '--force', wt], 5 * MINUTE)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
