// The Bot Factory panel: six steps from an empty repository to a running bot team.
// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom, Badge, Button, Callout, Card, CodeView, Heading, KeyValue, plugin, read, Row, Select, set, Stack, Switch, Tab, Table, Tabs,
  Text, Textarea, type PanelContext
} from 'orca'
import type { BotState, Check, Editable, Job, JobKind } from './core'
import type { Overview } from './protocol'
import type { Source } from './repo'

const repo = atom('repo', '', { persist: 'plugin' })
const line = atom('line', 'dev', { persist: 'plugin' })
const repos = atom<{ name: string; path: string }[]>([])
const view = atom<Overview | null>(null)
const machine = atom<Check[] | null>(null)
const tab = atom<Editable>('config.sh')
const text = atom<string | null>(null)
const dirty = atom(false)
const problems = atom<string[]>([])
const saved = atom('')
const hash = atom('')
const from = atom('')
const prompt = atom('')
const souls = atom('')
const error = atom('')
const busy = atom(false)
const teamNote = atom('')

async function call<T>(f: () => Promise<T>): Promise<T | null> {
  set(error, '')
  try {
    return await f()
  } catch (e) {
    set(error, e instanceof Error ? e.message : String(e))
    return null
  }
}

async function refresh(): Promise<void> {
  const r = read(repo)
  const o = await call(() => plugin.request('overview.get', { repo: r }))
  if (o) set(view, o)
}

async function loadFile(name: Editable): Promise<void> {
  set(tab, name)
  set(problems, [])
  set(saved, '')
  const r = read(repo)
  if (!r || !read(view)?.repo?.installed) return set(text, null)
  const f = await call(() => plugin.request('file.get', { repo: r, name }))
  set(text, f?.text ?? null)
  set(hash, f?.hash ?? '')
  set(from, f ? sourceWords(f.source) : '')
  set(dirty, false)
}

async function choose(path: string): Promise<void> {
  set(repo, path)
  set(prompt, '')
  set(souls, '')
  await refresh()
  await loadFile(read(tab))
}

async function start(kind: JobKind): Promise<void> {
  set(busy, true)
  await call(() => plugin.request('job.start', { repo: read(repo), kind, line: read(line) }))
  set(busy, false)
  await refresh()
}

async function save(): Promise<void> {
  set(saved, '')
  set(busy, true)
  let r = await call(() => plugin.request('file.save', { repo: read(repo), name: read(tab), text: read(text) ?? '', hash: read(hash) }))
  while (r?.running) {
    const id = r.running
    set(saved, 'Saving: the repository\'s checks are running…')
    await new Promise((done) => setTimeout(done, 3000))
    const s = await call(() => plugin.request('save.status', { id }))
    if (!s) r = undefined
    else if (s.done) r = s.result
  }
  set(busy, false)
  set(saved, '')
  if (!r) return
  set(problems, r.problems)
  if (!r.ok) return
  set(dirty, false)
  set(hash, r.hash ?? '')
  set(saved, r.note ?? 'Saved.')
}

function sourceWords(s: Source): string {
  if (s.blocked) return `Cannot save: ${s.blocked}`
  if (s.kind === 'checkout') return `factory/ is not on origin/${s.base} yet: this is your checkout's copy.`
  return s.pending ? `From origin/${s.base} with ${s.pending.number ? `the open pull request #${s.pending.number}` : `the pushed branch ${s.pending.branch}, which has no pull request yet`} (${s.pending.url}). Save adds to it.` : `From origin/${s.base}. Save opens a pull request; it applies after you merge it.`
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('job.changed', (j) => {
      const v = read(view)
      if (!v || j.repo !== read(repo)) return
      set(view, { ...v, jobs: [...v.jobs.filter((x) => x.id !== j.id), j] })
      if (j.done) void refresh().then(() => (j.kind === 'install' ? loadFile(read(tab)) : undefined))
    })
  )
  void plugin.request('repos.list').then((r) => set(repos, r.repos))
  void plugin.request('checks.get').then((r) => set(machine, r.checks))
  void refresh().then(() => loadFile(read(tab)))
}

function lastJob(kind: JobKind): Job | undefined {
  return read(view)?.jobs.filter((j) => j.kind === kind).slice(-1)[0]
}

function JobOut({ kind }: { kind: JobKind }) {
  const j = lastJob(kind)
  if (!j) return null
  return (
    <Stack gap="xs">
      <Row gap="xs">
        <Badge tone={!j.done ? 'accent' : j.code === 0 ? 'success' : 'danger'}>{!j.done ? 'running' : j.code === 0 ? 'done' : `failed (${j.code})`}</Badge>
      </Row>
      <CodeView code={j.out} language="shell" maxHeight="sm" wrap label={`${kind} output`} />
    </Stack>
  )
}

