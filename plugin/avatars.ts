// Bot pictures through the repository (factory/avatars/<folder>.<ext> on origin/<base>), so every machine shows the
// same ones. The machine a bot lives on proposes the picture set in its Orca, in a pull request like any other save.
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { boardFrom, botNamed, oneAtATime, orcaBots, repoInfo, type Env } from './core'
import { exec, listSource, PATH, proposeFiles, source, type Kind } from './repo'

const DIR = 'factory/avatars'
/** A panel request may answer at most 1 MiB, and base64 adds a third. */
export const AVATAR_MAX = 700_000
const FOLDER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/
const AVATARS: Kind = { prefix: 'bot-factory/avatars-', allows: (f) => /^factory\/avatars\/[A-Za-z0-9][A-Za-z0-9_-]*\.(png|jpg|webp)$/.test(f) }
/** A ref in this clone for each bot, at the picture last put in a pull request: a rejected one is not offered again. */
const OFFERED = 'refs/bot-factory/offered/'
const EXTS = ['png', 'jpg', 'webp'] as const
type Ext = (typeof EXTS)[number]

/** What the bytes are, whatever the file is called. */
export function imageType(b: Buffer): Ext | null {
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png'
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  return null
}

const dataUrl = (b: Buffer, ext: Ext) => `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${b.toString('base64')}`

/** The picture uploaded for a bot that lives here: a real image file of a sendable size. Orca's mascots are not files. */
function upload(home: string): { file: string; data: Buffer; ext: Ext } | null {
  try {
    if (!String(JSON.parse(fs.readFileSync(path.join(home, 'bot.json'), 'utf8')).avatar ?? '').startsWith('upload:')) return null
    for (const name of ['png', 'jpg', 'jpeg', 'webp']) {
      const file = path.join(home, `avatar.${name}`)
      const stat = fs.lstatSync(file, { throwIfNoEntry: false })
      // Never through a link: what it points to would be published.
      if (!stat?.isFile() || stat.size > AVATAR_MAX) continue
      const data = fs.readFileSync(file)
      const ext = imageType(data)
      if (ext) return { file, data, ext }
    }
  } catch {
    /* unreadable: no picture */
  }
  return null
}

const git = (repo: string, args: string[]) => exec('git', ['-C', repo, ...args], repo, 60_000)
const id = async (repo: string, spec: string) => {
  const r = await git(repo, ['rev-parse', '-q', '--verify', spec])
  return r.code ? '' : r.out.trim()
}

const blob = (repo: string, spec: string) =>
  new Promise<Buffer | null>((resolve) => {
    execFile('git', ['-C', repo, 'cat-file', 'blob', spec], { encoding: 'buffer', maxBuffer: AVATAR_MAX, env: { ...process.env, PATH } }, (e, out) => resolve(e ? null : out))
  })

/** A bot's picture: the one on origin/<base> (as last fetched), else the upload in this machine's Orca. null when it has
 *  neither; the plugin's own picture then stands in. */
export async function botAvatar(env: Env, name: string, at: { repo: string; base: string; folder: string } | null): Promise<string | null> {
  if (at && FOLDER.test(at.folder))
    for (const ext of EXTS) {
      const data = await blob(at.repo, `refs/remotes/origin/${at.base}:${DIR}/${at.folder}.${ext}`)
      const type = data && imageType(data)
      if (type) return dataUrl(data, type)
    }
  const bot = botNamed((await orcaBots(env)) ?? [], name)
  const mine = bot?.home ? upload(bot.home) : null
  return mine ? dataUrl(mine.data, mine.ext) : null
}

export type Synced = { ok: boolean; sig: string; note: string }

/** Puts the pictures that differ from the repository's into the open pictures pull request, or a new one. Only bots that
 *  Orca lists on this machine. `skip` is asked with a fingerprint of them before anything is tried. null: nothing to do. */
export function syncAvatars(env: Env, repo: string, skip: (sig: string) => boolean = () => false): Promise<Synced | null> {
  return oneAtATime(repo, async () => {
    const info = await repoInfo(repo)
    if (!info.ok || !info.installed) return null
    const here = ((await orcaBots(env)) ?? []).filter((b) => !b.on && b.home && upload(b.home))
    if (!here.length) return null
    const base = info.base ?? 'main'
    if ((await git(repo, ['fetch', '-q', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`])).code) return null
    const rev = `refs/remotes/origin/${base}`
    // Before Go live the repository has no factory to put them in.
    if (!(await id(repo, `${rev}:factory/stations.tsv`))) return null
    const board = await git(repo, ['cat-file', 'blob', `${rev}:factory/team.json`])

    type Mine = { folder: string; name: string; path: string; data: Buffer; blob: string }
    const others = (m: Mine, names: string[]) => EXTS.map((e) => `${m.folder}.${e}`).filter((f) => names.includes(f) && `${DIR}/${f}` !== m.path)
    const onBase = await listSource(repo, { kind: 'repo', rev, baseSha: rev, base, slug: info.slug!, pending: null, ignored: [], blocked: '' }, DIR)
    const mine: Mine[] = []
    for (const b of boardFrom(env, board.code ? null : board.out).board.bots) {
      const home = botNamed(here, b.name)?.home
      const pic = home && FOLDER.test(b.folder) ? upload(home) : null
      if (!pic) continue
      const hashed = await git(repo, ['hash-object', '-w', '--no-filters', pic.file])
      if (hashed.code) continue
      const m: Mine = { folder: b.folder, name: b.name, path: `${DIR}/${b.folder}.${pic.ext}`, data: pic.data, blob: hashed.out.trim() }
      const offered = await id(repo, OFFERED + m.folder)
      if (offered === m.blob) continue
      if (!offered && !others(m, onBase).length && (await id(repo, `${rev}:${m.path}`)) === m.blob) continue
      mine.push(m)
    }
    if (!mine.length) return null
    const sig = mine.map((m) => `${m.path}@${m.blob}`).join(' ')
    if (skip(sig)) return null

    const gh = env.gh ?? 'gh'
    const src = await source(gh, repo, base, info.slug!, AVATARS)
    if (src.blocked) return { ok: false, sig, note: src.blocked }
    const inView = await listSource(repo, src, DIR)
    const files: Record<string, Buffer | null> = {}
    const put: Mine[] = []
    for (const m of mine) {
      const stale = others(m, inView)
      // Already there, in the base or in the open pull request (a branch without one still needs it opened).
      if (!stale.length && src.pending?.number !== 0 && (await id(repo, `${src.rev}:${m.path}`)) === m.blob) {
        await git(repo, src.pending ? ['update-ref', OFFERED + m.folder, m.blob] : ['update-ref', '-d', OFFERED + m.folder])
        continue
      }
      files[m.path] = m.data
      for (const f of stale) files[`${DIR}/${f}`] = null
      put.push(m)
    }
    if (!put.length) return null
    const r = await proposeFiles(gh, repo, src, files, `Bot Factory: picture of ${put.map((m) => m.name).join(', ')}`, () => [], AVATARS.prefix)
    if (!r.ok) return { ok: false, sig, note: r.problem }
    // Without a pull request the next look opens it.
    if (r.pr) for (const m of put) await git(repo, ['update-ref', OFFERED + m.folder, m.blob])
    return { ok: Boolean(r.pr), sig, note: r.note }
  })
}
