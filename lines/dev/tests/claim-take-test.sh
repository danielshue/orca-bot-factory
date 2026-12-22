#!/usr/bin/env bash
# Tests claim.sh take: the builder sees MODE/ISSUE/BRANCH on stdout (eval consumes those lines), a retry from the
# same worktree reprints the unused claim, a failed take exits non-zero, and cleanup returns a claim the run left unused.
# Run when claim.sh, bot-cleanup.sh or the builder briefs change: bash factory/tests/claim-take-test.sh
set -uo pipefail
export FACTORY_LEDGER_DIRECT=1
src="$(cd "$(dirname "$0")/.." && pwd -P)"
tmp="$(cd "$(mktemp -d)" && pwd -P)"; trap 'rm -rf "$tmp"' EXIT
fails=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected '$2', got '$3'"; fails=$((fails+1)); fi; }

git init -q --bare "$tmp/remote.git"
git clone -q "$tmp/remote.git" "$tmp/repo" 2>/dev/null
cd "$tmp/repo" && git config user.email t@t && git config user.name t && git checkout -q -b main
cp -R "$src" factory; git add -A && git commit -qm base && git push -q origin main
runs="$tmp/repo/.git/factory/runs.jsonl"
export FIX="$tmp/issues.json" BRANCHES="$tmp/branches" COMMENTS="$tmp/comments"
: >"$BRANCHES"; : >"$COMMENTS"

gh() {
	local q="" want=() a prev="" sub="$1 ${2:-}" n
	for a in "$@"; do
		[ "$prev" = --jq ] && q="$a"; [ "$prev" = --label ] && want+=("$a"); prev="$a"
	done
	case "$sub" in
	"pr list") echo "" ;;
	"issue list")
		jq -c '[.[]|select(.labels as $l|all($ARGS.positional[];. as $w|$l|index($w)))]' --args "${want[@]}" <"$FIX" | jq -c 'map(.labels |= map({name:.}))' | jq -r "$q" ;;
	"issue view") case "$*" in
		*"--json body"*) echo "" ;;
		*"--json state"*) echo OPEN ;;
		*) jq -r --argjson n "$3" '.[]|select(.number==$n)|.title' "$FIX" ;;
		esac ;;
	"issue edit") ;;
	"issue comment"|"pr comment") echo "$1#$3 ${*: -1}" >>"$COMMENTS" ;;
	"api repos/"*"/issues?"*)
		a="${2#*labels=}"; IFS=, read -ra want <<<"${a%%&*}"
		jq -c '[.[]|select(.labels as $l|all($ARGS.positional[];. as $w|$l|index($w)))]' --args "${want[@]}" <"$FIX" | jq -r "$q" ;;
	"api repos/"*"/git/matching-refs/heads/"*) { grep "^${2#*/matching-refs/heads/}" "$BRANCHES" || true; } | jq -R '{ref:("refs/heads/"+.), object:{sha:"x"}}' | jq -s . | jq -r "${q:-.}" ;;
	"api -X")
		n="$(cut -d/ -f5 <<<"$4")"
		if [ "$3" = POST ]; then
			for a in "${@:5}"; do case "$a" in labels*) jq --argjson n "$n" --arg l "${a#labels[]=}" 'map(if .number==$n and (.labels|index($l)|not) then .labels+=[$l] else . end)' "$FIX" >"$FIX.t" && mv "$FIX.t" "$FIX" ;; esac; done
		else
			a="${4##*/}"; a="${a//%3A/:}"
			jq --argjson n "$n" --arg l "$a" 'map(if .number==$n then .labels-=[$l] else . end)' "$FIX" >"$FIX.t" && mv "$FIX.t" "$FIX"
		fi ;;
	"api repos/"*) n="$(cut -d/ -f5 <<<"$2")"; jq -r --argjson n "$n" '.[]|select(.number==$n)|.labels[]' "$FIX" ;;
	*) echo "fake gh: unknown '$*'" >&2; return 1 ;;
	esac
}
export -f gh
item() { local n="$1"; shift; jq -cn --argjson n "$n" '$ARGS.positional|{number:$n,title:"Task \($n)",labels:.}' --args "$@"; }
fixture() { jq -s . >"$FIX"; }
stage_of() { jq -r --argjson n "$1" '.[]|select(.number==$n)|.labels[]|select(startswith("factory:"))' "$FIX"; }
newwt() { git -C "$tmp/repo" worktree add -q --detach "$tmp/repo-wt/$1" main && echo "$tmp/repo-wt/$1"; }
mkdir -p "$tmp/repo-wt"

