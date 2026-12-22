#!/usr/bin/env bash
# Cleans up bot-* worktrees. Two ways to call it:
#   $STATE/bin/bot-cleanup.sh <worktree>...  at the end of each run (RUN.md step 5, the newest origin/main copy through
#                                 ledger.sh, #275): remove the finished run's worktree now.
#   bot-cleanup.sh                at the start of each run (bot-workspace.sh): sweep every bot-* older than FACTORY_WT_MAX_AGE_HOURS hours,
#                                 a safety net for runs that died midway or skipped step 5.
# Only removes clean worktrees (no uncommitted changes) whose HEAD is already on a remote branch; never removes
# the worktree of a run still going during a sweep. Worktrees that must stay (dirty or unpushed) still lose their build
# folder (FACTORY_SHARED_TARGET, default `target/`) so the disk does not fill. With FACTORY_SHARED_TARGET set, bot-workspace.sh makes it
# a symlink to one of the factory's shared build slots (build-slot.sh): removing the worktree only drops the symlink (freeing the slot); the build stays.
# A sweep never drops the slot link of a worktree it keeps (#213): a run paused on a usage limit looks exactly like a dead one
# (no process, its lease may be released), and freeing its slot would let the next run build into it (#191). Its slot is
# freed when the run ends (step 5 calls this script with the worktree) or once the worktree is clean and pushed.
. "$(dirname "$0")/lib.sh"
main="${FACTORY_CLEANUP_MAIN:-$FACTORY_MAIN_CHECKOUT}"
hours="${FACTORY_WT_MAX_AGE_HOURS:-3}"
here="$(pwd -P)"
failed=0

keep_reason() { # dir → prints why it must stay, empty if it can go
	[ -z "$(git -C "$1" status --porcelain)" ] || { echo "uncommitted changes"; return; }
	[ -n "$(git -C "$1" branch -r --contains HEAD 2>/dev/null)" ] || echo "HEAD not pushed to a remote"
}

return_unused_claim() { # builder worktree: give back a claim this run left unused (#268), before the worktree can go
	case "$(basename "$1")" in bot-builder-*) ;; *) return 0 ;; esac
	bash "$(dirname "$0")/claim.sh" return "$1" || {
		echo "$(date -u +%FT%TZ) bot-cleanup.sh: claim.sh return failed for $1" | { tee -a "$STATE_DIR/logs/errors.log" >&2 || true; }
	}
}

clean_one() { # dir [sweep]
	local d="$1" why
	# End of run only: a sweep can see a paused builder whose worktree looks idle, and must not take its claim.
	[ -n "${2:-}" ] || return_unused_claim "$d"
	why="$(keep_reason "$d")"
	if [ -n "$why" ]; then
		local t="${FACTORY_SHARED_TARGET:-target}"
		if [ -n "${2:-}" ] && [ -L "$d/$t" ]; then echo "kept $d ($why) with its build slot"
		elif [ -d "$d/$t" ]; then rm -rf "${d:?}/$t" && echo "kept $d ($why), removed $t/"; fi
		return 0
	fi
	if git -C "$main" worktree remove --force "$d"; then echo "removed $d"
	elif [ -d "$d" ]; then # still there (e.g. locked): log it for the Medic, go on with the next
		echo "$(date -u +%FT%TZ) bot-cleanup.sh: could not remove $d" | { tee -a "$STATE_DIR/logs/errors.log" >&2 || true; }
		failed=1
	fi
}

if [ "$#" -gt 0 ]; then
	for d in "$@"; do
		d="$(cd "$d" 2>/dev/null && pwd -P)" || continue
		case "$d" in "$(cd "$main-wt" && pwd -P)"/bot-*) clean_one "$d" ;; *) echo "skipping $d: not a bot-* worktree" >&2 ;; esac
	done
else
	for d in "${main}"-wt/bot-*; do
		[ -d "$d" ] || continue
		d="$(cd "$d" 2>/dev/null && pwd -P)" || continue   # another run just removed it
		case "$here/" in "$d"/*) continue ;; esac
		[ -n "$(find "$d" -maxdepth 0 -mmin "+$((hours * 60))")" ] || continue
		clean_one "$d" sweep
	done
fi
git -C "$main" worktree prune 2>/dev/null || true
[ "$failed" -eq 0 ] || exit 1
