// The Bot Factory worker: answers the panel by running this repository's own install script, the
// factory's scripts and the orca CLI on this machine (see plugin/core.ts). It sends nothing anywhere
// itself; the scripts it starts talk to GitHub through gh, as they do when you run them by hand.
// It also watches each repository's board file and shows a notification when something new waits for the owner.
// Orca keeps this worker running with the panels closed because the manifest has a status bar item.
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  applySouls, botPrompt, botsAway, botStates, changeStation, orcaBots, unsure, NO_LIST_GO_LIVE, checks, defaultEnv, EDITABLE, lines, live, openPanel, pluginVersion, getFactoryFile, repoInfo,
  saveTeam, setBotModel, setPaused, startJob, stateDir, takeFocus, saveFactoryFile, teamView, updateReady, type ChatModel, type Editable, type Env, type Job, type JobKind, type Outcome
} from './core'
import { botAvatar, labelPictures, syncAvatars } from './avatars'
import { listNeeds, messages, needsOf, readBoard, type RepoNeeds } from './notify'

const KINDS: JobKind[] = ['install', 'update', 'tests', 'github', 'golive']
const LAST_REPO = 'lastRepo'
const BOT_MODELS = 'botModels'
/** Storage: repository state folder -> keys of the items told and still waiting. */
const TOLD = 'told'
/** Storage: repository state folders whose factory follows the plugin's version. Off until the owner turns it on. */
const AUTO = 'autoUpdate'
/** Storage: repository state folder -> the plugin version already offered or tried there. */
const OFFERED = 'offered'
const FIRST_LOOK_MS = 15_000
/** Orca ends a panel request after 120 seconds at most; a save that takes longer goes on and is asked about. */
const SAVE_WAIT_MS = 90_000
/** Pictures that could not be proposed are tried again after this long, or once they change. */
const AVATAR_RETRY_MS = 6 * 60 * 60_000
const LOOK_MS = 10 * 60_000
const bad = (message: string) => Object.assign(new Error(message), { code: 'invalid_params' })

