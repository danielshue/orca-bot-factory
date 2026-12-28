// The Team view's model of factory/stations.tsv: rows parsed into stations, the checks a row must pass, an edit of
// one station's schedule, model chain, effort or precheck, and the line diff shown before saving. Pure functions:
// core.ts reads and writes the file.

/** Model labels the scheduler knows (tick.sh): `cursor` runs on Cursor (no effort flag; only engines that have it),
 *  `codex` runs on Codex, `omp` on OMP (an Anthropic API key, e.g.
 *  `omp:anthropic/claude-opus-5-5`), every other label on Claude Code. */
export const MODEL_LABELS = ['opus', 'sonnet', 'haiku', 'fable', 'codex', 'omp', 'cursor'] as const
/** Efforts `orca automations create --effort` takes; `-` for a script station. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
/** Where a station works, left to right, then the scheduled jobs beside the line. */
export const STAGES = ['Plan', 'Build', 'Check', 'Ship', 'Ops'] as const
export type Stage = (typeof STAGES)[number]

export type Link = { label: string; model: string }
export type Station = {
  /** 1-based line in the file. */
  line: number
  key: string
  bot: string
  name: string
  chain: Link[]
  /** The chain as written (`fable:claude-fable-5-2,opus:opus`). */
  chainText: string
  effort: string
  cron: string
  grace: string
  precheck: string
  section: string
  task: string
  stage: Stage
  /** The schedule in words. */
  when: string
  /** A script station (`script:-`): no model runs. */
  script: boolean
}

