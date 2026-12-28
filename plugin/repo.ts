// The repository on GitHub is where factory/config.sh, stations.tsv and team.json live. They are read from a freshly
// fetched origin/<base>, and a save is a commit on a branch with a pull request: never a push to <base>, never a change
// to the owner's checkout. Saves made while that pull request is open are added to it.
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export const PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', process.env.PATH ?? ''].join(':')
export const BRANCH_PREFIX = 'bot-factory/settings-'
const MINUTE = 60_000

export type Pr = { number: number; url: string }
export type Source = {
  /** 'checkout': factory/ is not on origin yet, so the files of the checkout are all there is. */
  kind: 'repo' | 'checkout'
  /** What the files were read from: a tree-ish, '' for the checkout. */
  rev: string
  base: string
  slug: string
  /** The open pull request of earlier saves; what is shown then includes it. */
  pending: (Pr & { branch: string; head: string }) | null
  /** Why a save would be refused now, '' when it would not. */
  blocked: string
}

/** Runs a command, its output as it is (never trimmed, so a file read keeps its bytes); never throws, never asks. */
export function exec(cmd: string, args: string[], cwd: string, timeoutMs = 30_000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 16 << 20, env: { ...process.env, PATH, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' } }, (e, stdout, stderr) => {
      const code = e ? (typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : 127) : 0
      resolve({ code, out: String(stdout), err: String(stderr).trim() || (e ? e.message : '') })
    })
    child.stdin?.end()
  })
}

const git = (repo: string, args: string[], timeoutMs?: number) => exec('git', ['-C', repo, ...args], repo, timeoutMs)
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

async function openPr(gh: string, repo: string, slug: string, base: string): Promise<{ pr: (Pr & { branch: string }) | null; problem: string }> {
  const r = await exec(gh, ['pr', 'list', '--repo', slug, '--base', base, '--state', 'open', '--limit', '100', '--json', 'number,url,headRefName,isCrossRepository'], repo)
  try {
    if (r.code) throw new Error(why(r))
    const list = JSON.parse(r.out) as { number: number; url: string; headRefName: string; isCrossRepository: boolean }[]
    // Only this repository's own branches: a fork's branch of the same name is not ours.
    const mine = list.filter((p) => !p.isCrossRepository && p.headRefName.startsWith(BRANCH_PREFIX) && /^[\w./-]+$/.test(p.headRefName)).sort((a, b) => b.number - a.number)[0]
    return { pr: mine ? { number: mine.number, url: mine.url, branch: mine.headRefName } : null, problem: '' }
  } catch (e) {
    return { pr: null, problem: `could not ask GitHub for open pull requests (gh): ${e instanceof Error ? e.message : String(e)}` }
  }
}

/** Fetches origin and says what the factory files are now. */
export async function source(gh: string, repo: string, base: string, slug: string): Promise<Source> {
  const src: Source = { kind: 'repo', rev: `refs/remotes/origin/${base}`, base, slug, pending: null, blocked: '' }
  const fetched = await fetchBranch(repo, base)
  if (fetched.code) src.blocked = `could not fetch origin/${base}, so this may be out of date: ${why(fetched)}`
  if ((await git(repo, ['cat-file', '-e', `${src.rev}:factory/stations.tsv`])).code)
    // Not on origin at all: the checkout is the only copy. A failed fetch is no reason to think so.
    return fetched.code ? src : { ...src, kind: 'checkout', rev: '' }
  const { pr, problem } = await openPr(gh, repo, slug, base)
  if (problem) return { ...src, blocked: src.blocked || problem }
  if (!pr) return src
  const got = await fetchBranch(repo, pr.branch)
  if (got.code) return { ...src, blocked: `could not fetch ${pr.branch} of pull request #${pr.number}: ${why(got)}` }
  const head = (await git(repo, ['rev-parse', `refs/remotes/origin/${pr.branch}`])).out.trim()
  src.pending = { ...pr, head }
  const merged = await git(repo, ['merge-tree', '--write-tree', src.rev, head])
  if (merged.code) return { ...src, blocked: `pull request #${pr.number} conflicts with ${base}: resolve or close it on GitHub, then reload` }
  return { ...src, rev: merged.out.split('\n')[0] }
}

export type Saved = { ok: true; pr: Pr | null; note: string } | { ok: false; problem: string }

