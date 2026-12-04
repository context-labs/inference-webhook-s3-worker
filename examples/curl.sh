#!/usr/bin/env bash
# Submit one group (one request, 1-50 images) to the async embeddings API.
# Pass https:// image URLs (recommended: small bodies, GPU workers fetch directly) or local image files.
# Usage:
#   INFERENCE_API_KEY=... INFERENCE_WEBHOOK_ID=... INFERENCE_MODEL=... ./curl.sh https://cdn.example.com/a.jpg https://cdn.example.com/b.jpg
#   INFERENCE_API_KEY=... INFERENCE_WEBHOOK_ID=... INFERENCE_MODEL=... ./curl.sh a.jpg b.jpg
# inference.net gives you the model id for your account.
# Use URLs or file names without quotes or backslashes.
set -euo pipefail
: "${INFERENCE_API_KEY:?set INFERENCE_API_KEY}" "${INFERENCE_WEBHOOK_ID:?set INFERENCE_WEBHOOK_ID}" "${INFERENCE_MODEL:?set INFERENCE_MODEL}"
[ $# -ge 1 ] && [ $# -le 50 ] || { echo "usage: $0 <1-50 https:// image URLs or local image files>" >&2; exit 2; }

API_URL="${INFERENCE_API_URL:-https://api.inference.net}/v1/async/group/embeddings"

mime_for() {
  case "${1##*.}" in
    png|PNG) echo "png" ;;
    webp|WEBP) echo "webp" ;;
    gif|GIF) echo "gif" ;;
    *) echo "jpeg" ;;
  esac
}

custom_id_for() {
  case "$1" in
    https://*) printf '%s' "${1%%\?*}" ;; # strip presigned query params from stored custom_ids
    *) basename "$1" ;;
  esac
}

body() {
  printf '{"webhook_id":"%s","requests":[{"model":"%s","encoding_format":"base64","input":[' "$INFERENCE_WEBHOOK_ID" "$INFERENCE_MODEL"
  sep=""
  for item in "$@"; do
    case "$item" in
      https://*)
        printf '%s[{"role":"user","content":[{"type":"image_url","image_url":{"url":"%s"}}]}]' "$sep" "$item"
        ;;
      *)
        printf '%s[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/%s;base64,' "$sep" "$(mime_for "$item")"
        base64 < "$item" | tr -d '\n'
        printf '"}}]}]'
        ;;
    esac
    sep=","
  done
  printf '],"metadata":{"custom_ids":['
  sep=""
  for item in "$@"; do printf '%s"%s"' "$sep" "$(custom_id_for "$item")"; sep=","; done
  printf ']}}]}'
}

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
body "$@" > "$tmp"

# Prints {"groupId":"...","groupSize":1}. The webhook arrives when the group is done.
# The same inputs sent again within 1 hour return the same group: the key is a hash of the body.
curl -sS --fail-with-body "$API_URL" \
  -H "Authorization: Bearer $INFERENCE_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(shasum -a 256 < "$tmp" | cut -d' ' -f1)" \
  -H "User-Agent: embeddings-submit/1.0" \
  --data-binary @"$tmp"
echo
