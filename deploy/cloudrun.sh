#!/usr/bin/env bash
# Deploy Film Study to Google Cloud Run (one-time setup + every redeploy). Run from the repo root:
#   PROJECT=<project-id> deploy/cloudrun.sh            (REGION and BUCKET optional)
# Before the first run: gcloud auth login, and put the OpenAI key in Secret Manager yourself (see README below).
#
# What it sets up: the APIs, a private bucket (the app's data folder, mounted at /data), the study password and a
# secret for participant codes in Secret Manager, access for the service's account, and the service itself
# (one instance at most, so writes never race; scales to zero when idle).
set -euo pipefail
command -v gcloud >/dev/null || PATH="$HOME/google-cloud-sdk/bin:$PATH"  # installed from Google's download, not on PATH
# gcloud's bundled Python 3.14 crashes in parallel copies ('Lock' object has no attribute 'is_fork_ctx'): use 3.11
[ -z "${CLOUDSDK_PYTHON:-}" ] && [ -x memory-palace/.venv/bin/python ] && export CLOUDSDK_PYTHON="$PWD/memory-palace/.venv/bin/python"
: "${PROJECT:?set PROJECT=<your project id>}"
REGION="${REGION:-us-central1}"
BUCKET="${BUCKET:-${PROJECT}-film-study-data}"
SERVICE="${SERVICE:-film-study}"
gc() { gcloud --project "$PROJECT" "$@"; }

echo "== APIs"
gc services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com storage.googleapis.com

echo "== bucket gs://$BUCKET (private)"
gc storage buckets describe "gs://$BUCKET" >/dev/null 2>&1 \
  || gc storage buckets create "gs://$BUCKET" --location "$REGION" --uniform-bucket-level-access --public-access-prevention

echo "== secrets"
gc secrets describe openai-key >/dev/null 2>&1 || { echo "Missing secret openai-key: create it first (see the end of this file)."; exit 1; }
gc secrets describe study-password >/dev/null 2>&1 || {
  read -r -s -p "Researcher password for the console: " PW; echo
  printf '%s' "$PW" | gc secrets create study-password --data-file=-
}
gc secrets describe study-secret >/dev/null 2>&1 \
  || openssl rand -base64 32 | tr -d '\n' | gc secrets create study-secret --data-file=-

echo "== access for the service's account"
NUM=$(gc projects describe "$PROJECT" --format='value(projectNumber)')
SA="${NUM}-compute@developer.gserviceaccount.com"
for s in openai-key study-password study-secret; do
  gc secrets add-iam-policy-binding "$s" --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor >/dev/null
done
gc storage buckets add-iam-policy-binding "gs://$BUCKET" --member "serviceAccount:$SA" --role roles/storage.objectAdmin >/dev/null
# new projects: the same account builds the image from source (Cloud Build), which needs these
for r in roles/run.builder roles/serviceusage.serviceUsageConsumer; do
  gc projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role "$r" --condition=None >/dev/null
done

echo "== build and deploy (Cloud Build, from this folder; data/ and keys are excluded by .dockerignore)"
gc run deploy "$SERVICE" --source . --region "$REGION" --quiet \
  --allow-unauthenticated \
  --execution-environment gen2 --cpu 2 --memory 2Gi --timeout 3600 \
  --min-instances 0 --max-instances 1 --concurrency 40 \
  --set-env-vars "PALACE_DATA_DIR=/data,REFLECTION_PROVIDER=openai" \
  --set-secrets "OPENAI_API_KEY=openai-key:latest,STUDY_PASSWORD=study-password:latest,STUDY_SECRET=study-secret:latest" \
  --add-volume "name=data,type=cloud-storage,bucket=$BUCKET" --add-volume-mount "volume=data,mount-path=/data"

echo
echo "Done. Console: $(gc run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')/?view=console"
echo "Copy the processed films up with: BUCKET=$BUCKET deploy/publish.sh"

# The OpenAI key, once, by you (it is read from .env.local and never shown):
#   grep '^OPENAI_API_KEY=' .env.local | cut -d= -f2- | tr -d '"\n' | gcloud --project <id> secrets create openai-key --data-file=-
# --allow-unauthenticated lets browsers reach the app; the app itself asks for the password (server/auth.ts).