/** The stage a PLAYBOOK section works in. */
export function stageOf(section: string): Stage {
  if (section.startsWith('builder')) return 'Build'
  if (section === 'checker' || section === 'reviewer' || section === 'qa' || section === 'qa-mouse') return 'Check'
  if (section === 'shipper') return 'Ship'
  if (['navigator', 'triage', 'stuck', 'architect', 'designer', 'design-lead'].includes(section)) return 'Plan'
  return 'Ops'
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const p2 = (n: string) => n.padStart(2, '0')

/** A cron schedule in a few words (`every 5 min`, `daily 21:00`, `Fri 18:00`, `hourly at :20, 8–23h`). */
export function cronWords(cron: string): string {
  const f = cron.trim().split(/\s+/)
  if (f.length !== 5) return cron
  const [m, h, dom, mon, dow] = f
  if (dom !== '*' || mon !== '*') return cron
  const day = dow === '*' ? '' : dow.split(',').map((d) => (/^\d$/.test(d) ? DAYS[Number(d) % 7] : d)).join(', ')
  const step = /^\*\/(\d+)$/.exec(m)
  if (step && h === '*') return `every ${step[1]} min` + (day ? `, ${day}` : '')
  if (step) return `every ${step[1]} min, ${h.replace('-', '–')}h` + (day ? `, ${day}` : '')
  if (/^\d+$/.test(m) && h === '*') return `hourly at :${p2(m)}` + (day ? `, ${day}` : '')
  if (/^\d+$/.test(m) && /^\d+-\d+$/.test(h)) return `hourly at :${p2(m)}, ${h.replace('-', '–')}h` + (day ? `, ${day}` : '')
  if (/^\d+$/.test(m) && /^[\d,]+$/.test(h)) {
    const times = h.split(',').map((x) => `${p2(x)}:${p2(m)}`).join(' and ')
    return (day ? `${day} ` : 'daily ') + times
  }
  return cron
}

/** The chain column, or null when it is not `label:model[,label:model…]` with known labels (or exactly `script:-`). */
export function parseChain(text: string): Link[] | null {
  if (text === 'script:-') return [{ label: 'script', model: '-' }]
  const out: Link[] = []
  for (const part of text.split(',')) {
    const i = part.indexOf(':')
    if (i <= 0 || i === part.length - 1) return null
    const label = part.slice(0, i)
    const model = part.slice(i + 1)
    if (!(MODEL_LABELS as readonly string[]).includes(label) || /\s/.test(model)) return null
    out.push({ label, model })
  }
  return out.length ? out : null
}

/** The station rows of a table (comments and blank lines left out). Rows with the wrong column count are skipped. */
export function parseStations(text: string): Station[] {
  const out: Station[] = []
  text.split('\n').forEach((l, i) => {
    if (!l.trim() || l.startsWith('#')) return
    const c = l.split('\t')
    if (c.length !== 10) return
    const [key, bot, name, chainText, effort, cron, grace, precheck, section, task] = c
    out.push({
      line: i + 1, key, bot, name, chainText, effort, cron, grace, precheck, section, task,
      chain: parseChain(chainText) ?? [], stage: stageOf(section), when: cronWords(cron), script: chainText === 'script:-'
    })
  })
  return out
}

/** Problems with one row's chain, effort and bot. `bots` is the team (names, any case); without it the bot is not checked. */
export function rowProblems(c: string[], bots?: readonly string[]): string[] {
  const out: string[] = []
  const [, bot, , chain, effort] = c
  if (bots && !bots.some((b) => b.toLowerCase() === bot.toLowerCase())) out.push(`bot ${bot} is not in the team (bots/team.json)`)
  const links = parseChain(chain)
  if (!links) out.push(`model chain "${chain}" needs label:model pairs separated by commas, labels from ${MODEL_LABELS.join(', ')} (or script:-)`)
  if (chain === 'script:-' ? effort !== '-' : !(EFFORTS as readonly string[]).includes(effort))
    out.push(chain === 'script:-' ? `a script station takes effort -, not ${effort}` : `effort "${effort}" is not one of ${EFFORTS.join(', ')}`)
  return out
}

export type StationEdit = { cron?: string; chain?: string; effort?: string; precheck?: string }

/** The table with one station's schedule, chain, effort or precheck replaced; every other byte kept. */
export function editStation(text: string, key: string, edit: StationEdit): string {
  const lines = text.split('\n')
  const i = lines.findIndex((l) => !l.startsWith('#') && l.split('\t')[0] === key)
  if (i < 0) throw Object.assign(new Error(`no station ${key}`), { code: 'invalid_params' })
  const c = lines[i].split('\t')
  const clean = (v: string | undefined, name: string) => {
    if (v === undefined) return undefined
    const t = v.trim()
    if (!t || /[\t\n\r]/.test(t)) throw Object.assign(new Error(`${name} cannot be empty or hold tabs or line breaks`), { code: 'invalid_params' })
    return t.replace(/ {2,}/g, ' ')
  }
  const cron = clean(edit.cron, 'schedule')
  const chain = clean(edit.chain, 'model chain')?.replace(/\s*,\s*/g, ',')
  const effort = clean(edit.effort, 'effort')
  const precheck = clean(edit.precheck, 'precheck')
  if (cron !== undefined) c[5] = cron
  if (chain !== undefined) c[3] = chain
  if (effort !== undefined) c[4] = effort
  if (precheck !== undefined) c[7] = precheck
  lines[i] = c.join('\t')
  return lines.join('\n')
}

export type DiffLine = { kind: '-' | '+'; line: number; text: string }

/** The lines that differ between two versions of a table that has the same number of lines (an edit never adds one). */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split('\n')
  const b = after.split('\n')
  const out: DiffLine[] = []
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === b[i]) continue
    if (a[i] !== undefined) out.push({ kind: '-', line: i + 1, text: a[i] })
    if (b[i] !== undefined) out.push({ kind: '+', line: i + 1, text: b[i] })
  }
  return out
}

/** A short, stable fingerprint of a file's text, so a save can refuse when the file changed since it was read. */
export function hashText(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0
  return h.toString(16).padStart(8, '0') + ':' + text.length
}

/** The safety limits of config.sh the Team view shows but never edits (only the owner changes them, by hand). */
export const SAFETY_KEYS = ['FACTORY_MAX_ROUNDS', 'FACTORY_PROTECTED_PATHS', 'FACTORY_WIP_PRS', 'FACTORY_WIP_OPUS', 'FACTORY_WIP_SONNET', 'FACTORY_TZ'] as const

/** config.sh as its statements, comments dropped: a value in quotes, parentheses or braces, continued with `\` or fed by a
 *  here-document stays one statement, however many lines it takes. An unclosed one runs to the end. */
