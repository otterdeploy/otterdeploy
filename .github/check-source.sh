#!/usr/bin/env bash
set -euo pipefail
# Print filenames only. A matching line can contain a large encoded payload.
pattern='eval[[:space:]]*\([[:space:]]*atob[[:space:]]*\(|global[.]x[[:space:]]*=|[[:blank:]]{200}'
if git grep -IlE "$pattern" HEAD -- '*.ts' '*.tsx' '*.js' '*.jsx' '*.cjs' '*.mjs' '*.mts' '*.cts'; then
  echo '::error::Review possible hidden loader or excessive whitespace in the files above.'
  exit 1
else
  status=$?
  # git grep returns 1 for no matches. Other errors must fail CI.
  if [[ $status != 1 ]]; then exit "$status"; fi
fi
