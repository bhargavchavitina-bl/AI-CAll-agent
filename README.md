# AI Calling Agent

Real-time browser-to-AI voice customer-support agent built with React, Express, LiveKit Agents (Silero VAD + LiveKit Inference STT/TTS), Groq via LangChain.js, and Supabase pgvector.

## Architecture

- **Frontend (`client/`):** React.js (JavaScript, Vite) with React Router (`react-router-dom`) two-column sidebar dashboard:
  - **Test Agent (`/test`):** LiveKit WebRTC browser call with mic toggle, `"Thinking..."` / `"Speaking..."` indicators, live partial transcripts, and `SourceBadge` pills.
  - **Outbound Calls (`/outbound`):** Admin-protected SIP outbound calling form with client/server E.164 validation, fixed call purpose selector, consent gate, 2-second status polling (`Dialing` → `Ringing` → `Connected` → `Ended`/`Failed`), DND notice, and **Place another call** reset.
- **API Server (`server/`):** Node.js 20+ Express server (ES modules) providing rate-limited LiveKit token minting (`POST /api/token`), Supabase health checks (`GET /api/health`), ticket lookup (`GET /api/tickets/:id`), and `x-admin-key`-protected outbound SIP routes (`POST /api/calls`, `GET /api/calls/:id`).
- **Voice Worker (`agent/`):** LiveKit Agents worker (`@livekit/agents`, `agentName: 'telecom-agent'`) using Silero VAD (`@livekit/agents-plugin-silero`), configurable STT/TTS adapters (`livekit` Inference default), sentence-boundary streaming, VAD barge-in interruption, per-turn latency instrumentation, and Supabase persistence to `calls`.
- **RAG & Policy (`rag/`):** LangChain.js streaming chain backed by Groq (xAI Grok also supported via `LLM_PROVIDER=xai`), prewarmed Supabase pgvector retrieval, small-talk fast path, strict non-fabrication policy rules, and Zod-validated tools (`search_knowledge_base`, `check_network_status`, `create_ticket`).
- **Ingestion (`ingest/`):** Idempotent PDF pipeline (`pdf-parse`, heading/city-aware 150–350 word chunking, PII redaction, SHA-256 tracking, free local ONNX embeddings via `@huggingface/transformers`).

## Prerequisites

- Node.js 20+ and npm
- A Supabase project with `vector` extension enabled
- A LiveKit Cloud project (`LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`)
- A Groq API key (`GROQ_API_KEY`) — or xAI API key (`XAI_API_KEY`) if `LLM_PROVIDER=xai`

## Setup

1. **Install dependencies**
   ```bash
   npm install
   cd client && npm install && cd ..
   ```

2. **Configure environment**
   Copy `.env.example` to `.env` and fill in your credentials:
   ```bash
   cp .env.example .env
   ```
   Key variables:
   - `TURN_END_SILENCE_MS=500` — VAD end-of-turn silence threshold in milliseconds.
   - `LATENCY_DEBUG=false` — When `false`, logs one summary line per turn; when `true`, logs per-stage milestones.
   - `LLM_MODEL` — Active voice LLM model (falls back to `GROQ_MODEL` / `XAI_MODEL`).
   - `TTS_SPEED=1.0` — Speech rate multiplier for TTS models that support it (`0.7`–`1.2`, passed as `modelOptions.speed` for Cartesia Sonic-3).
   - `RETRIEVAL_TOP_K=3` — Number of knowledge chunks retrieved per query.
   - `ADMIN_API_KEY` — Minimum 32-character secret required in the `x-admin-key` header for `/api/calls*` routes (never exposed in `client/`).
   - `CALL_HOURS_START=09:00`, `CALL_HOURS_END=20:00`, `CALL_TIMEZONE=Asia/Kolkata` — Server-enforced outbound SIP calling window.
   - `DND_PROVIDER=none` — Pluggable DND checker (`none` logs/warns `not_checked`; `static` / future external API blocks listed numbers).
   - `LIVEKIT_SIP_OUTBOUND_TRUNK_ID` — Optional LiveKit SIP outbound trunk ID (`sip_not_configured` `202` response when empty).
   - `VITE_API_URL` — Express API base URL used by Vercel/production frontend builds.

3. **Create database schema**
   Open your Supabase Dashboard → **SQL Editor**, paste [db/schema.sql](db/schema.sql), and execute it.

4. **Place knowledge base PDFs in `docs/` and ingest**
   ```bash
   npm run ingest
   ```
   Re-running `npm run ingest` hashes each PDF, removes stale documents, and skips unchanged files with zero duplicates.

## Running Locally

Open three terminals from the repository root:

1. **Express API server (port `3001`)**
   ```bash
   npm run dev
   ```

2. **LiveKit voice agent worker**
   ```bash
   npm run agent
   ```