function statements(text: string): string[] {
  const out: string[] = []
  const docs: string[] = []
  let now = ''
  let quote = ''
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\\' && quote !== "'") now += c + (text[++i] ?? '')
    else if (quote) {
      now += c
      // `$(…)` inside double quotes has quotes of its own.
      if (c === quote) quote = ''
    } else if (c === '"' || c === "'" || c === '`') now += quote = c
    else if (c === '#' && /(^|[\s;&|(])$/.test(now)) while (i + 1 < text.length && text[i + 1] !== '\n') i++
    else if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<' && text[i - 1] !== '<') {
      const m = /^<<-?[ \t]*\\?(["']?)([\w.-]+)\1/.exec(text.slice(i))
      if (m) docs.push(m[2])
      now += m ? m[0] : c
      i += m ? m[0].length - 1 : 0
    } else if (c !== '\n') {
      depth = Math.max(0, depth + (c === '(' || c === '{' ? 1 : c === ')' || c === '}' ? -1 : 0))
      now += c
    } else {
      // The bodies of here-documents follow the line that names them.
      while (docs.length && i < text.length) {
        const end = text.indexOf('\n', i + 1)
        const l = text.slice(i + 1, end < 0 ? text.length : end)
        now += '\n' + l
        i = end < 0 ? text.length : end
        if (l.trim() === docs[0]) docs.shift()
      }
      if (depth) now += '\n'
      else {
        out.push(now.trim())
        now = ''
      }
    }
  }
  out.push(now.trim())
  return out.filter(Boolean)
}

/** The statements of config.sh that set or unset a key, in order, each with all its lines. */
export function settingLines(text: string, key: string): string[] {
  const sets = new RegExp(`(^|[^\\w$])${key}\\+?=|\\$\\{${key}:?=|\\b(unset|read|mapfile|printf\\s+-v)\\b[\\s\\S]*\\b${key}\\b`)
  return statements(text).filter((s) => sets.test(s))
}

/** The value the shell ends up with for the keys asked: the last assignment wins, `export KEY=` included, and
 *  `KEY="${KEY:-value}"` keeps a value set above it. */
export function configValues(text: string, keys: readonly string[]): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = []
  for (const k of keys) {
    const assign = new RegExp(`(?:^|[;&|({]|\\bthen\\b|\\bdo\\b|\\belse\\b|\\b(?:export|readonly|declare|typeset|local)\\b[^;&|]*?\\s)\\s*${k}=("[^"]*"|'[^']*'|[^\\s;&|)}]*)|\\$\\{(${k}:?=[^}]*)\\}`, 'g')
    let value: string | undefined
    for (const l of settingLines(text, k))
      for (const m of l.replace(/\\\n/g, '').matchAll(assign)) {
        const v = m[2] ? `\${${m[2]}}` : m[1].replace(/^(["'])([\s\S]*)\1$/, '$2')
        const d = /^\$\{([A-Za-z_]\w*):?[-=]([\s\S]*)\}$/.exec(v)
        value = !d ? v : d[1] === k && value ? value : d[2]
      }
    if (value !== undefined) out.push({ key: k, value })
  }
  return out
}

// ---------- the editable board: columns, bots and whole-table edits ----------

/** A column of the Team board (a stage of the workflow). `id` stays when the column is renamed. */
export type Column = { id: string; name: string; note: string; color: string }
export type BoardBot = { name: string; folder: string; role: string; purpose: string }
/** What a bot does, for beside its name: its purpose without a leading `Builder:` that only repeats the role. */
export function jobOf(b: Pick<BoardBot, 'role' | 'purpose'>): string {
  const t = b.purpose.trim().replace(/^[^:.]{1,40}:\s*/, '')
  return t.charAt(0).toUpperCase() + t.slice(1)
}
/** factory/team.json: the team of this repository, the board's columns and which column each station sits in. */
export type Board = { bots: BoardBot[]; columns: Column[]; place: Record<string, string> }

export const COLORS = ['vio', 'blu', 'yel', 'grn', 'tea', 'org', 'pnk', 'red'] as const
export const DEFAULT_COLUMNS: Column[] = [
  { id: 'plan', name: 'Plan', note: 'shape issues', color: 'vio' },
  { id: 'build', name: 'Build', note: 'ready → PR', color: 'blu' },
  { id: 'check', name: 'Check', note: 'one check per PR', color: 'yel' },
  { id: 'ship', name: 'Ship', note: 'merge · release', color: 'grn' },
  { id: 'ops', name: 'Ops', note: 'scheduled jobs', color: 'tea' }
]

/** The column a station sits in: its place in team.json, else the column of its section's stage, else the first. */
export function columnOf(board: Pick<Board, 'columns' | 'place'>, key: string, section: string): string {
  const ids = board.columns.map((c) => c.id)
  const p = board.place[key]
  if (p && ids.includes(p)) return p
  const s = stageOf(section).toLowerCase()
  return ids.includes(s) ? s : ids[0] ?? ''
}

/** A folder name for a bot (`Big Head` → `big-head`). */
export const slug = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'bot'

/** Problems with a board: names and ids present and unique, colors known, places pointing at columns. */
export function boardProblems(b: Board): string[] {
  const out: string[] = []
  if (!Array.isArray(b.bots) || !Array.isArray(b.columns) || !b.place || typeof b.place !== 'object') return ['team.json needs bots, columns and place']
  const seen = new Set<string>()
  for (const x of b.bots) {
    const n = String(x.name ?? '').trim()
    if (!n) out.push('a bot needs a name')
    else if (/[\t\n\r]/.test(n)) out.push(`bot name "${n}" cannot hold tabs or line breaks`)
    else if (seen.has(n.toLowerCase())) out.push(`bot ${n} is in the team twice`)
    seen.add(n.toLowerCase())
  }
  if (!b.columns.length) out.push('the board needs at least one column')
  const ids = new Set<string>()
  for (const c of b.columns) {
    if (!c.id || !/^[a-z0-9-]+$/.test(c.id)) out.push(`column id "${c.id}" needs lowercase letters, digits or -`)
    else if (ids.has(c.id)) out.push(`column id ${c.id} is used twice`)
    ids.add(c.id)
    if (!String(c.name ?? '').trim()) out.push(`column ${c.id} needs a name`)
    if (!(COLORS as readonly string[]).includes(c.color)) out.push(`column ${c.id}: color ${c.color} is not one of ${COLORS.join(', ')}`)
  }
  for (const [k, v] of Object.entries(b.place)) if (!ids.has(v)) out.push(`station ${k} is placed in column ${v}, which the board does not have`)
  return out
}

/** One station row as the editor sends it: every column of the table, and `orig`, its key when it was read (none for a new one). */
export type RowEdit = { orig?: string; key: string; bot: string; name: string; chain: string; effort: string; cron: string; grace: string; precheck: string; section: string; task: string }
const FIELDS = ['key', 'bot', 'name', 'chain', 'effort', 'cron', 'grace', 'precheck', 'section', 'task'] as const

/** The table with the editor's rows: comments stay where they are, each kept row replaces its old line in place, a row
 *  left out is removed, new rows are added after the last station. Throws on a cell with a tab or a line break. */
export function writeTable(before: string, rows: RowEdit[]): string {
  const cell = (r: RowEdit, f: (typeof FIELDS)[number]) => {
    const v = String(r[f] ?? '').trim().replace(/ {2,}/g, ' ')
    if (/[\t\n\r]/.test(v)) throw Object.assign(new Error(`${f} of ${r.key || 'a new station'} cannot hold tabs or line breaks`), { code: 'invalid_params' })
    return v || '-'
  }
  const line = (r: RowEdit) => FIELDS.map((f) => (f === 'chain' ? cell(r, f).replace(/\s*,\s*/g, ',') : cell(r, f))).join('\t')
  const byOrig = new Map(rows.filter((r) => r.orig).map((r) => [r.orig as string, r]))
  const lines = before.split('\n')
  const trail = lines.length && lines[lines.length - 1] === '' ? (lines.pop(), true) : false
  const out: string[] = []
  let last = -1
  for (const l of lines) {
    if (!l.trim() || l.startsWith('#')) { out.push(l); continue }
    const r = byOrig.get(l.split('\t')[0])
    if (!r) continue
    // An untouched row keeps its bytes; a changed one is written again from its cells.
    const c = l.split('\t')
    const was = c.length === 10 ? (Object.fromEntries(FIELDS.map((f, k) => [f, c[k]])) as RowEdit) : null
    out.push(was && FIELDS.every((f) => cell(was, f) === cell(r, f)) ? l : line(r))
    last = out.length - 1
  }
  const fresh = rows.filter((r) => !r.orig || !lines.some((l) => !l.startsWith('#') && l.split('\t')[0] === r.orig)).map(line)
  out.splice(last < 0 ? out.length : last + 1, 0, ...fresh)
  return out.join('\n') + (trail ? '\n' : '')
}

/** A line diff of any two texts (longest common subsequence); `line` is the line number in the new text for `+`, the old for `-`. */
export function textDiff(before: string, after: string): DiffLine[] {
  const a = before.split('\n'), b = after.split('\n')
  const n = a.length, m = b.length
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  const out: DiffLine[] = []
  let i = 0, j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { i++; j++ }
    else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) { out.push({ kind: '-', line: i + 1, text: a[i] }); i++ }
    else { out.push({ kind: '+', line: j + 1, text: b[j] }); j++ }
  }
  return out
}
