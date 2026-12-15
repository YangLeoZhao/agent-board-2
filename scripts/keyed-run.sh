#!/usr/bin/env bash
# Run a command in a tree that holds only the inputs of one CI key (issue #169), so that a read
# of a file outside the key fails because the file is not there, however the read is spelled.
#   scripts/keyed-run.sh [--head] <model-check|graph|conformance> <command> [args...]
# The tree holds exactly the files `scripts/ci-key.sh <mode> --files` lists: from the working
# tree by default (tracked and untracked files as they are on disk, so uncommitted edits are
# tested), or with --head written from HEAD's blobs (git cat-file: no .gitattributes, filters, eol
# or export-subst applied), the files the key hashes (CI). The tree's file list must equal the
# key's, and with --head every file's hash must equal HEAD's. A keyed symlink is refused.
# Derived inputs are moved in and back out afterwards:
# .tools (its jar is checked against scripts/tla2tools.lock), .tlc/graph (made by the graph key,
# whose files are a subset of the conformance key's) and node_modules (npm ci of the keyed
# package-lock.json; no symlink in it may lead out of it).
# Strict mode (KEYED_STRICT=true, the default under GitHub Actions; needs passwordless sudo) also
# runs the command as an unprivileged user, without network, with the checkout unreadable and a
# private /tmp, /var/tmp and /dev/shm; every process of that user is killed before it ends, and
# strict runs on one machine wait for each other (flock).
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
locked=false
as_root() { if [[ $strict == true ]]; then sudo -n "$@"; else "$@"; fi; }

restore() {
  local d i
  if [[ $locked == true ]]; then  # only the run holding the lock may kill $user's processes
    for i in 1 2 3 4 5 6 7 8 9 10; do
      sudo -n pkill -KILL -u "$user" || true
      pgrep -u "$user" >/dev/null || break
      sleep 0.5
    done
    if pgrep -u "$user" >/dev/null; then echo "keyed-run: processes of $user survive; leaving the checkout unreadable" >&2; exit 1; fi
  fi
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
if [[ $strict == true ]]; then
  # Strict runs share $user, whose processes restore() kills, and move the checkout's derived
  # inputs: one at a time per machine, from before the first move until everything is restored.
  [[ -e /tmp/keyed-run.lock ]] || : > /tmp/keyed-run.lock
  exec 9< /tmp/keyed-run.lock  # read-only: whoever created the file, everyone can lock it
  flock 9
  locked=true
fi

if [[ $source == head ]]; then
  GIT_LITERAL_PATHSPECS=1 git -c core.quotePath=false ls-tree -r HEAD -- "${files[@]}" > "$tree/.keyed-ls-tree"
  while IFS=$'\t' read -r meta f; do
    read -r fmode _ sha <<< "$meta"
    mkdir -p "$(dirname "$tree/$f")"
    case $fmode in
      100644|100755) git cat-file blob "$sha" > "$tree/$f"; [[ $fmode == 100644 ]] || chmod +x "$tree/$f" ;;
      *) echo "keyed-run: $f has mode $fmode (120000 is a symlink); a keyed tree holds only files" >&2; exit 1 ;;
    esac
  done < "$tree/.keyed-ls-tree"
  origin="HEAD $(git rev-parse --short HEAD)"
else
  for f in "${files[@]}"; do  # checked at the source: tar may rewrite a link on the way
    if [[ -L $f ]]; then echo "keyed-run: $f is a symlink; a keyed tree holds none" >&2; exit 1; fi
  done
  printf '%s\0' "${files[@]}" | tar -c --null -T - -f - | tar -x -C "$tree"
  origin="the working tree, $(git status --porcelain -- "${files[@]}" | wc -l) of them differing from HEAD"
fi
built=$(cd "$tree" && find . \( -type f -o -type l \) ! -name .keyed-ls-tree -print | sed 's#^\./##' | LC_ALL=C sort)
if [[ $built != "$(printf '%s\n' "${files[@]}" | LC_ALL=C sort)" ]]; then
  echo "keyed-run: the tree differs from the key's files:" >&2
  diff <(printf '%s\n' "${files[@]}" | LC_ALL=C sort) <(printf '%s\n' "$built") >&2 || true
  exit 1
fi
if [[ $source == head ]]; then
  while IFS=$'\t' read -r meta f; do
    read -r _ _ sha <<< "$meta"
    got=$(git hash-object --no-filters "$tree/$f")
    [[ $got == "$sha" ]] || { echo "keyed-run: $f in the tree differs from HEAD's blob" >&2; exit 1; }
  done < "$tree/.keyed-ls-tree"
  rm "$tree/.keyed-ls-tree"
fi
# No keyed file may be a symlink: a chain of links can lead out of the tree even when each one,
# read alone, stays inside it, and the repository has none.
for f in "${files[@]}"; do
  if [[ -L $tree/$f ]]; then echo "keyed-run: $f is a symlink; a keyed tree holds none" >&2; exit 1; fi
done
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
mkdir -p "$tree/.home"; printf "%s\n" "${files[@]}" > "$tree/.home/keyed-files"
env=(env -i "PATH=$path" "HOME=$tree/.home" "TMPDIR=$tree/.tmp" LANG=C.UTF-8 "KEYED_FILES=$tree/.home/keyed-files"
  "CI=${CI:-}" "GITHUB_ACTIONS=${GITHUB_ACTIONS:-}" "GITHUB_STEP_SUMMARY=$tree/.summary")
cd "$tree"  # before the strict chown, after which only $user may enter it
if [[ $strict == true ]]; then
  id "$user" >/dev/null 2>&1 || sudo -n useradd --system --no-create-home --shell /usr/sbin/nologin "$user"
  sudo -n chown -R "$user:" "$tree"
  repo_mode=$(stat -c %a "$repo")
  chmod 700 "$repo"
  # In a private mount namespace: fresh /tmp, /var/tmp and /dev/shm, with the tree bound back at its path.
  inner='set -e; t=$1 u=$2; shift 2; mount --make-rprivate /; mount --bind "$t" /mnt
    for d in /tmp /var/tmp /dev/shm; do mount -t tmpfs -o mode=1777 tmpfs "$d"; done
    mkdir -p "$t"; mount --bind /mnt "$t"; umount /mnt; cd "$t"
    exec setpriv --reuid="$u" --regid="$u" --clear-groups -- "$@"'
  run=(sudo -n unshare --net --mount -- bash -c "$inner" _ "$tree" "$user")
  bound="as user $user, without network, the checkout unreadable, private /tmp"
else
  run=()
  bound="as $(id -un), not strict: the checkout by absolute path and the network stay reachable"
fi
echo "keyed-run: $mode tree of $(wc -l <<< "$built") files (equal to the key's) from $origin, made in $((SECONDS - start))s at $tree; runs $bound"
status=0
${run[@]+"${run[@]}"} "${env[@]}" "$@" 9>&- || status=$?
cd "$repo"
exit "$status"
