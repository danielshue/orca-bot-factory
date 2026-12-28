// The panel <-> worker contract, declared once: plugin/panel.tsx and plugin/worker.ts both read it.
import type { BotState, ChatModel, Check, Editable, Job, JobKind, Live, RepoInfo, StationChange, TeamChange, TeamView } from './core'
import type { Board, RowEdit, StationEdit } from './team'
export {}

export type Overview = {
  repo: RepoInfo | null
  lines: string[]
  bots: BotState[]
  live: Live | null
  jobs: Job[]
  /** This plugin's version, whether the repository runs an older one, and whether it updates by itself. */
  update: { version: string; ready: boolean; auto: boolean }
}

declare module 'orca' {
  interface PluginRequests {
    /** Repositories Orca knows, to pick from. */
    'repos.list': { output: { repos: { name: string; path: string }[] } }
    /** Everything the panel shows for one repository (or none yet). */
    'overview.get': { input: { repo: string }; output: Overview }
    'checks.get': { output: { checks: Check[] } }
    'file.get': { input: { repo: string; name: Editable }; output: { text: string | null } }
    'file.save': { input: { repo: string; name: Editable; text: string }; output: { ok: boolean; problems: string[] } }
    /** Whether this repository's factory follows the plugin: an update of the plugin then updates it too. */
    'update.auto': { input: { repo: string; on: boolean }; output: { auto: boolean } }
    /** Starts install.sh, update.sh, the tests, setup-github.sh or setup-bots.sh; progress comes as `job.changed`. */
    'job.start': { input: { repo: string; kind: JobKind; line?: string }; output: Job }
    'bots.prompt': { output: { prompt: string } }
    'bots.applySouls': { output: { applied: string[]; skipped: string[] } }
    'live.pause': { input: { repo: string; paused: boolean }; output: Live }
    /** The Team view: every bot with its stations, by stage, and the safety limits (read-only). `repo` defaults to
     *  the repository last chosen in either panel. */
    'team.get': { input: { repo?: string }; output: TeamView | null }
    /** One station's new schedule, model chain, effort or precheck: the diff and problems, written only with `apply`. */
    'team.station': { input: { repo: string; key: string; edit: StationEdit; hash: string; apply?: boolean }; output: StationChange }
    /** The whole board: every station row (added, removed, changed), the team and the columns. Checks and diffs it; with
     *  `apply` writes factory/stations.tsv and factory/team.json and hands the table to the running scheduler at once. */
    'team.save': { input: { repo: string; rows: RowEdit[]; board: Board; hash: string; boardHash: string; apply?: boolean }; output: TeamChange }
    /** The model and effort one bot's chats use, set in Orca at once (`orca bot set`). Stations keep their own. */
    'bot.setModel': { input: { name: string; model: string; effort: string }; output: ChatModel & { id: string } }
    /** What this panel last set, by bot id. Orca has no command that reads a bot's current model. */
    'bot.models': { output: Record<string, ChatModel> }
    /** A "show this bot" another plugin left for the Team view (Bot Metrics' canvas), taken once. */
    'team.focus': { output: { repo: string; bot: string | null } | null }
    /** The picture uploaded for one bot in Orca, when there is one. */
    'bot.avatar': { input: { name: string }; output: { avatar: string | null } }
    /** Shows the Team panel (from the setup panel's button). */
    'team.open': { output: { opened: boolean; detail: string } }
  }
  interface PluginPanelEvents {
    'job.changed': Job
  }
}
