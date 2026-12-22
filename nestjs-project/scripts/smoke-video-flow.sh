#!/usr/bin/env bash
# Full-system smoke test of the Phase 03 pipeline against the running Compose stack:
# register -> confirm (via Mailpit) -> login -> create draft -> upload parts straight to
# MinIO through presigned URLs -> complete -> wait for the *video-worker container* ->
# stream (206) / download / thumbnail.
#
# Usage (stack up, from nestjs-project/):  ./scripts/smoke-video-flow.sh
# Needs on the host: bash, curl, python3. FFmpeg is taken from the nestjs-api container.
# Optional: SAMPLE_FILE=/path/video.mkv SAMPLE_CONTENT_TYPE=video/x-matroska to upload a
# bigger real video instead of the generated 4 s clip (the download is compared byte by byte).
set -euo pipefail

API="${API_URL:-http://localhost:3000}"
MAILPIT="${MAILPIT_URL:-http://localhost:8025}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

json() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
fail() { echo "SMOKE FAILED: $*" >&2; exit 1; }

EMAIL="smoke-$(date +%s)@example.com"
PASSWORD="password123"

echo "1. register + confirm + login ($EMAIL)"
curl -fsS -X POST "$API/auth/register" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" >/dev/null
TOKEN_CONFIRM=""
for _ in $(seq 1 20); do
  MSG_ID=$(curl -fsS "$MAILPIT/api/v1/search?query=to:$EMAIL" | json "(d['messages'] or [{'ID':''}])[0]['ID']")
  if [ -n "$MSG_ID" ]; then
    TOKEN_CONFIRM=$(curl -fsS "$MAILPIT/api/v1/message/$MSG_ID" \
      | python3 -c "import sys,json,re; t=json.load(sys.stdin)['Text']; print(re.search(r'token=([^\s&\"]+)', t).group(1))")
    break
  fi
  sleep 0.5
