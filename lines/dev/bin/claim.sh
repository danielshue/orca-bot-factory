#!/usr/bin/env bash
# The builder takes work. Prints MODE=new|rework, ISSUE, PR, BRANCH (and BASE for new work). Work sent back comes first.
# claim.sh take <opus|sonnet>: the builder's take-work command. Same claim as `claim.sh <lane>`, but the assignment lines
# stay on stdout (eval "$(claim.sh …)" consumes them, so the run sees an empty success and stops without building).
# A second take from the same worktree reprints that worktree's unused claim instead of hitting WIP full on itself.
. "$(dirname "$0")/lib.sh"

claim_stamp_path() { # worktree claim file, outside the tree so it is never committed
	local gd; gd="$(git rev-parse --absolute-git-dir 2>/dev/null)" || return 1
	echo "$gd/factory-claim"
}
write_claim_stamp() { # assignment lines on stdin
	local f; f="$(claim_stamp_path)" || return 0
	cat >"$f"
}
reprint_claim() { # this worktree already claimed and has not used it: print the stamp and succeed
	local f ws ref n labels
	f="$(claim_stamp_path)" || return 1
	[ -s "$f" ] || return 1
	ws="$(basename "$REPO_ROOT")"
	MODE= ISSUE= PR=
	# Stamp is KEY=value lines written by this script, never attacker-controlled shell.
	# shellcheck disable=SC1090
	. "$f"
	if [ "${MODE:-}" = rework ]; then ref="pr#${PR:-}"; n="${PR:-}"
	else ref="issue#${ISSUE:-}"; n="${ISSUE:-}"; fi
	[ -n "$n" ] || return 1
	labels="$(gh api "repos/$FACTORY_REPO/issues/$n/labels" --jq '.[].name')" || return 1
	grep -qxF factory:building <<<"$labels" || return 1
	[ -s "$RUNS" ] || return 1
	[ "$(jq -Rnr --arg r "$ref" --arg w "$ws" '[inputs | fromjson? | objects] | map(select(.ref == $r)) | last | select(.ws == $w and (.result == "claimed" or .result == "claimed-rework")) | .ref' "$RUNS")" = "$ref" ] || return 1
	cat "$f"
	return 0
}

