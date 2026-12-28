---
name: orca-bot-factory
description: Set up, run and fix an Orca Bot Factory, a team of Orca bots that works a GitHub repository through a pipeline of stations (build, check, ship, release) on one scheduler. Use it to install the factory into a repo, add or change a station, pause or resume the team, find out why nothing runs, or start a new line (for example a marketing line).
---

# Orca Bot Factory

A factory has two parts, installed into a repository as `factory/`:

- **The engine** (shared by every line): Nhịp, one Orca automation every 5 minutes whose precheck
  (`.git/factory/bin/nhip.sh`) runs `tick.sh` from the newest base branch, reads `factory/stations.tsv` and
  dispatches each station's run. It also handles leases (one run per station at a time), model fallback when a
  model or the whole Claude account hits its limit, script stations that run no model (chain `script:-`),
  prechecks that spend no model tokens when there is no work, run worktrees with a shared build pool, cleanup and
  the disk sweep, the run log, the artifact store, `solo.sh`, `squeeze.sh` (Haiku shortens long output), and
  `brief.sh`, which prints only what a station needs to read.
- **A line**: the process for one kind of work. `dev` is the lean flow: design (with a size) → owner approves
  (`design:ok`) → ready → building → check (one per PR, depth by size) → approved → ship → release per milestone.
  A line is its `PLAYBOOK.md`, `stations.tsv`, `config.sh`, `roles/`, `brief.tsv`, `RUN-line.md` and its own scripts.

Source: https://github.com/ngoclinh93qt/orca-bot-factory (`engine/`, `lines/<name>/`, `bots/`, `install.sh`).
The `orca` command ships inside the app: `/Applications/Orca.app/Contents/Resources/bin/orca` if it is not on `PATH`.

## Install into a repository

1. Get the source: `git clone https://github.com/ngoclinh93qt/orca-bot-factory ~/orca-bot-factory`, or
   `git -C ~/orca-bot-factory pull` if it is already there.
2. `~/orca-bot-factory/install.sh --line dev <repo>`. It fills `FACTORY_REPO`, `FACTORY_OWNER`, `FACTORY_BASE` and
   `FACTORY_MAIN_CHECKOUT` in a new `factory/config.sh`.
3. Go through `factory/config.sh` with the owner. Ask about `FACTORY_TZ` (the time zone of the schedule),
   `FACTORY_CHAT_LANGUAGE`, and, for dev, `FACTORY_SHARED_TARGET`: `target` for Rust, empty otherwise.
4. Go through `factory/stations.tsv` with the owner: which bot runs each station, which models (the `chain`
   column, `label:model` in order of preference), and the hours. Remove the `codex:` entries if Codex is not
   signed in. Remove the stations they do not want.
5. Dev line only: the repo needs `tools/dev/verify.sh` (build and test, non-zero on failure; `gate.sh` runs it
   instead of CI), an `AGENTS.md` at the root, and `.github/ISSUE_TEMPLATE/factory.md`.
6. Run the tests: `for t in factory/tests/*-test.sh; do bash "$t" >/dev/null || echo "FAILED $t"; done`.
7. `gh auth refresh -s project && factory/bin/setup-github.sh`.
8. Bots: every bot named in `stations.tsv` must exist in Orca (`orca bot list`). The owner makes missing ones
   in Orca, which defines a bot: never write a bot's `SOUL.md` or other files (`~/orca-bot-factory/bots/<name>/SOUL.md`
   is a soul the owner may start from). `bots/claude-settings.json` is the template
   for each Claude bot's `<bot home>/.claude/settings.json` (fewer plugins and tools loaded into every call).
   Never press Create or approve anything for the owner.
9. Commit `factory/` to the base branch and push. Station runs work in fresh worktrees of `origin/<base>`.
10. `factory/bin/setup-bots.sh`, then `orca automations list` shows `<project> · Nhịp` and `Watch: <project> Nhịp switched off`.

Update later with `update.sh <repo>`: it commits the new version of `factory/` to `origin/<base>` (a pull request when the push
is refused) and refreshes the scheduler. It keeps `config.sh` and every line file the owner edited, and names them.

## Change a station

Edit the station's row in `factory/stations.tsv`. The columns are separated by tabs:
`key bot name chain effort cron grace precheck section task`.

- `precheck` is a script in `factory/bin`. Exit 0 means there is work. `solo.sh <other key> <precheck…>` keeps two
  stations from running at once (the dev line's `check` and `check-small` share one QA guest).
- `chain` `script:-` runs no model: the tick starts the `factory/bin` script named in `task` (dev: `ship`, `digest`).
- Dev line models: builds on Opus (`size:large`, effort medium) and Sonnet (`size:chore|small`); `check` on
  `fable:claude-fable-5-2,codex:gpt-6.3-astra,opus:opus`, `check-small` on `sonnet:sonnet,opus:opus`.
- `section` picks the role notes and the `brief.tsv` row.

Commit the change, then rerun `factory/bin/setup-bots.sh`. A new section also needs a row in
`factory/brief.tsv` and a `## <Section>` in `PLAYBOOK.md`.

## Pause, resume, see what happened

- **Pause:** `touch "$(git rev-parse --git-common-dir)/factory/nhip/paused"`. **Resume:** delete that file.
- **Runs:** `$(git rev-parse --git-common-dir)/factory/runs.jsonl`, one JSON line per event.
- **Script errors:** `…/factory/logs/errors.log`. **Scheduler errors:** `…/factory/nhip/error.log`.

## Nothing runs: check in this order

1. `orca automations list`: Nhịp exists and is enabled.
2. There is no `nhip/paused` file.
3. Read the tail of `nhip/error.log`.
4. Run the station's precheck by hand from the main checkout: `factory/bin/<precheck>; echo $?`. Exit 1 means no
   work, which is normal.
5. A lease stuck from a dead run is in `nhip/<key>.lease`. Nhịp frees it after the TTL in `FACTORY_LEASE_TTL`.
6. Out of model limit: `factory/bin/codex-limited.sh`, `fable-limited.sh` or `claude-limited.sh` (the 5-hour and
   weekly limit of the whole Claude account) exits 0 while limited, and the chain then moves to its next model; with
   every model out, the slot is skipped (`skip-limited`).
7. Dev line: only `design:ok` issues with a size label are built, and at most `FACTORY_WIP_PRS` PRs are in flight.
   `factory/bin/stuck.sh` lists what is stuck; `factory/bin/dead-claims.sh` lists dead build claims.

## Start a new line (for example marketing)

1. Copy `lines/dev` to `lines/<name>` in the factory source and keep only what the new work needs.
2. Define the line's stages in `config.sh` `FACTORY_STAGES`. Each stage becomes a `factory:<stage>` label.
3. Write `PLAYBOOK.md`, with a `## Stages` section and one `## <Section>` per station, and fill `brief.tsv`.
4. Write `stations.tsv` and one precheck per station that takes work. A precheck must be cheap: `gh` and files
   only, never a model.
5. Put the line's helpers in `bin/lib-line.sh`. The engine's `factory/bin/lib.sh` sources it.
6. Run `./test.sh <name>` in the factory source, then `install.sh --line <name> <repo>`.

A repository holds one line in `factory/`. To run two lines on one product, give each line its own repository,
for example the app repo for dev and a content repo for marketing.

## Rules

- Scripts keep the books and agents do the thinking. Change stage labels only through `factory/bin/stage.sh`.
  Add or remove labels with `factory/bin/label.sh`, not `gh pr edit`.
- Never move secrets out of the keychain or into files, logs, issues or chat.
- Write everything that goes to the repo or GitHub in English. Use the owner's language only in chat.
