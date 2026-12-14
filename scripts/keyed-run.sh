#!/usr/bin/env bash
# Run a command in a tree that holds only the inputs of one CI key (issue #169), so that a read
# of a file outside the key fails because the file is not there, however the read is spelled.
#   scripts/keyed-run.sh [--head] <model-check|graph|conformance> <command> [args...]
# The tree holds exactly the files `scripts/ci-key.sh <mode> --files` lists: from the working
# tree by default (tracked and untracked files, so uncommitted edits are tested), or with --head
# from HEAD, the files the key hashes (CI). Derived inputs are moved in and back out afterwards:
# .tools (its jar is checked against scripts/tla2tools.lock), .tlc/graph (made by the graph key,
# whose files are a subset of the conformance key's) and node_modules (npm ci of the keyed
# package-lock.json; no symlink in it may lead out of it).
# Strict mode (KEYED_STRICT=true, the default under GitHub Actions; needs passwordless sudo) also
# runs the command as an unprivileged user, without network, with the checkout unreadable.
set -euo pipefail
cd "$(dirname "$0")/.."
repo=$PWD
usage() { echo "usage: $0 [--head] <model-check|graph|conformance> <command> [args...]" >&2; exit 2; }
source=worktree
if [[ ${1:-} == --head ]]; then source=head; shift; fi
[[ $# -ge 2 ]] || usage
mode=$1; shift
case $mode in
  model-check) carry=(.tools) ;;
  graph) carry=(.tools .tlc/graph) ;;
  conformance) carry=(node_modules .tlc/graph) ;;
  *) usage ;;
esac
strict=${KEYED_STRICT:-${GITHUB_ACTIONS:-false}}
user=keyed-run
start=$SECONDS
files=()
scripts/ci-key.sh "$mode" --files "$source" >/dev/null || exit 1
while IFS= read -r f; do files+=("$f"); done < <(scripts/ci-key.sh "$mode" --files "$source")
[[ ${#files[@]} -gt 0 ]] || { echo "keyed-run: no files for $mode" >&2; exit 1; }
tree=$(mktemp -d "/tmp/keyed-$mode.XXXXXX")
repo_mode=
as_root() { if [[ $strict == true ]]; then sudo -n "$@"; else "$@"; fi; }

restore() {
  local d
  [[ -n $repo_mode ]] && chmod "$repo_mode" "$repo"
  [[ $strict == true ]] && sudo -n chown -R "$(id -u):$(id -g)" "$tree"
  for d in "${carry[@]}"; do
    [[ -e $tree/$d || -L $tree/$d ]] || continue
    # The command could have replaced it; a symlink would lead the move back out of the tree.
    if [[ -L $tree/$d ]]; then echo "keyed-run: not restoring $d, which the run made a symlink" >&2; continue; fi
    if [[ -e $repo/$d ]]; then echo "keyed-run: replacing $d made outside the tree during the run" >&2; rm -rf "${repo:?}/$d"; fi
    mkdir -p "$(dirname "$repo/$d")"
    mv "$tree/$d" "$repo/$d"
  done
  [[ -n ${GITHUB_STEP_SUMMARY:-} && -f $tree/.summary ]] && cat "$tree/.summary" >> "$GITHUB_STEP_SUMMARY"
  rm -rf "$tree"
}
trap restore EXIT

if [[ $source == head ]]; then
  printf '%s\0' "${files[@]}" | GIT_LITERAL_PATHSPECS=1 xargs -0 git archive --format=tar HEAD -- | tar -x -C "$tree"
  origin="HEAD $(git rev-parse --short HEAD)"
else
  printf '%s\0' "${files[@]}" | tar -c --null -T - -f - | tar -x -C "$tree"
  origin="the working tree, $(git status --porcelain -- "${files[@]}" | wc -l) of them differing from HEAD"
fi
for d in "${carry[@]}"; do
  [[ -e $repo/$d ]] || continue
  [[ ! -L $repo/$d ]] || { echo "keyed-run: $d is a symlink, which would lead out of the tree" >&2; exit 1; }
  mkdir -p "$(dirname "$tree/$d")"
  mv "$repo/$d" "$tree/$d"
done
if [[ -n ${TLA2TOOLS:-} && $mode != conformance && ! -e $tree/.tools/tla2tools.jar ]]; then
  mkdir -p "$tree/.tools" && cp "$TLA2TOOLS" "$tree/.tools/tla2tools.jar"  # checked below
fi
if [[ -e $tree/.tools/tla2tools.jar ]]; then
  read -r _ sha < "$tree/scripts/tla2tools.lock"
  echo "$sha  $tree/.tools/tla2tools.jar" | sha256sum -c --quiet - || exit 1
fi
if [[ -d $tree/node_modules ]]; then
  node -e '
    const { readdirSync, readlinkSync } = require("node:fs"), { dirname, join, resolve, sep } = require("node:path");
    const root = resolve(process.argv[1]), out = [];
    for (const e of readdirSync(root, { recursive: true, withFileTypes: true }))
      if (e.isSymbolicLink()) {
        const link = join(e.parentPath, e.name), to = resolve(dirname(link), readlinkSync(link));
        if (!to.startsWith(root + sep)) out.push(`${link} -> ${to}`);
      }
    if (out.length) { console.error("keyed-run: symlinks in node_modules lead out of it:\n" + out.join("\n")); process.exit(1); }
  ' "$tree/node_modules"
fi
mkdir -p "$tree/.home" "$tree/.tmp"
path=$(tr ':' '\n' <<< "$PATH" | grep -v -e "^$repo/" -e "^$repo\$" -e '^\.' -e '^$' | paste -sd: -)
env=(env -i "PATH=$path" "HOME=$tree/.home" "TMPDIR=$tree/.tmp" LANG=C.UTF-8
  "CI=${CI:-}" "GITHUB_ACTIONS=${GITHUB_ACTIONS:-}" "GITHUB_STEP_SUMMARY=$tree/.summary")
cd "$tree"  # before the strict chown, after which only $user may enter it
if [[ $strict == true ]]; then
  id "$user" >/dev/null 2>&1 || sudo -n useradd --system --no-create-home --shell /usr/sbin/nologin "$user"
  sudo -n chown -R "$user:" "$tree"
  repo_mode=$(stat -c %a "$repo")
  chmod 700 "$repo"
  run=(sudo -n unshare --net -- setpriv --reuid="$user" --regid="$user" --clear-groups --)
  bound="as user $user, without network, the checkout unreadable"
else
  run=()
  bound="as $(id -un), not strict: the checkout by absolute path and the network stay reachable"
fi
echo "keyed-run: $mode tree of ${#files[@]} files from $origin, made in $((SECONDS - start))s at $tree; runs $bound"
status=0
${run[@]+"${run[@]}"} "${env[@]}" "$@" || status=$?
cd "$repo"
exit "$status"