/** A pnpm repository whose commit hook needs its packages gets them in the temporary worktree, so the hook can run. */
async function installForHooks(repo: string, wt: string): Promise<{ code: number; out: string; err: string } | null> {
  if (!fs.existsSync(path.join(wt, 'pnpm-lock.yaml'))) return null
  const set = (await git(repo, ['config', '--get', 'core.hooksPath'])).out.trim()
  const hooks = set ? path.resolve(wt, set) : path.join((await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).out.trim(), 'hooks')
  if (!fs.existsSync(path.join(hooks, 'pre-commit')) && !fs.existsSync(path.join(wt, '.husky', 'pre-commit'))) return null
  return exec('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], wt, 10 * MINUTE)
}

/** Commits `files` (path in the repository → text) and puts them in a pull request against the base branch. The work
 *  happens in a temporary worktree; commit and push run with the repository's own settings, signing and hooks. */
export async function proposeFiles(gh: string, repo: string, src: Source, files: Record<string, string>, title: string, body: string): Promise<Saved> {
  if (src.blocked) return { ok: false, problem: src.blocked }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-factory-'))
  const wt = path.join(tmp, 'save')
  const no = (problem: string): Saved => ({ ok: false, problem: `${problem}\nNothing was changed on GitHub or in your checkout.` })
  const fail = (step: string, r: { err: string; out: string }) => no(`${step}: ${why(r)}`)
  try {
    const from = src.pending ? src.pending.head : `refs/remotes/origin/${src.base}`
    const added = await git(repo, ['worktree', 'add', '-q', '--detach', wt, from], 5 * MINUTE)
    if (added.code) return fail('could not make a temporary worktree', added)
    const installed = await installForHooks(repo, wt)
    if (installed?.code) return fail('could not install the packages the commit hooks need (pnpm install)', installed)
    if (src.pending && (await git(wt, ['merge-base', '--is-ancestor', `refs/remotes/origin/${src.base}`, 'HEAD'])).code) {
      const m = await git(wt, ['merge', '-q', '--no-edit', `refs/remotes/origin/${src.base}`], 10 * MINUTE)
      if (m.code) return fail(`could not merge ${src.base} into the pull request's branch`, m)
    }
    const root = fs.realpathSync(wt)
    for (const [rel, text] of Object.entries(files)) {
      const f = path.join(root, rel)
      // A link committed in the repository must not send the write elsewhere.
      if (fs.realpathSync(path.dirname(f)) !== path.dirname(f) || fs.lstatSync(f, { throwIfNoEntry: false })?.isSymbolicLink()) return no(`${rel} is reached through a link; not written`)
      fs.writeFileSync(f, text)
    }
    const staged = await git(wt, ['add', '-f', '--', ...Object.keys(files)])
    if (staged.code) return fail('could not stage the change', staged)
    if (!(await git(wt, ['diff', '--cached', '--quiet'])).code) return no('nothing changed')
    const commit = await git(wt, ['commit', '-q', '-m', title], 10 * MINUTE)
    if (commit.code) return fail('could not commit (commit signing or a commit hook failed on this machine)', commit)
    const branch = src.pending?.branch ?? `${BRANCH_PREFIX}${new Date().toISOString().replace(/\D/g, '').slice(0, 17)}`
    // A push hook may run the repository's whole check first.
    const push = await git(wt, ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`], 60 * MINUTE)
    if (push.code) return fail(`could not push ${branch} (origin refused it, or a push hook failed)`, push)
    if (src.pending) return { ok: true, pr: { number: src.pending.number, url: src.pending.url }, note: `Added to pull request #${src.pending.number}. It applies after you merge it: ${src.pending.url}` }
    const made = await exec(gh, ['pr', 'create', '--repo', src.slug, '--base', src.base, '--head', branch, '--title', title, '--body', body], repo, MINUTE)
    const url = /https:\/\/\S+\/pull\/(\d+)/.exec(made.out)
    if (made.code || !url) return { ok: true, pr: null, note: `Pushed to ${branch}, but the pull request was not opened (${why(made)}). Open it: https://github.com/${src.slug}/compare/${src.base}...${branch}?expand=1` }
    return { ok: true, pr: { number: Number(url[1]), url: url[0] }, note: `Pull request #${url[1]} opened. It applies after you merge it: ${url[0]}` }
  } finally {
    await git(repo, ['worktree', 'remove', '--force', wt], 5 * MINUTE)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
