#!/usr/bin/env bash
# The text budget: prose stays short, or CI fails. Detail belongs in specs and code.
set -euo pipefail
cd "$(dirname "$0")/.."
fail=0 total=0
while IFS= read -r f; do
  case $f in
    research/*) continue ;;  # reference studies that informed the design, not product docs
    docs/architecture.md)
      # Formal exemption (D1, decided by Leo, Dec 6, 2026): the foundation
      # design doc gets its own 2,000-line cap and is excluded from the
      # 250-line total. EXPIRES 2027-06-30: after that date this arm falls
      # through to the normal 60-line budget until deliberately renewed.
      if [[ $(date +%F) < "2027-07-01" ]]; then
        n=$(wc -l < "$f")
        if (( n > 2000 )); then echo "::error file=$f::$f has $n lines; its exempted budget is 2000 (exemption expires 2027-06-30)"; fail=1; fi
        continue
      fi
      max=60 ;;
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
