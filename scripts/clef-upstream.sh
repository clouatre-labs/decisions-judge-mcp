#!/usr/bin/env bash
# Print "<blob sha> <path>" for each Clef file in cloudflare/cloudflare-docs. Usage: scripts/clef-upstream.sh > docs/clef-upstream.txt
set -euo pipefail

gh api "repos/cloudflare/cloudflare-docs/git/trees/production?recursive=1" --jq '
  if .truncated then error("truncated listing") else . end
  | [.tree[] | select(.type == "blob" and (.path | test("^src/content/[a-zA-Z0-9._/-]*(clef|decision-models)[a-zA-Z0-9._/-]*$")))]
  | if length == 0 then error("no Clef files") else .[] end
  | "\(.sha) \(.path)"'