function Step({ n, title, state, children }: { n: number; title: string; state: 'done' | 'todo' | 'blocked' | 'warn'; children?: unknown }) {
  const tone = state === 'done' ? 'success' : state === 'warn' ? 'warning' : state === 'blocked' ? 'neutral' : 'accent'
  const word = state === 'done' ? 'done' : state === 'warn' ? 'check' : state === 'blocked' ? 'waiting' : 'to do'
  return (
    <Card>
      <Stack gap="sm">
        <Row justify="between">
          <Heading level={3}>{`${n}. ${title}`}</Heading>
          <Badge tone={tone}>{word}</Badge>
        </Row>
        {children as never}
      </Stack>
    </Card>
  )
}

function Machine() {
  const list = read(machine)
  const need = list?.filter((c) => !c.ok && !c.optional) ?? []
  return (
    <Step n={1} title="This machine" state={!list ? 'todo' : need.length ? 'warn' : 'done'}>
      {list ? (
        <KeyValue items={list.map((c) => ({ label: c.label + (c.optional ? ' (optional)' : ''), value: c.ok ? c.detail : `${c.detail}${c.fix ? ' — ' + c.fix : ''}`, tone: c.ok ? 'success' : c.optional ? 'neutral' : 'danger' }))} />
      ) : (
        <Text muted>Checking…</Text>
      )}
      <Row>
        <Button variant="ghost" size="sm" icon="refresh" onPress={() => plugin.request('checks.get').then((r) => set(machine, r.checks))}>Check again</Button>
      </Row>
    </Step>
  )
}

function Install() {
  const v = read(view)
  const info = v?.repo
  const ready = Boolean(info?.ok)
  // On origin/<base> already: Update changes what runs. Before that, install.sh only fills the checkout.
  const onBase = info?.running !== null && info?.running !== undefined
  return (
    <Step n={2} title="Install into the repository" state={!ready ? 'blocked' : info?.installed ? (info.missing.length ? 'warn' : 'done') : 'todo'}>
      {info?.problem ? <Callout tone="warning">{info.problem}</Callout> : null}
      {info?.ok ? (
        <KeyValue items={[
          { label: 'GitHub', value: info.slug, code: true },
          { label: 'Base branch', value: info.base ?? 'unknown (no origin/HEAD)' },
          { label: 'Factory', value: info.installed ? (info.installed.managed ? `engine ${info.installed.engine}, line ${info.installed.line}` : `its own factory/ (line ${info.installed.line})`) : 'not installed', tone: info.installed ? 'success' : 'neutral' }
        ]} />
      ) : null}
      {info?.installed && !info.installed.managed ? (
        <Callout tone="neutral" title="Kept as it is">This repository has its own factory/, not one Bot Factory installed, so the panel never overwrites it. The other steps still work.</Callout>
      ) : null}
      {info?.missing.length ? (
        <Callout tone="warning" title="The dev line also needs">
          {info.missing.join(', ')}: a build-and-test script the gate runs, the notes every bot reads first, and the issue template.
        </Callout>
      ) : null}
      {v?.update.ready ? (
        <Callout tone="accent" title={`Version ${v.update.version} is ready`}>
          {`This repository runs ${info?.running || 'an earlier version'}. Update pushes one commit to origin/${info?.base ?? 'main'} that touches only factory/, and the bots use it within 5 minutes.`}
        </Callout>
      ) : null}
      <Row gap="sm" align="end">
        <Select label="Line" value={read(line)} options={(v?.lines ?? ['dev']).map((l) => ({ value: l, label: l }))} onChange={(x) => set(line, x)} />
        <Button icon="download" disabled={!ready || read(busy) || (info?.installed ? !info.installed.managed : false)} onPress={() => start(onBase ? 'update' : 'install')}>{info?.installed ? 'Update' : 'Install'}</Button>
      </Row>
      <Text muted size="xs">Copies the engine and the line into factory/. Your config.sh and edited line files are kept on update.</Text>
      {onBase ? (
        <Switch label={`Update this repository by itself after a plugin update (pushes to origin/${info?.base ?? 'main'})`} checked={v?.update.auto ?? false} onChange={async (on) => {
          const r = await call(() => plugin.request('update.auto', { repo: read(repo), on }))
          const now = read(view)
          if (r && now) set(view, { ...now, update: { ...now.update, auto: r.auto } })
        }} />
      ) : null}
      <JobOut kind={onBase ? 'update' : 'install'} />
    </Step>
  )
}