export function activateWith(orca: OrcaWorkerApi, env: Env, firstLookMs = FIRST_LOOK_MS, saveWaitMs = SAVE_WAIT_MS): void {
  const jobs = new Map<string, Job>()
  const running = (repo: string) => [...jobs.values()].find((j) => j.repo === repo && !j.done)
  const repoArg = async (repo: unknown) => {
    if (typeof repo !== 'string' || !repo) throw bad('choose a repository')
    const info = await repoInfo(repo)
    if (!info.ok) throw bad(info.problem ?? 'not a usable repository')
    return info
  }
  const fileArg = (name: unknown): Editable => {
    if (!EDITABLE.includes(name as Editable)) throw bad('not an editable file')
    return name as Editable
  }

  const localRepos = async (): Promise<{ name: string; path: string }[]> => {
    try {
      if (!orca.host.has('project.list')) return []
      const r = await orca.host.call('project.list', {})
      // Only repos on this machine: the scripts run here. Orca marks them hostId "local" (or none).
      return r.projects.filter((p) => p.kind === 'git' && !p.hidden && (!p.hostId || p.hostId === 'local')).map((p) => ({ name: p.name, path: p.path }))
    } catch (e) {
      orca.log(`project.list failed: ${e instanceof Error ? e.message : String(e)}`)
      return []
    }
  }
  const remember = async (repo: string) => {
    if ((await orca.storage.get(LAST_REPO)) !== repo) await orca.storage.set(LAST_REPO, repo)
  }
  /** Repositories on this machine, with the last one chosen in a panel. */
  const knownRepos = async (): Promise<string[]> => {
    const list = (await localRepos()).map((r) => r.path)
    const last = await orca.storage.get(LAST_REPO)
    if (typeof last === 'string' && last && !list.includes(last)) list.push(last)
    return list
  }

  // ---------- what waits for the owner ----------

  /** One entry per repository whose board can be read; two checkouts of one repository share a board. */
  const readNeeds = async (): Promise<RepoNeeds[]> => {
    const out: RepoNeeds[] = []
    for (const repo of await knownRepos()) {
      const state = await stateDir(repo)
      if (!state || out.some((r) => r.state === state)) continue
      const needs = needsOf(readBoard(state), Date.now())
      if (needs) out.push({ repo, state, needs })
    }
    return out
  }

  /** Tells each item once; one that stops waiting is forgotten, so it is told again if it comes back. */
  const look = async (): Promise<RepoNeeds[]> => {
    const all = await readNeeds()
    const stored = await orca.storage.get(TOLD)
    const told: Record<string, string[]> = stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...(stored as Record<string, string[]>) } : {}
    for (const { repo, state, needs } of all) {
      const before = Array.isArray(told[state]) ? told[state] : []
      const now = needs.map((n) => n.key)
      if (now.length === before.length && now.every((k) => before.includes(k))) continue
      // Noted before it is shown: a notification lost to an error stays in the status bar, a repeated one nags.
      told[state] = now
      await orca.storage.set(TOLD, told)
      for (const m of messages(path.basename(repo), needs.filter((n) => !before.includes(n.key)))) await orca.host.call('notifications.show', m)
    }
    const count = all.reduce((n, r) => n + r.needs.length, 0)
    await orca.host.call('statusBar.update', { id: 'needs-you', visible: count > 0, text: `${count} need${count === 1 ? 's' : ''} you`, tone: 'warning', tooltip: 'Bot Factory: issues waiting for design:ok and stuck work' })
    return all
  }
  const autoRepos = async (): Promise<string[]> => {
    const v = await orca.storage.get(AUTO)
    return Array.isArray(v) ? (v as string[]) : []
  }
  const begin = (repo: string, kind: JobKind, line?: string, onDone?: (j: Job) => void): Job => {
    const job = startJob(env, kind, repo, (j) => {
      jobs.set(j.id, j)
      orca.panels.post('job.changed', j)
      if (j.done) onDone?.(j)
    }, line)
    jobs.set(job.id, job)
    return job
  }
  const say = (title: string, body: string) =>
    void orca.host.call('notifications.show', { title, body }).catch((e) => orca.log(`notification failed: ${e instanceof Error ? e.message : String(e)}`))

  /** After the plugin itself was updated: a repository that follows it gets its factory updated, any other is told once. */
  const follow = async (): Promise<void> => {
    const version = pluginVersion(env)
    const auto = await autoRepos()
    const seen = new Set<string>()
    for (const repo of await knownRepos()) {
      const state = await stateDir(repo)
      if (!state || seen.has(state)) continue
      seen.add(state)
      const v = await orca.storage.get(OFFERED)
      const offered = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {}
      const mark = `${version}${auto.includes(state) ? ' auto' : ''}`
      if (offered[state] === mark || running(repo) || !updateReady(await repoInfo(repo), version)) continue
      // Noted before it starts: an update that fails is told, not tried again every ten minutes.
      await orca.storage.set(OFFERED, { ...offered, [state]: mark })
      const name = path.basename(repo)
      if (!auto.includes(state)) say(`${name}: factory ${version} is ready`, 'Open Bot Factory and press Update to run it.')
      else
        begin(repo, 'update', undefined, (j) => {
          if (j.code === 0) say(`${name}: factory updated to ${version}`, 'Runs use it within 5 minutes.')
          else if (j.code === 3) say(`${name}: factory ${version} waits in a pull request`, 'The base branch did not take the push. Merge the pull request to run it.')
          else say(`${name}: factory ${version} was not installed`, j.out.trim().split('\n').at(-1)?.slice(0, 200) ?? '')
        })
    }
  }

  /** Pictures set in Orca for bots that live here go to the repository, in one pull request. */
  const failed = new Map<string, { sig: string; at: number }>()
  const labelled = new Set<string>()
  const pictures = async (): Promise<void> => {
    const seen = new Set<string>()
    for (const repo of await knownRepos()) {
      const state = await stateDir(repo)
      if (!state || seen.has(state)) continue
      seen.add(state)
      // Once per run of the plugin: a pull request opened by an earlier version has no label yet.
      if (!labelled.has(state)) {
        labelled.add(state)
        const note = await labelPictures(env, repo).catch((e) => (orca.log(`labelling the pictures pull request failed: ${e instanceof Error ? e.message : String(e)}`), ''))
        if (note) say(`${path.basename(repo)}: bot pictures`, note.slice(0, 200))
      }
      const last = failed.get(state)
      const r = await syncAvatars(env, repo, (sig) => sig === last?.sig && Date.now() - last.at < AVATAR_RETRY_MS)
      if (!r) continue
      if (r.ok) failed.delete(state)
      else failed.set(state, { sig: r.sig, at: Date.now() })
      say(`${path.basename(repo)}: ${r.ok ? 'bot pictures' : 'bot pictures not saved'}`, r.note.slice(0, 200))
    }
  }
  let syncing: Promise<void> | null = null
  const picturesOnce = () => (syncing ??= pictures().finally(() => (syncing = null)))

  let looking: Promise<RepoNeeds[]> | null = null
  const lookOnce = () => (looking ??= look().finally(() => (looking = null)))
  let following: Promise<void> | null = null
  const followOnce = () => (following ??= follow().finally(() => (following = null)))
  const watch = () => {
    void lookOnce().catch((e) => orca.log(`looking for what needs you failed: ${e instanceof Error ? e.message : String(e)}`))
    void followOnce().catch((e) => orca.log(`looking for a factory update failed: ${e instanceof Error ? e.message : String(e)}`))
    void picturesOnce().catch((e) => orca.log(`saving bot pictures failed: ${e instanceof Error ? e.message : String(e)}`))
  }

  const saves = new Map<string, Outcome | null>()
  let saveCount = 0
  const inBackground = async <T extends Outcome>(work: () => Promise<T>): Promise<T> => {
    const id = `save-${++saveCount}`
    saves.set(id, null)
    const done: Promise<T> = work()
      .catch((e) => ({ ok: false, problems: [e instanceof Error ? e.message : String(e)] }) as unknown as T)
      .then((r) => (saves.set(id, r), r))
    const first = await Promise.race([done, new Promise<null>((r) => setTimeout(() => r(null), saveWaitMs).unref())])
    if (first) return first
    // The panel may be closed by the time it ends.
    void done.then((r) => say(r.ok ? 'Bot Factory: saved' : 'Bot Factory: not saved', (r.note ?? r.problems[0] ?? '').slice(0, 200)))
    return { ok: false, problems: [], diff: [], boardDiff: [], running: id } as unknown as T
  }
  orca.panels.handle('save.status', async ({ id }) => {
    const r = saves.get(String(id))
    if (r === null) return { done: false }
    return { done: true, result: r ?? { ok: false, problems: ['The save was interrupted (the plugin restarted): look on GitHub for a pull request before saving again.'] } }
  })

  orca.commands.register('bot-factory.needs-you', async () => listNeeds(await lookOnce()))
  setTimeout(watch, firstLookMs).unref()
  setInterval(watch, LOOK_MS).unref()

  orca.panels.handle('repos.list', async () => ({ repos: await localRepos() }))

  orca.panels.handle('overview.get', async ({ repo }) => {
    const info = repo ? await repoInfo(repo) : null
    if (info?.ok) await remember(repo)
    const version = pluginVersion(env)
    const state = info?.ok ? await stateDir(repo) : null
    const listed = await orcaBots(env)
    const bots = await botStates(env, info?.installed ? repo : undefined, undefined, undefined, listed)
    return {
      update: { version, ready: Boolean(info && updateReady(info, version)), auto: Boolean(state && (await autoRepos()).includes(state)) },
      repo: info,
      lines: lines(env),
      bots,
      away: listed ? botsAway(bots, listed.unreachable) : { on: '', block: true, unreachable: false, unlisted: true },
      live: info?.installed ? await live(env, repo) : null,
      jobs: [...jobs.values()].filter((j) => j.repo === repo).slice(-6)
    }
  })

  orca.panels.handle('update.auto', async ({ repo, on }) => {
    const info = await repoArg(repo)
    if (on && !info.installed?.managed) throw bad('this repository has no factory installed by Bot Factory')
    const state = (await stateDir(repo))!
    const rest = (await autoRepos()).filter((s) => s !== state)
    await orca.storage.set(AUTO, on ? [...rest, state] : rest)
    if (on) void followOnce().catch((e) => orca.log(`looking for a factory update failed: ${e instanceof Error ? e.message : String(e)}`))
    return { auto: Boolean(on) }
  })

  orca.panels.handle('checks.get', async () => ({ checks: await checks(env) }))

  orca.panels.handle('file.get', async ({ repo, name }) => {
    await repoArg(repo)
    return getFactoryFile(env, repo, fileArg(name))
  })

  orca.panels.handle('file.save', async ({ repo, name, text, hash }) => {
    await repoArg(repo)
    if (typeof text !== 'string' || text.length > 200_000) throw bad('text is too long')
    if (typeof hash !== 'string') throw bad('send the fingerprint the panel read')
    const file = fileArg(name)
    return inBackground(() => saveFactoryFile(env, repo, file, text, hash))
  })

  orca.panels.handle('job.start', async ({ repo, kind, line }) => {
    const info = await repoArg(repo)
    if (!KINDS.includes(kind)) throw bad('unknown job')
    if (running(repo)) throw Object.assign(new Error('another step is still running'), { code: 'conflict' })
    if (kind !== 'install' && !info.installed) throw bad('install the factory first')
    if (kind === 'update' && info.running === null) throw bad('commit and push factory/ first')
    if (kind === 'install' && line && !lines(env).includes(line)) throw bad('unknown line')
    if (kind === 'install' && info.installed && !info.installed.managed) throw bad('this factory/ was not installed by Bot Factory; update it by hand')
    if (kind === 'golive' && (info.uncommitted || info.notPushed)) throw bad('commit and push factory/ first')
    if (kind === 'golive') {
      const listed = await orcaBots(env)
      // Without the list, where the factory's bots live is not known.
      if (!listed) throw bad(NO_LIST_GO_LIVE)
      const away = botsAway(await botStates(env, undefined, undefined, undefined, listed), listed.unreachable)
      if (away?.block) throw bad(away.unreachable ? unsure(away.on) : `the factory's bots are on ${away.on}: go live there, a scheduler here would be a second one`)
    }
    return begin(repo, kind, line)
  })

  orca.panels.handle('bots.prompt', async () => ({ prompt: await botPrompt(env) }))
  orca.panels.handle('bots.applySouls', async () => applySouls(env))

  orca.panels.handle('team.get', async ({ repo }) => {
    const pick = typeof repo === 'string' && repo ? repo : await orca.storage.get(LAST_REPO)
    if (typeof pick !== 'string' || !pick) return null
    const info = await repoArg(pick)
    if (!info.installed) return null
    await remember(pick)
    return teamView(env, pick)
  })

  orca.panels.handle('team.station', async ({ repo, key, edit, hash, apply }) => {
    const info = await repoArg(repo)
    if (!info.installed) throw bad('install the factory first')
    if (typeof key !== 'string' || typeof hash !== 'string' || !edit || typeof edit !== 'object') throw bad('name a station and its change')
    const e: Record<string, string> = {}
    for (const k of ['cron', 'chain', 'effort', 'precheck'] as const) {
      const v = (edit as Record<string, unknown>)[k]
      if (v === undefined) continue
      if (typeof v !== 'string' || v.length > 400) throw bad(`${k} must be a short text`)
      e[k] = v
    }
    return inBackground(() => changeStation(env, repo, key, e, hash, Boolean(apply)))
  })

  orca.panels.handle('team.save', async ({ repo, rows, board, hash, boardHash, apply }) => {
    const info = await repoArg(repo)
    if (!info.installed) throw bad('install the factory first')
    if (typeof hash !== 'string' || typeof boardHash !== 'string') throw bad('send the fingerprints the Team view read')
    if (!Array.isArray(rows) || rows.length > 500 || !board || typeof board !== 'object') throw bad('send the stations and the board')
    const short = (v: unknown, max = 400) => {
      if (v === undefined || v === null) return ''
      if (typeof v !== 'string' || v.length > max) throw bad('every field must be a short text')
      return v
    }
    const F = ['key', 'bot', 'name', 'chain', 'effort', 'cron', 'grace', 'precheck', 'section', 'task'] as const
    const cleanRows = rows.map((r) => {
      if (!r || typeof r !== 'object') throw bad('a station must be an object')
      const o: Record<string, string> = {}
      for (const f of F) o[f] = short((r as Record<string, unknown>)[f], f === 'task' ? 1000 : 400)
      const orig = (r as Record<string, unknown>).orig
      return { ...o, ...(typeof orig === 'string' && orig ? { orig } : {}) } as Parameters<typeof saveTeam>[2]['rows'][number]
    })
    const b = board as Record<string, unknown>
    if (!Array.isArray(b.bots) || !Array.isArray(b.columns) || b.bots.length > 100 || b.columns.length > 30) throw bad('the board needs bots and columns')
    const cleanBoard = {
      bots: b.bots.map((x) => ({ name: short(x?.name, 60), folder: short(x?.folder, 60), role: short(x?.role, 120), purpose: short(x?.purpose, 600) })),
      columns: b.columns.map((x) => ({ id: short(x?.id, 40), name: short(x?.name, 60), note: short(x?.note, 120), color: short(x?.color, 20) })),
      place: Object.fromEntries(Object.entries(b.place && typeof b.place === 'object' ? (b.place as Record<string, unknown>) : {}).slice(0, 500).map(([k, v]) => [k.slice(0, 80), short(v, 40)]))
    }
    return inBackground(() => saveTeam(env, repo, { rows: cleanRows, board: cleanBoard, hash, boardHash }, Boolean(apply)))
  })

  const botModels = async () => {
    const v = await orca.storage.get(BOT_MODELS)
    return (v && typeof v === 'object' ? v : {}) as Record<string, ChatModel>
  }
  orca.panels.handle('bot.models', botModels)

  // One bot per request: together the pictures would pass the panel's size limit.
  orca.panels.handle('bot.avatar', async ({ name, repo, folder }) => {
    if (typeof name !== 'string' || !name || name.length > 60) throw bad('name a bot')
    const info = typeof repo === 'string' && repo ? await repoArg(repo) : null
    return { avatar: await botAvatar(env, name, info ? { repo, base: info.base ?? 'main', folder: String(folder ?? '') } : null) }
  })

  orca.panels.handle('bot.setModel', async ({ name, model, effort }) => {
    if (typeof name !== 'string' || !name || typeof model !== 'string' || typeof effort !== 'string') throw bad('name a bot, a model and an effort')
    const { id, ...set } = await setBotModel(env, name, model, effort)
    // Orca has the change already: failing to remember it here must not read as a failed change.
    try {
      await orca.storage.set(BOT_MODELS, { ...(await botModels()), [id]: set })
    } catch (e) {
      orca.log(`could not remember the model of ${name}: ${e instanceof Error ? e.message : String(e)}`)
    }
    return { id, ...set }
  })

  orca.panels.handle('team.focus', async () => {
    const f = await takeFocus(await knownRepos())
    if (f) await remember(f.repo)
    return f
  })

  orca.panels.handle('team.open', async () => openPanel(env, 'team'))

  orca.panels.handle('live.pause', async ({ repo, paused }) => {
    await repoArg(repo)
    await setPaused(repo, Boolean(paused))
    return live(env, repo)
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWith(orca, defaultEnv())
}
