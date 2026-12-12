# Film Study, hosted (Google Cloud Run). The web app + API (Node), the reflection agent (Python + smolagents) and ffmpeg
# for the stills and clips the agent cuts. Data is not in the image: PALACE_DATA_DIR (/data) is a Cloud Storage bucket
# mounted by Cloud Run (see deploy/cloudrun.sh). Recording and processing stay on the lab computer
# (deploy/publish.sh copies processed films up).
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Python: only what the agent and the questionnaire scorer need
RUN python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir "smolagents[openai]>=1.26" "numpy>=1.26"

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

ENV NODE_ENV=production \
    PORT=8080 \
    PALACE_DATA_DIR=/data \
    PILOT_PYTHON=/opt/venv/bin/python \
    PYTHONPATH=/app/memory-palace \
    FFMPEG=/usr/bin/ffmpeg

EXPOSE 8080
CMD ["npx", "tsx", "server/start.ts"]