function Configure() {
  const v = read(view)
  const installed = Boolean(v?.repo?.installed)
  const t = read(text)
  const tests = lastJob('tests')
  return (
    <Step n={3} title="Configure and test" state={!installed ? 'blocked' : tests?.done && tests.code === 0 ? 'done' : 'todo'}>
      {installed ? (
        <Stack gap="sm">
          <Tabs label="File" value={read(tab)} onChange={(x) => loadFile(x as Editable)}>
            <Tab value="config.sh" label="config.sh" />
            <Tab value="stations.tsv" label="stations.tsv" />
          </Tabs>
          <Textarea label={`${read(tab)} contents`} labelHidden rows={14} value={t ?? ''} onChange={(x) => (set(text, x), set(dirty, true), set(saved, ''))} />
          {read(problems).length ? <Callout tone="danger" title="Not saved">{read(problems).join('\n')}</Callout> : null}
          <Row gap="sm">
            <Button size="sm" icon="check" disabled={!read(dirty) || read(busy)} onPress={save}>Save</Button>
            <Button size="sm" variant="outline" icon="play" disabled={read(busy) || read(dirty)} onPress={() => start('tests')}>Run tests</Button>
          </Row>
          {read(saved) ? <Text tone="success" size="sm">{read(saved)}</Text> : null}
          {read(from) ? <Text muted size="xs">{read(from)}</Text> : null}
          <Text muted size="xs">
            config.sh: time zone, chat language, shared build folder. stations.tsv: one row per station, tab separated: which bot, which models in order, the schedule. Without Codex, remove the codex: models. Run tests runs your checkout.
          </Text>
          <JobOut kind="tests" />
        </Stack>
      ) : (
        <Text muted>Install first.</Text>
      )}
    </Step>
  )
}

function soulWord(b: BotState): string {
  if (b.on) return b.here ? `here and on ${b.on}` : `on ${b.on}`
  if (!b.here) return 'not in Orca'
  return b.soul === 'factory' ? 'factory soul' : 'needs soul'
}

function Bots() {
  const v = read(view)
  const bots = v?.bots ?? []
  const missing = bots.filter((b) => !b.here && !b.on)
  const lead = bots.find((b) => b.coordinator)
  const noSoul = bots.filter((b) => b.home && b.soul !== 'factory')
  return (
    <Step n={4} title="The bot team" state={!missing.length && !noSoul.length && bots.length ? 'done' : 'todo'}>
      <Table
        label="Bots"
        maxHeight="md"
        columns={[
          { key: 'name', label: 'Bot', width: 'sm' },
          { key: 'role', label: 'Job' },
          { key: 'state', label: 'State', width: 'sm' },
          { key: 'stations', label: 'Stations' }
        ]}
        rows={bots.map((b) => ({ key: b.name, cells: { name: b.coordinator ? `${b.name} (coordinator)` : b.name, role: [b.role, b.job].filter(Boolean).join(': '), state: soulWord(b), stations: b.stations.join(', ') || '-' } }))}
      />
      {lead ? <Text size="sm">{`You only need to talk to ${lead.name}, the coordinator, who gets the work to the other bots. Open any other bot's chat to check its work or ask for a change.`}</Text> : null}
      {missing.length ? (
        <Stack gap="xs">
          <Text size="sm">
            Orca lets only you create bots. Copy this into any bot's chat: it offers {missing.length} card{missing.length > 1 ? 's' : ''}, and you press Create bot on each.
          </Text>
          <Row>
            <Button size="sm" variant="outline" icon="bot" onPress={() => call(() => plugin.request('bots.prompt')).then((r) => r && set(prompt, r.prompt))}>Show the prompt</Button>
          </Row>
          {read(prompt) ? <CodeView code={read(prompt)} language="text" wrap maxHeight="md" label="Prompt for a bot chat" /> : null}
        </Stack>
      ) : null}
      <Row gap="sm">
        <Button size="sm" icon="file-text" disabled={!noSoul.length} onPress={async () => {
          const r = await call(() => plugin.request('bots.applySouls'))
          if (r) set(souls, r.applied.length ? `Wrote the factory soul for ${r.applied.join(', ')} (old ones kept as SOUL.orig.md).` : 'Nothing to change.')
          await refresh()
        }}>Apply souls</Button>
        <Button size="sm" variant="ghost" icon="refresh" onPress={refresh}>I created them</Button>
        <Button size="sm" variant="outline" icon="blocks" disabled={!v?.repo?.installed} onPress={async () => {
          const r = await call(() => plugin.request('team.open'))
          set(teamNote, r && !r.opened ? r.detail : '')
        }}>Open the Team view</Button>
      </Row>
      {read(souls) ? <Text size="sm" tone="success">{read(souls)}</Text> : null}
      {read(teamNote) ? <Text size="sm" tone="warning">{read(teamNote)}</Text> : null}
      <Text muted size="xs">The Team view shows every bot by stage, with each station's schedule and models, and changes one station at a time after showing the diff.</Text>
    </Step>
  )
}

