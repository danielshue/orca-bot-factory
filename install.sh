#!/usr/bin/env bash
# Installs the factory engine and one line into a git repository, as <repo>/factory/.
#   install.sh [--line <name>] [--force] <path to your repo>
# Code (factory/bin, factory/tests, factory/vm, factory/spec, factory/RUN.md) is always replaced by this version.
# The line's own files (stations.tsv, PLAYBOOK.md, roles/, brief.tsv, RUN-line.md...) are updated while you have not edited
# them; a file you edited is kept and named. --force replaces them too, except config.sh, which is never overwritten.
# A fresh config.sh gets FACTORY_REPO, FACTORY_OWNER, FACTORY_BASE and FACTORY_MAIN_CHECKOUT filled in from the repo.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"
line=dev force=0 dest=""
while [ $# -gt 0 ]; do
	case "$1" in
	--line) line="${2:?--line needs a name}"; shift 2 ;;
	--force) force=1; shift ;;
	-h | --help) sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
	-*) echo "install.sh: unknown option $1" >&2; exit 2 ;;
	*) dest="$1"; shift ;;
	esac
done
[ -n "$dest" ] || { echo "usage: install.sh [--line <name>] [--force] <path to your repo>" >&2; exit 2; }
src="$here/lines/$line"
[ -d "$src" ] || { echo "install.sh: no line '$line' (have: $(ls "$here/lines" | tr '\n' ' '))" >&2; exit 2; }
dest="$(cd "$dest" && pwd -P)"
git -C "$dest" rev-parse --git-dir >/dev/null 2>&1 || { echo "install.sh: $dest is not a git repository" >&2; exit 2; }
f="$dest/factory"
mkdir -p "$f/bin" "$f/tests"

# 1. Code: engine first, then the line (a line may replace an engine script on purpose).
# bin/ and tests/ hold scripts (.sh, .py, .swift) and test fixtures (tests/fixtures/).
cp -R "$here"/engine/bin/. "$f/bin/"
[ ! -d "$src/bin" ] || cp -R "$src"/bin/. "$f/bin/"
chmod +x "$f"/bin/*.sh
cp "$here/engine/RUN.md" "$f/RUN.md"
mkdir -p "$f/spec" && cp "$here"/engine/spec/* "$f/spec/"
[ ! -d "$here/engine/tests" ] || cp -R "$here"/engine/tests/. "$f/tests/"
[ ! -d "$src/tests" ] || cp -R "$src"/tests/. "$f/tests/"
# A line's vm/ (the dev line's QA guest image tools) is code too.
[ ! -d "$src/vm" ] || { rm -rf "$f/vm"; cp -R "$src/vm" "$f/vm"; }

# 2. The line's own files, one by one. A file still as an earlier version shipped it is replaced; one you edited is kept and named.
# .factory-files holds "<sha256> <path>" of each file as shipped; lines-shipped.sha256 knows the releases from before that record.
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
fresh_config=0 kept="" record="$f/.factory-files"
touch "$record"; : >"$record.tmp"
while IFS= read -r rel; do
	item="$src/$rel" to="$f/$rel"
	if [ "$rel" = config.sh ]; then
		[ -e "$to" ] || { cp "$item" "$to"; fresh_config=1; }
		continue
	fi
	new="$(sha "$item")"
	if [ -e "$to" ] && [ "$force" = 0 ]; then
		cur="$(sha "$to")"
		if [ "$cur" != "$new" ] && ! grep -qxF "$cur $rel" "$record" && ! grep -qxF "$cur $line/$rel" "$here/lines-shipped.sha256"; then
			kept="$kept  factory/$rel"$'\n'
			grep -F " $rel" "$record" | awk -v r="$rel" '$2 == r' >>"$record.tmp" || true
			continue
		fi
	fi
	mkdir -p "$(dirname "$to")"; cp "$item" "$to"
	echo "$new $rel" >>"$record.tmp"
done < <(cd "$src" && find . -type f ! -name .DS_Store | sed 's#^\./##' | grep -vE '^(bin|tests|vm)/' | sort)
mv "$record.tmp" "$record"

# 3. A fresh config.sh points at this repo.
if [ "$fresh_config" = 1 ]; then
	url="$(git -C "$dest" remote get-url origin 2>/dev/null || true)"
	slug="$(sed -E 's#^(git@github\.com:|https://github\.com/)##; s#\.git$##' <<<"$url")"
	base="$(git -C "$dest" symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true)"
	set_cfg() { # key value
		python3 -I - "$f/config.sh" "$1" "$2" <<'PY'
import re, sys
p, k, v = sys.argv[1:]
s = open(p, encoding="utf-8").read()
s = re.sub(rf'^{k}="[^"]*"', f'{k}="{v}"', s, count=1, flags=re.M)
open(p, "w", encoding="utf-8").write(s)
PY
	}
	case "$slug" in */*) set_cfg FACTORY_REPO "$slug"; set_cfg FACTORY_OWNER "${slug%%/*}" ;; esac
	[ -z "$base" ] || set_cfg FACTORY_BASE "$base"
	set_cfg FACTORY_MAIN_CHECKOUT "$dest"
fi

version="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$here/orca-plugin.json" | head -1)"
# The commit, only from this repository's own .git: a plugin folder has none, and must not report the one of a folder above it.
rev="v$version"; [ ! -e "$here/.git" ] || rev="$(git -C "$here" rev-parse --short HEAD 2>/dev/null || echo "v$version")"
printf 'engine %s\nline %s\nversion %s\n' "$rev" "$line" "$version" >"$f/.factory-version"

echo "Installed the factory engine ($rev) and the '$line' line into $f"
[ -z "$kept" ] || printf 'Kept because you edited them (compare with %s):\n%s' "$src" "$kept"
[ "${FACTORY_UPDATE:-0}" = 0 ] || exit 0 # update.sh does the next steps itself
[ "$fresh_config" = 1 ] && echo "New factory/config.sh: check every value (FACTORY_REPO, FACTORY_TZ, FACTORY_CHAT_LANGUAGE...)."
cat <<EOF
Next:
  1. Edit factory/config.sh and factory/stations.tsv (bots, models, schedule).
  2. bash factory/tests/<name>-test.sh   # every test should print PASS
  3. factory/bin/setup-github.sh         # labels (and, for the dev line, the board and digest issue)
  4. Make the bots in Orca (docs/INSTALL.md, step 4)
  5. Commit factory/, then factory/bin/setup-bots.sh   # one Nhịp automation, every 5 minutes
EOF
