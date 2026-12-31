#!/usr/bin/env bash
# The text budget: prose stays short, or CI fails. Detail belongs in specs and code.
set -euo pipefail
cd "$(dirname "$0")/.."
fail=0 total=0
while IFS= read -r f; do
  case $f in
    crafting/*) continue ;;  # the crafting tools' own manuals, not the factory's docs
    research/*) continue ;;  # reference studies that informed the design, not product docs
    README.md) max=30 ;;
    CLAUDE.md) max=15 ;;
    DESIGN.md) max=160 ;;
    prompts/*) max=60 ;;
    *.md) max=60 ;;
    *) continue ;;
  esac
  n=$(wc -l < "$f")
  [[ $f == *.md ]] && total=$((total + n))
  if (( n > max )); then echo "::error file=$f::$f has $n lines; its budget is $max"; fail=1; fi
done < <(git ls-files)
if (( total > 250 )); then echo "::error::markdown has $total lines; the budget is 250"; fail=1; fi
echo "markdown: $total of 250 lines"
exit $fail
