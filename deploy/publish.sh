#!/usr/bin/env bash
# Copy what the hosted app needs from this computer to its bucket, after processing a film. Run from the repo root:
#   BUCKET=<bucket> deploy/publish.sh
# Goes up: the processed films (days, stills, clips, profiles), the questionnaire answers, and the film files
# themselves (only data/pilot/raw/*/*/film*/ videos, for the stills and clips the agent cuts). Zoom, webcam and
# watch recordings stay here. Nothing in the bucket is deleted, so sessions made in the hosted app are safe.
set -euo pipefail
command -v gcloud >/dev/null || PATH="$HOME/google-cloud-sdk/bin:$PATH"  # installed from Google's download, not on PATH
# gcloud's bundled Python 3.14 crashes in parallel copies ('Lock' object has no attribute 'is_fork_ctx'): use 3.11
[ -z "${CLOUDSDK_PYTHON:-}" ] && [ -x memory-palace/.venv/bin/python ] && export CLOUDSDK_PYTHON="$PWD/memory-palace/.venv/bin/python"
# gsutil, not `gcloud storage`: the latter crashes on this Mac ('Lock' object has no attribute 'is_fork_ctx')
gsu() { gsutil -q "$@"; }
: "${BUCKET:?set BUCKET=<the bucket deploy/cloudrun.sh made>}"
D=data
# Profiles, sessions and saved memories change in the hosted app (insights, new participants, reflections), so the
# bucket's copies win: only files it doesn't have yet go up (cp -n). Run deploy/pull.sh first to bring them down.
gsu rsync -r -x '^profiles/' "$D/datasets/pilot" "gs://$BUCKET/datasets/pilot"
[ -d "$D/datasets/pilot/profiles" ] && gsu cp -n -r "$D/datasets/pilot/profiles" "gs://$BUCKET/datasets/pilot/"
[ -d "$D/pilot/surveys" ] && gsu cp -n -r "$D/pilot/surveys" "gs://$BUCKET/pilot/"
[ -d "$D/sessions" ] && gsu cp -n -r "$D/sessions" "gs://$BUCKET/"
[ -d "$D/user-memories" ] && gsu cp -n -r "$D/user-memories" "gs://$BUCKET/"
find "$D/pilot/raw" -path '*/film[0-9]*/*' -type f \( -iname '*.mp4' -o -iname '*.mkv' -o -iname '*.mov' -o -iname '*.webm' \) -print0 2>/dev/null |
  while IFS= read -r -d '' f; do
    gsu cp -n "$f" "gs://$BUCKET/${f#"$D"/}"
  done
echo "Published to gs://$BUCKET"
