#!/usr/bin/env bash
# Downloads RisuRealm cards into data/realm/<id>/ (kept out of git: other people's work) and extracts card.json.
#   scripts/realm-fetch.sh <card id> [...]   — ids: docs/research/data/realm-cards.json
# The download is untrusted data: the extractor only reads the PNG chunk or the zip entry, and Python runs isolated (-I).
set -euo pipefail
for id in "$@"; do
  mkdir -p "data/realm/$id"
  curl -sS -m 120 -H "x-risu-api-version: 4" -o "data/realm/$id/raw" "https://realm.risuai.net/api/v1/download/dynamic/$id?cors=true"
  python3 -I scripts/realm_extract.py "data/realm/$id/"
  rm -f "data/realm/$id/raw"
done