# T1: eval consumes claim.sh stdout, so the run sees empty output after a successful claim.
{ item 3 factory:ready design:ok size:large builder:opus; } | fixture
w1="$(newwt bot-builder-opus-1)"
eval_out="$(cd "$w1" && eval "$(factory/bin/claim.sh opus 2>/dev/null)")"
check "T1 eval stdout is empty" "" "$eval_out"
check "T1 eval still claimed the issue" factory:building "$(stage_of 3)"
(cd "$w1" && factory/bin/claim.sh return "$w1" >/dev/null)
check "T1 return puts the issue back" factory:ready "$(stage_of 3)"

# T2: take prints the assignment lines the builder needs.
{ item 3 factory:ready design:ok size:large builder:opus; item 5 factory:ready design:ok size:large builder:opus; } | fixture
w2="$(newwt bot-builder-opus-2)"
out="$(cd "$w2" && factory/bin/claim.sh take opus 2>/dev/null)"; rc=$?
check "T2 take exit 0" 0 "$rc"
check "T2 take prints ISSUE" 3 "$(sed -n 's/^ISSUE=//p' <<<"$out")"
check "T2 take prints MODE=new" new "$(sed -n 's/^MODE=//p' <<<"$out")"
check "T2 take prints BRANCH" factory/3-task-3 "$(sed -n 's/^BRANCH=//p' <<<"$out")"
check "T2 take prints BASE" origin/main "$(sed -n 's/^BASE=//p' <<<"$out")"
check "T2 issue is building" factory:building "$(stage_of 3)"

# T3: a second take from the same worktree reprints the unused claim instead of WIP full.
out="$(cd "$w2" && factory/bin/claim.sh take opus 2>/dev/null)"; rc=$?
check "T3 retry take exit 0" 0 "$rc"
check "T3 retry reprints ISSUE 3" 3 "$(sed -n 's/^ISSUE=//p' <<<"$out")"
check "T3 retry did not claim the other ready issue" factory:ready "$(stage_of 5)"
check "T3 only one issue building" 1 "$(jq '[.[]|select(.labels|index("factory:building"))]|length' "$FIX")"

# T4: take with no work prints the reason on stdout and exits non-zero (eval of a failed claim used to exit 0).
# Upstream's example config keeps FACTORY_WIP_OPUS=2, so two building issues fill the lane.
{ item 8 factory:building builder:opus; item 9 factory:building builder:opus; } | fixture
w4="$(newwt bot-builder-opus-4)"
out="$(cd "$w4" && factory/bin/claim.sh take opus 2>"$tmp/t4.err")"; rc=$?
check "T4 take no-work exit 1" 1 "$rc"
check "T4 take prints WIP full on stdout" 1 "$(grep -c 'WIP full' <<<"$out")"
eval "$(cd "$w4" && factory/bin/claim.sh opus 2>/dev/null)"; eval_rc=$?
check "T4 eval of a failed claim exits 0" 0 "$eval_rc"

# T5: cleanup returns a claim the run left unused, even if RUN.md step 5 was skipped.
{ item 3 factory:ready design:ok size:large builder:opus; } | fixture
: >"$COMMENTS"
w5="$(newwt bot-builder-opus-5)"
(cd "$w5" && factory/bin/claim.sh take opus >/dev/null 2>&1)
check "T5 claimed before cleanup" factory:building "$(stage_of 3)"
(cd "$tmp" && FACTORY_CLEANUP_MAIN="$tmp/repo" bash "$tmp/repo/factory/bin/bot-cleanup.sh" "$w5" >/dev/null 2>&1)
check "T5 cleanup returns the unused claim" factory:ready "$(stage_of 3)"
check "T5 return comment written" 1 "$(grep -c '^issue#3 .*Back to \*\*ready\*\*' "$COMMENTS")"

[ "$fails" -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