function GitHub() {
  const v = read(view)
  const installed = Boolean(v?.repo?.installed)
  const j = lastJob('github')
  return (
    <Step n={5} title="GitHub labels and board" state={!installed ? 'blocked' : j?.done && j.code === 0 ? 'done' : 'todo'}>
      <Text size="sm">Creates the factory:* labels, and for the dev line the project board and the pinned digest issue. Needs gh with the project scope.</Text>
      <Row>
        <Button size="sm" icon="globe" disabled={!installed || read(busy)} onPress={() => start('github')}>Set up GitHub</Button>
      </Row>
      <JobOut kind="github" />
    </Step>
  )
}

function GoLive() {
  const v = read(view)
  const info = v?.repo
  const lv = v?.live
  const installed = Boolean(info?.installed)
  const needPush = Boolean(info?.uncommitted || info?.notPushed)
  const on = Boolean(lv?.automation && lv.enabled)
  const away = v?.away
  return (
    <Step n={6} title="Go live" state={!installed ? 'blocked' : on && !lv?.paused ? 'done' : needPush ? 'warn' : 'todo'}>
      {installed && needPush ? (
        <Stack gap="xs">
          <Text size="sm">Station runs work from origin/{info?.base ?? 'main'}, so commit and push factory/ first:</Text>
          <CodeView code={`git -C ${info?.path} add factory\ngit -C ${info?.path} commit -m "Add the bot factory"\ngit -C ${info?.path} push`} language="shell" label="Commit and push" />
        </Stack>
      ) : null}
      {lv ? (
        <KeyValue items={[
          { label: 'Scheduler', value: lv.automation ? (lv.enabled ? 'on' : 'turned off in Orca') : 'not created', tone: on ? 'success' : 'neutral' },
          { label: 'Paused', value: lv.paused ? 'yes' : 'no', tone: lv.paused ? 'warning' : 'neutral' },
          { label: 'Last tick', value: lv.lastTick ?? '-' }
        ]} />
      ) : null}
      {away ? (
        <Callout tone="warning" title={away.unlisted ? "Orca's bot list could not be read" : away.unreachable ? `Could not reach ${away.on}` : `The factory's bots are on ${away.on}`}>
          {away.unlisted ? `Where the factory's bots live is not known (orca bot list), so a scheduler here could be a second one. Go live once Orca answers.` : away.unreachable ? `A bot that seems missing may live there. Go live once it answers.` : away.block ? `Go live in that Orca: a scheduler here would be a second one.` : `Some of them live there. Go live on one machine only.`}
        </Callout>
      ) : null}
      <Row gap="sm">
        <Button icon="rocket" disabled={!installed || needPush || read(busy) || Boolean(away?.block)} onPress={() => start('golive')}>{lv?.automation ? 'Set up again' : 'Go live'}</Button>
        {lv?.automation ? (
          <Button variant="outline" icon={lv.paused ? 'play' : 'pause'} onPress={async () => {
            const r = await call(() => plugin.request('live.pause', { repo: read(repo), paused: !lv.paused }))
            if (r && read(view)) set(view, { ...read(view)!, live: r })
          }}>{lv.paused ? 'Resume' : 'Pause'}</Button>
        ) : null}
      </Row>
      <Text muted size="xs">Creates one Orca automation, "{info?.name ?? 'repo'} · Nhịp", on Laurie, every 5 minutes. It starts each station's run when there is work, and costs no tokens when there is none.</Text>
      <JobOut kind="golive" />
    </Step>
  )
}

export default function Panel() {
  const list = read(repos)
  const current = read(repo)
  const options = [...list.map((r) => ({ value: r.path, label: r.name })), ...(current && !list.some((r) => r.path === current) ? [{ value: current, label: current }] : [])]
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Bot Factory</Heading>
        <Button variant="ghost" size="sm" icon="refresh" onPress={refresh}>Refresh</Button>
      </Row>
      <Select label="Repository" placeholder="Choose a repository Orca knows" value={current || undefined} options={options} onChange={choose} />
      {read(error) ? <Callout tone="danger" title="That did not work">{read(error)}</Callout> : null}
      <Machine />
      <Install />
      <Configure />
      <Bots />
      <GitHub />
      <GoLive />
      <Text muted size="xs">Runs this repository's scripts on this machine as you. Nothing is created in Orca or on GitHub until you press a button.</Text>
    </Stack>
  )
}
