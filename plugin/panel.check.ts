// What `orca plugin check` renders: the panel with no repository yet, and for an installed repo
// whose factory/ is not pushed yet, with stand-in worker answers.
import { defineCheck } from 'orca/testing'

const team = ['Monica', 'Richard', 'Gavin', 'Erlich', 'Dinesh', 'Gilfoyle', 'Big Head', 'Laurie', 'Jared']
const bots = team.map((name, i) => ({
  name, folder: name.toLowerCase(), role: name, purpose: 'p', job: 'What this bot does.', coordinator: i === 0, here: Boolean(i % 3), on: '', home: i % 3 ? `/h/${name}` : null, id: i % 3 ? name.toLowerCase() : null, agent: i % 3 ? 'claude' : null,
  soul: (i % 3 ? (i % 2 ? 'factory' : 'other') : 'none') as 'factory' | 'other' | 'none', stations: i === 4 ? ['build-opus', 'build-sonnet'] : []
}))
const checks = [
  { id: 'gh', label: 'GitHub CLI', ok: true, detail: 'gh version 2.63.0' },
  { id: 'gh-auth', label: 'GitHub sign-in', ok: true, detail: 'signed in' },
  { id: 'jq', label: 'jq', ok: true, detail: 'jq-1.7.1' },
  { id: 'codex', label: 'Codex', ok: false, detail: 'not found (remove codex: models from stations.tsv)', optional: true }
]
const repo = { path: '/Users/you/code/app', ok: true, name: 'app', slug: 'you/app', base: 'main', installed: { engine: 'e83a181', line: 'dev', managed: true }, running: null as string | null, missing: ['tools/dev/verify.sh'], uncommitted: true, notPushed: true }
const update = { version: '0.6.0', ready: false, auto: false }
const live = { automation: 'a1', enabled: true, paused: false, lastTick: '2026-12-22 13:40 UTC' }

export default defineCheck({
  empty: {
    requests: {
      'repos.list': () => ({ repos: [{ name: 'app', path: repo.path }] }),
      'checks.get': () => ({ checks }),
      'overview.get': () => ({ repo: null, lines: ['dev'], bots, away: null, live: null, jobs: [], update })
    }
  },
  installed: {
    storage: {},
    requests: {
      'repos.list': () => ({ repos: [{ name: 'app', path: repo.path }] }),
      'checks.get': () => ({ checks }),
      'overview.get': () => ({ repo, lines: ['dev'], bots, live: { automation: null, enabled: false, paused: false, lastTick: null }, jobs: [], away: { on: 'orca-serve-01', block: true, unreachable: false }, update }),
      'file.get': () => ({ text: 'FACTORY_REPO="you/app"\nFACTORY_TZ="Asia/Ho_Chi_Minh"\nFACTORY_CHAT_LANGUAGE="English"\n', source: { kind: 'repo', rev: 'r', baseSha: 'r', base: 'main', slug: 'you/app', pending: null, ignored: [], blocked: '' }, hash: 'h' })
    }
  },
  'update ready': {
    storage: {},
    requests: {
      'repos.list': () => ({ repos: [{ name: 'app', path: repo.path }] }),
      'checks.get': () => ({ checks }),
      'overview.get': () => ({ repo: { ...repo, running: '0.5.0', missing: [], uncommitted: false, notPushed: false }, lines: ['dev'], bots, away: null, live, jobs: [], update: { ...update, ready: true } }),
      'file.get': () => ({ text: 'FACTORY_REPO="you/app"\n', source: { kind: 'repo', rev: 'r', baseSha: 'r', base: 'main', slug: 'you/app', pending: null, ignored: [], blocked: '' }, hash: 'h' })
    }
  }
})
