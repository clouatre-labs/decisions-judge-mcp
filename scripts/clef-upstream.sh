#!/usr/bin/env bash
# Print "<blob sha> <path>" for each Clef file in cloudflare/cloudflare-docs. Usage: scripts/clef-upstream.sh > docs/clef-upstream.txt
set -euo pipefail

for dir in workers-ai-models docs/workers-ai/concepts; do
  gh api "repos/cloudflare/cloudflare-docs/contents/src/content/$dir" --jq '
    if length == 0 then error("empty listing") else .[] end
    | select(.name | test("^(clef[a-zA-Z0-9._-]*[.]json|decision-models[.]mdx)$"))
    | "\(.sha) \(.path)"'
done