done
[ -n "$TOKEN_CONFIRM" ] || fail "confirmation e-mail not found in Mailpit"
curl -fsS "$API/auth/confirm-email?token=$TOKEN_CONFIRM" >/dev/null
ACCESS=$(curl -fsS -X POST "$API/auth/login" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" | json "d['access_token']")
AUTH="Authorization: Bearer $ACCESS"

CONTENT_TYPE="${SAMPLE_CONTENT_TYPE:-video/mp4}"
if [ -n "${SAMPLE_FILE:-}" ]; then
  echo "2. using SAMPLE_FILE=$SAMPLE_FILE"
  ln -s "$SAMPLE_FILE" "$WORK/smoke.mp4"
  FILENAME="$(basename "$SAMPLE_FILE")"
else
  echo "2. generate a real 4 s MP4 with the container's FFmpeg"
  docker compose exec -T nestjs-api ffmpeg -v error -y \
    -f lavfi -i testsrc=size=320x240:rate=25:duration=4 -f lavfi -i sine=frequency=440:duration=4 \
    -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest -movflags +faststart /tmp/smoke.mp4
  docker compose cp nestjs-api:/tmp/smoke.mp4 "$WORK/smoke.mp4" >/dev/null
  FILENAME="smoke.mp4"
fi
SIZE=$(wc -c < "$WORK/smoke.mp4" | tr -d ' ')

echo "3. create the draft ($SIZE bytes)"
CREATED=$(curl -fsS -X POST "$API/videos" -H "$AUTH" -H 'Content-Type: application/json' \
  -d "{\"filename\":\"$FILENAME\",\"contentType\":\"$CONTENT_TYPE\",\"sizeBytes\":$SIZE}")
PID=$(echo "$CREATED" | json "d['publicId']")
PART_SIZE=$(echo "$CREATED" | json "d['partSizeBytes']")
PARTS=$(echo "$CREATED" | json "d['partCount']")
echo "   publicId=$PID status=$(echo "$CREATED" | json "d['status']") parts=$PARTS partSize=$PART_SIZE"

echo "4. upload each part directly to object storage via presigned URL"
NUMS=$(python3 -c "print(','.join(str(i) for i in range(1, $PARTS + 1)))")
PRESIGNED=$(curl -fsS -X POST "$API/videos/$PID/upload/parts" -H "$AUTH" -H 'Content-Type: application/json' \
  -d "{\"partNumbers\":[$NUMS]}")
COMPLETE_BODY="$WORK/complete.json"
python3 - "$PRESIGNED" "$WORK/smoke.mp4" "$PART_SIZE" "$WORK" > "$WORK/upload.sh" <<'PY'
import json, sys
presigned, path, part_size, work = json.loads(sys.argv[1]), sys.argv[2], int(sys.argv[3]), sys.argv[4]
for p in presigned["parts"]:
    n = p["partNumber"]
    print(f"dd if='{path}' of='{work}/part{n}' bs={part_size} skip={n-1} count=1 2>/dev/null")
    print(f"curl -fsS -D '{work}/hdr{n}' -o /dev/null -X PUT --data-binary @'{work}/part{n}' '{p['url']}'")
    print(f"rm -f '{work}/part{n}'")
PY
bash "$WORK/upload.sh"
python3 - "$WORK" "$PARTS" > "$COMPLETE_BODY" <<'PY'
import json, re, sys
work, n = sys.argv[1], int(sys.argv[2])
parts = []
for i in range(1, n + 1):
    hdr = open(f"{work}/hdr{i}").read()
    parts.append({"partNumber": i, "etag": re.search(r'(?i)^etag:\s*(\S+)', hdr, re.M).group(1)})
print(json.dumps({"parts": parts}))
PY

echo "5. complete -> processing"
STATUS=$(curl -fsS -X POST "$API/videos/$PID/upload/complete" -H "$AUTH" -H 'Content-Type: application/json' \
  --data-binary @"$COMPLETE_BODY" | json "d['status']")
[ "$STATUS" = "processing" ] || fail "expected processing, got $STATUS"

echo "6. wait for the worker container"
for _ in $(seq 1 ${WAIT_SECONDS:-60}); do
  DETAIL=$(curl -fsS "$API/videos/$PID" -H "$AUTH")
  STATUS=$(echo "$DETAIL" | json "d['status']")
  [ "$STATUS" = "ready" ] || [ "$STATUS" = "error" ] && break
  sleep 1
done
[ "$STATUS" = "ready" ] || fail "video ended as '$STATUS': $(echo "$DETAIL" | json "d['errorMessage']")"
echo "   ready: duration=$(echo "$DETAIL" | json "d['durationSeconds']")s size=$(echo "$DETAIL" | json "d['metadata']['video']['width']")x$(echo "$DETAIL" | json "d['metadata']['video']['height']")"

echo "7. stream (Range), download, thumbnail - anonymous"
CODE=$(curl -sS -o "$WORK/range.bin" -w '%{http_code}' -H 'Range: bytes=0-99' "$API/videos/$PID/stream")
[ "$CODE" = "206" ] || fail "range request returned $CODE"
[ "$(wc -c < "$WORK/range.bin" | tr -d ' ')" = "100" ] || fail "range body is not 100 bytes"
cmp <(head -c 100 "$WORK/smoke.mp4") "$WORK/range.bin" || fail "range bytes differ"
curl -fsS -o "$WORK/download.mp4" "$API/videos/$PID/download"
cmp "$WORK/smoke.mp4" "$WORK/download.mp4" || fail "download differs from the uploaded file"
curl -fsS -o "$WORK/thumb.jpg" "$API/videos/$PID/thumbnail"
[ "$(head -c 2 "$WORK/thumb.jpg" | xxd -p)" = "ffd8" ] || fail "thumbnail is not a JPEG"

echo "SMOKE OK: draft -> processing -> ready, 206 streaming, download and thumbnail verified"