3. **React + Vite frontend (port `5173`)**
   ```bash
   cd client
   npm run dev
   ```

Open `http://localhost:5173`, click **Start call**, allow microphone access, and speak.

## How to Read the Latency Logs

Every voice turn logs an `INFO` JSON summary with a unique `turnId`:

```json
{
  "level": 30,
  "service": "ai-calling-agent",
  "turnId": "turn-a1b2c3d4",
  "vad_end": 0,
  "stt_final": 120,
  "rag_done": 7,
  "rag_chunks": 3,
  "llm_first_token": 533,
  "tts_first_audio": 498,
  "total_turn_ms": 1346,
  "slowest_stage": "llm_first_token",
  "slowest_stage_ms": 533,
  "msg": "Turn latency summary"
}
```

- `vad_end`: Baseline `0 ms` mark when the user stops speaking (VAD end-of-speech).
- `stt_final`: Milliseconds from `vad_end` until the final STT transcript arrives.
- `rag_done` & `rag_chunks`: Retrieval duration in milliseconds and number of chunks returned (`0 ms` / `0` for small-talk turns).
- `llm_first_token`: Milliseconds from RAG/STT completion until the first Groq token arrives.
- `tts_first_audio`: Milliseconds from the first LLM token until the first synthesized TTS audio frame is emitted.
- `total_turn_ms`: End-to-end turn latency (`tts_first_audio` minus `vad_end`).
- `slowest_stage` & `slowest_stage_ms`: Identifies the bottleneck stage for that turn.
- Set `LATENCY_DEBUG=true` in `.env` to emit individual per-stage `INFO` lines (`Turn stage latency`) alongside the summary.

## Deployment Region & Keeping the Worker Awake

- **Region:** Deploy the Express API server (`server/`) and the long-lived LiveKit voice worker (`agent/worker.js`) in **India (Mumbai/Hyderabad)** or **Singapore** to match the LiveKit Cloud project region (`India South`) and minimize audio/RPC round-trips.
- **Keep the worker & server awake (avoid cold starts):**
  - If hosting the Express API on a sleeping free-tier host (where cold requests exceed 5 seconds), either schedule an external monitor (e.g., UptimeRobot or cron) to ping `GET /api/health` every 10 minutes or use an always-on instance.
  - Do not host `agent/worker.js` on a sleeping free-tier instance or serverless platform (Vercel). Cold starts add several seconds to the first response. Run it as a persistent process with `pm2` or a container restart policy:
  ```bash
  # Example with pm2
  pm2 start server/index.js --name ai-calling-agent-api
  pm2 start "node agent/worker.js start" --name ai-calling-agent-worker
  pm2 save
  ```
- **Production `og:image`:** Once your frontend domain is finalized on Vercel, update `<meta property="og:image">` in [client/index.html](client/index.html) to the absolute URL (for example, `https://your-domain.example.com/favicon.svg`).

## Testing & Build

```bash
# Root unit & API tests
npm test

# Client unit tests & production build
cd client
npm test
npm run build
```

## Remaining TODOs

- **Additional KB PDFs:** Add any future plan/billing PDFs to `docs/` and run `npm run ingest`.
- **Authoritative Network Status Feed:** Replace the `check_network_status` stub in [rag/tools.js](rag/tools.js) with an official operator outage/maintenance API when available.
- **Live SIP Outbound Trunk & External DND Provider:** Set `LIVEKIT_SIP_OUTBOUND_TRUNK_ID` in `.env` for live PSTN dialing and wire a production DND registry API in [server/lib/phone.js](server/lib/phone.js).
- **External STT/TTS Adapters:** Wire direct provider plugins in [agent/providers/stt.js](agent/providers/stt.js) and [agent/providers/tts.js](agent/providers/tts.js) if switching away from `STT_PROVIDER=livekit` / `TTS_PROVIDER=livekit`.

## Adding `LIVEKIT_SIP_OUTBOUND_TRUNK_ID` Later

1. Create an outbound SIP trunk in **LiveKit Cloud → Telephony → Outbound Trunks** with your PSTN/SIP provider credentials and caller ID.
2. Copy the trunk ID (`ST_...`) and set `LIVEKIT_SIP_OUTBOUND_TRUNK_ID=ST_...` in the Express server's `.env` (or hosting environment).
3. Restart the Express API server (`npm run start`) and confirm the LiveKit voice worker (`agentName: 'telecom-agent'`) is running (`npm run agent`).
4. Before dialing real Indian customer numbers, configure an external DND provider in [server/lib/phone.js](server/lib/phone.js) (`DND_PROVIDER`) and verify calling hours (`09:00`–`20:00` IST).
5. Place a test call from **Outbound Calls** (`/outbound`) and confirm status transitions `Dialing` → `Ringing` → `Connected` → `Ended`.
