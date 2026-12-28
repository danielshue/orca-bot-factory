// A made-up machine for the tests: a throwaway repo with a GitHub-looking origin, a home with Orca
// bots, and a fake orca CLI. Nothing here reaches GitHub or the real Orca.
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Env } from './core'

export const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim()

export function makeMachine(): { env: Env; repo: string; root: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bf-')))
  const repo = path.join(root, 'app')
  fs.mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'first')
  // A local origin whose path reads like a GitHub one.
  const bare = path.join(root, 'github.com', 'acme', 'app.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare])
  git(repo, 'remote', 'add', 'origin', bare)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  const home = path.join(root, 'home')
  const bot = (folder: string, name: string, soul: string) => {
    fs.mkdirSync(path.join(home, '.orca', 'bots', folder), { recursive: true })
    fs.writeFileSync(path.join(home, '.orca', 'bots', folder, 'bot.json'), JSON.stringify({ id: folder, name, agent: 'claude' }))
    fs.writeFileSync(path.join(home, '.orca', 'bots', folder, 'SOUL.md'), soul)
  }
  bot('dinesh', 'Dinesh', 'Builds things.\n')
  bot('laurie', 'Laurie', fs.readFileSync(path.join(SRC, 'bots', 'laurie', 'SOUL.md'), 'utf8'))
  bot('helper', 'Helper', 'Not a factory bot.\n')
  const orca = path.join(root, 'orca')
  fs.writeFileSync(orca, `#!/bin/sh\ncase "$1 $2" in\n"bot list") "${process.execPath}" "$(dirname "$0")/botlist.cjs" ;;\n"automations list") echo '{"id":"1","ok":true,"result":{"automations":[{"id":"a1","name":"app · Nhịp","enabled":true}]}}' ;;\n"plugin list") echo '{"id":"1","ok":true,"result":{"plugins":[{"pluginKey":"acme.other","status":"enabled","panels":[{"id":"team"}]},{"pluginKey":"ngoclinh93qt.bot-factory","status":"enabled","panels":[{"id":"bot-factory"},{"id":"team"}]}]}}' ;;\n"bot set") echo "$*" >> "$(dirname "$0")/botset.log"; case "$*" in *refuse-me*) echo '{"ok":false,"error":{"code":"invalid_argument","message":"Invalid launch choice"}}'; exit 1 ;; esac; echo '{"id":"1","ok":true,"result":{"bot":{"id":"dinesh","name":"Dinesh","agent":"claude","launch":{"model":"opus","options":{"effort":"high"}}}}}' ;;\n"plugin open") echo "$*" >> "$(dirname "$0")/opened.log"; echo '{"ok":true}' ;;\n*) echo "fake orca $*" ;;\nesac\n`)
  fs.chmodSync(orca, 0o755)
  fs.writeFileSync(path.join(root, 'botlist.cjs'), `const fs = require('fs'), path = require('path')
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, f), 'utf8')) } catch { return d } }
const dir = path.join(__dirname, 'home', '.orca', 'bots'), skip = read('unlisted.json', [])
const bots = fs.readdirSync(dir).filter((d) => !skip.includes(d)).flatMap((d) => { const j = read(path.join('home', '.orca', 'bots', d, 'bot.json'), null); return j ? [{ id: j.id, name: j.name, agent: j.agent }] : [] })
console.log(JSON.stringify({ ok: true, result: { bots: [...bots, ...read('remote.json', [])], clients: read('clients.json', []), unreachable: read('unreachable.json', []) } }))
`)
  // A fake gh: one list of open pull requests in prs.json, and a log of what was asked of it.
  const gh = path.join(root, 'gh')
  fs.writeFileSync(gh, `#!/bin/sh\nd="$(dirname "$0")"; echo "$*" >> "$d/gh.log"\ncase "$1 $2" in\n"pr list") case "$*" in *--head*) b=\${*#*--head }; grep -q "\\"\${b%% *}\\"" "$d/prs.json" 2>/dev/null && cat "$d/prs.json" || echo '[]' ;; *) cat "$d/prs.json" 2>/dev/null || echo '[]' ;; esac ;;\n"api repos/"*) [ -e "$d/no-label" ] && { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }; echo '{}' ;;\n"api -X") [ "$3" = POST ] && { [ -e "$d/no-add" ] && { echo "add refused" >&2; exit 1; }; echo "$4" >> "$d/labels"; exit 0; }; [ -e "$d/no-edit" ] && { echo "edit refused" >&2; exit 1; }; for a; do case "$a" in body=*) printf %s "\${a#body=}" > "$d/body" ;; esac; done ;;\n"pr create") for a; do [ "$p" = --body ] && printf %s "$a" > "$d/body"; p="$a"; done; [ -e "$d/no-create" ] && { echo "create refused" >&2; exit 1; }; while [ "$1" != --head ]; do shift; done; echo '[{"number":7,"url":"https://github.com/acme/app/pull/7","headRefName":"'"$2"'","isCrossRepository":false}]' > "$d/prs.json"; echo https://github.com/acme/app/pull/7 ;;\n*) exit 1 ;;\nesac\n`)
  fs.chmodSync(gh, 0o755)
  return { env: { home, orca, gh, src: SRC }, repo, root }
}
