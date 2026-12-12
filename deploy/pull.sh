#!/usr/bin/env bash
# Bring what participants did in the hosted app back to this computer (sessions, questionnaire answers, insights).
#   BUCKET=<bucket> deploy/pull.sh
set -euo pipefail
command -v gcloud >/dev/null || PATH="$HOME/google-cloud-sdk/bin:$PATH"  # installed from Google's download, not on PATH
# gcloud's bundled Python 3.14 crashes in parallel copies ('Lock' object has no attribute 'is_fork_ctx'): use 3.11
[ -z "${CLOUDSDK_PYTHON:-}" ] && [ -x memory-palace/.venv/bin/python ] && export CLOUDSDK_PYTHON="$PWD/memory-palace/.venv/bin/python"
# gsutil, not `gcloud storage`: the latter crashes on this Mac ('Lock' object has no attribute 'is_fork_ctx')
gsu() { gsutil -q "$@"; }
: "${BUCKET:?set BUCKET=<bucket>}"
mkdir -p data/sessions data/pilot/surveys data/user-memories data/datasets/pilot/profiles
gsu rsync -r "gs://$BUCKET/sessions" data/sessions
gsu rsync -r "gs://$BUCKET/pilot/surveys" data/pilot/surveys
gsu rsync -r "gs://$BUCKET/user-memories" data/user-memories || true
gsu rsync -r "gs://$BUCKET/datasets/pilot/profiles" data/datasets/pilot/profiles
echo "Pulled from gs://$BUCKET"