# claim.sh return <worktree>: RUN.md step 5, before bot-cleanup.sh. A builder run that claimed work and ends leaving nothing
# for it gives the claim back, so the lane's next slot can take work (#268; #193 stayed claimed after a run piped its claim
# line and so never saw it). bot-cleanup.sh also calls this for bot-builder-* worktrees, so a run that skips step 5 still
# releases an unused claim. A claim of this worktree is returned only when it is still the
# last run-log line for its ref (nothing opened, no other run claimed it since), the ref is still at factory:building, and
# the worktree holds no commit missing from a remote (unpushed work stays claimed). Then a new issue with no pushed
# factory/<n>-* branch goes back to factory:ready; a rework PR whose head has not moved since the claim goes back to
# factory:rework. Old rework claims without a logged head are left alone. A return cut short after its label moved (the
# comment call failed) is finished by the next call: the ref already at the return's stage, with this worktree's claim still
# its last line, gets only the missing comment and run-log line, so the return is recorded exactly once (#292).
# A PR this worktree opened whose head has no green gate status (a commit pushed after the gate, #292) is reported and makes
# the call exit 3: the run reruns factory/bin/gate.sh before cleanup, or ship.sh would block the PR after review and QA.
return_claims() { # worktree dir
	local d="$1" ws sta ref res note n labels refs head st kind stage why ungated=""
	ws="$(basename "$d")"
	[ -s "$RUNS" ] || return 0
	[ -z "$(git -C "$d" rev-list -n1 HEAD --not --remotes 2>/dev/null)" ] || return 0
	while read -r sta ref res note; do
		n="${ref#*#}"
		if [ "$res" = opened ]; then
			head="$(gh api "repos/$FACTORY_REPO/pulls/$n" --jq .head.sha)" || return 1
			st="$(head_status "$head")" || return 1
			[ "$st" != success ] || continue
			echo "PR #$n: head ${head:0:12} has no green $FACTORY_STATUS_CONTEXT (a commit after the gate): run factory/bin/gate.sh in $d, then claim.sh return again" >&2
			ungated=1; continue
		fi
		case "$ref" in
		issue#*) kind=issue stage=ready why="ended without a branch or PR for it" ;;
		pr#*) kind=pr stage=rework why="ended without a new commit on it" ;;
		*) continue ;;
		esac
		labels="$(gh api "repos/$FACTORY_REPO/issues/$n/labels" --jq '.[].name')" || return 1
		grep -qxF factory:building <<<"$labels" || grep -qxF "factory:$stage" <<<"$labels" || continue
		if [ "$kind" = issue ]; then
			refs="$(gh api "repos/$FACTORY_REPO/git/matching-refs/heads/factory/$n-" --jq length)" || return 1
			[ "$refs" = 0 ] || continue
		else
			[ "${note#head=}" != "$note" ] && [ -n "${note#head=}" ] || continue
			head="$(gh api "repos/$FACTORY_REPO/pulls/$n" --jq .head.sha)" || return 1
			[ "$head" = "${note#head=}" ] || continue
		fi
		# A return cut short between adding the stage and removing factory:building finishes the move first (#292).
		! grep -qxF factory:building <<<"$labels" || set_stage "$kind" "$n" "$stage" || return 1
		gh "$kind" comment "$n" -R "$FACTORY_REPO" --body "↩️ Back to **$stage**: the $sta run that claimed this ($ws) $why, so the claim is returned (#268)." >/dev/null || return 1
		REPO_ROOT="$d" log_run "$sta" "$ref" released 0 "claim returned at cleanup: the run $why" # REPO_ROOT names the run's ws
		echo "returned $ref to factory:$stage ($ws $why)"
	done < <(jq -Rnr --arg w "$ws" '[inputs | fromjson? | objects] | reduce .[] as $e ({}; .[$e.ref // "-"] = $e) | .[]
		| select(.ws == $w and (.station // "" | startswith("builder-")) and (.result == "claimed" or .result == "claimed-rework" or .result == "opened"))
		| "\(.station) \(.ref) \(.result) \(.note // "")"' "$RUNS")
	[ -z "$ungated" ] || return 3
}
if [ "${1:-}" = return ]; then
	d="$(cd "${2:?usage: claim.sh return <worktree>}" 2>/dev/null && pwd -P)" || die "no such worktree: $2"
	rc=0; return_claims "$d" || rc=$?
	[ "$rc" != 3 ] || exit 3
	[ "$rc" = 0 ] || {
		echo "$(date -u +%FT%TZ) claim.sh return: could not check or return the claims of $d" | { tee -a "$STATE_DIR/logs/errors.log" >&2 || true; }
		exit 1
	}
	exit 0
fi

take=""
if [ "${1:-}" = take ]; then
	take=1
	lane="${2:?usage: claim.sh take <opus|sonnet>}"
else
	lane="${1:?lane opus|sonnet}"
fi
# One lock for every lane: the WIP checks (per lane and FACTORY_WIP_PRS across lanes) and the building label must be
# atomic, or several runs at once all see "room left".
# lockf holds a kernel lock on the file for the whole run and drops it when the process dies, so no stale lock is left.
# -k keeps the file (deleting it would let a run waiting on the old inode and a run creating a new file both get in). Waits up to 30 seconds.
[ -n "${CLAIM_LOCKED:-}" ] || CLAIM_LOCKED=1 exec lockf -k -t "${FACTORY_CLAIM_LOCK_WAIT:-60}" "$STATE_DIR/claim.lock" "$0" "$@"
if [ -n "$take" ]; then
	reprint_claim && exit 0
fi
pr="$(gh pr list -R "$FACTORY_REPO" --state open --label factory:rework --label "builder:$lane" --json number,headRefName,headRefOid --jq 'sort_by(.number)[0] // empty | "\(.number) \(.headRefName) \(.headRefOid)"')"
if [ -n "$pr" ]; then
	set -- $pr
	issue="$(issue_of_pr "$1")"
	# A failed label write leaves the PR at factory:rework, where the lane's next slot would claim it too (#292): no claim.
	set_stage pr "$1" building || die "could not move PR #$1 to factory:building, so it is not claimed; the next slot tries again"
	claim_out="$(printf 'MODE=rework\nPR=%s\nISSUE=%s\nBRANCH=%s\n' "$1" "$issue" "$2")"
	printf '%s\n' "$claim_out"
	printf '%s\n' "$claim_out" | write_claim_stamp
	log_run "builder-$lane" "pr#$1" claimed-rework 0 "head=$3" # claim.sh return: an unmoved head means the run left nothing (#268)
	exit 0
fi
wip_var="FACTORY_WIP_$(echo "$lane" | tr a-z A-Z)"
# Read REST (consistent at once), not gh issue list, which uses Search and can lag a few seconds after the previous run labels.
building="$(gh api "repos/$FACTORY_REPO/issues?state=open&labels=factory:building,builder:$lane&per_page=100" --jq '[.[]|select(.pull_request|not)]|length')"
if [ "$building" -ge "${!wip_var:-1}" ]; then
	log_run "builder-$lane" "-" wip-full 0 "building=$building"
	[ -z "$take" ] || echo "factory: WIP full ($building/${!wip_var:-1}) for lane $lane"
	die "WIP full ($building/${!wip_var:-1}) for lane $lane"
fi
inflight="$(prs_in_flight)"
if [ "$inflight" -ge "${FACTORY_WIP_PRS:-3}" ]; then
	log_run "builder-$lane" "-" wip-full 0 "prs=$inflight"
	[ -z "$take" ] || echo "factory: WIP full ($inflight/${FACTORY_WIP_PRS:-3} PRs in flight)"
	die "WIP full ($inflight/${FACTORY_WIP_PRS:-3} PRs in flight)"
fi
issue="" unknown=""
for n in $(ready_issues "$lane"); do
	if ! waits="$(deps_open "$n" | sed 's/^/#/' | paste -sd, -)"; then
		unknown="$unknown #$n"; log_run "builder-$lane" "issue#$n" deps-error 0 "could not read dependencies"; continue
	fi
	if [ -z "$waits" ]; then issue="$n"; break; fi # waiting on a dependency: passed over quietly (no run-log line each run)
done
if [ -z "$issue" ]; then
	[ -z "$take" ] || echo "factory: no work for lane $lane${unknown:+ (could not verify the dependencies of$unknown)}"
	die "no work for lane $lane${unknown:+ (could not verify the dependencies of$unknown)}"
fi
title="$(gh issue view "$issue" -R "$FACTORY_REPO" --json title --jq .title)"
slug="$(printf '%s' "$title" | LC_ALL=C tr -c 'A-Za-z0-9' '-' | tr 'A-Z' 'a-z' | tr -s '-' | sed 's/^-//;s/-$//' | cut -c1-40)"; slug="${slug:-issue-$issue}"
# A branch an earlier run pushed for this issue (builder checkpoints, #4): this run continues from it, under its name
# (the title may have changed since). BASE is where PLAYBOOK §Builder step 2 starts the branch.
branch="factory/$issue-$slug" base="origin/$FACTORY_BASE" resumed=""
if pushed="$(gh api "repos/$FACTORY_REPO/git/matching-refs/heads/factory/$issue-" --jq '[.[].ref|ltrimstr("refs/heads/")]|first // empty' 2>/dev/null)" \
	&& [[ "$pushed" == "factory/$issue-"* ]]; then branch="$pushed" base="origin/$pushed" resumed=1; fi
# A stopped run's local branch of the same name (#292): step 2's `git switch -c` would fail on it. Renamed (also while another
# worktree holds it), never deleted; the run log names where its commits are and which worktree holds them.
if tip="$(git -C "$REPO_ROOT" rev-parse -q --verify "refs/heads/$branch")"; then
	kept="factory/kept/$issue-$(date -u +%Y%m%dT%H%M%SZ)"
	held="$(git -C "$REPO_ROOT" worktree list --porcelain | awk -v b="branch refs/heads/$branch" '/^worktree /{w=substr($0,10)} $0==b{print w}')"
	git -C "$REPO_ROOT" branch -m "$branch" "$kept" || die "could not move the stopped run's branch $branch aside; #$issue not claimed"
	log_run "builder-$lane" "issue#$issue" kept 0 "a stopped run's local branch $branch (${tip:0:12}) is now $kept${held:+, held by $held}"
fi
set_stage issue "$issue" building
# The size picked the lane: the label says so too, so a rework of the PR comes back to this lane (lane_of).
gh issue edit "$issue" -R "$FACTORY_REPO" --add-label "builder:$lane" --remove-label "builder:$([ "$lane" = opus ] && echo sonnet || echo opus)" >/dev/null || true
gh issue edit "$issue" -R "$FACTORY_REPO" --add-assignee "$FACTORY_OWNER" >/dev/null || true
gh issue comment "$issue" -R "$FACTORY_REPO" --body "🔨 Builder·$lane claimed this at $(now).${resumed:+ It continues from the pushed branch \`$branch\`.}" >/dev/null
claim_out="$(printf 'MODE=new\nISSUE=%s\nPR=\nBRANCH=%s\nBASE=%s\n' "$issue" "$branch" "$base")"
printf '%s\n' "$claim_out"
printf '%s\n' "$claim_out" | write_claim_stamp
log_run "builder-$lane" "issue#$issue" claimed 0 "${resumed:+resumed $branch}"
