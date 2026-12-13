# Indian Telecom Services AI Voice Calling Agent

Real-time browser-to-AI voice customer-support agent for Indian telecom inquiries (mobile internet troubleshooting, plans, billing, and support ticket creation).

## Architecture

- **Frontend (`client/`):** React.js (JavaScript, Vite) using `@livekit/components-react` for live WebRTC audio, mic toggle, agent-speaking status, real-time transcript, and knowledge-base `SourceBadge` pills.
- **API Server (`server/`):** Node.js 20+ Express server (ES modules) providing rate-limited LiveKit token minting (`POST /api/token`), Supabase health checks (`GET /api/health`), and read-only ticket lookup (`GET /api/tickets/:id`).
- **Voice Worker (`agent/`):** LiveKit Agents worker (`@livekit/agents`) using Silero VAD (`@livekit/agents-plugin-silero`), LiveKit Inference streaming STT & TTS, sentence-boundary streaming, VAD barge-in interruption, and per-stage latency logging.
- **RAG & Policy (`rag/`):** LangChain.js streaming chain backed by Groq (`openai/gpt-oss-20b` via OpenAI-compatible endpoint; xAI Grok also supported via `LLM_PROVIDER=xai`), Supabase Postgres + pgvector similarity search, strict non-fabrication policy rules, and Zod-validated tools (`search_knowledge_base`, `check_network_status`, `create_ticket`).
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
   Defaults use free local ONNX embeddings (`EMBEDDING_PROVIDER=local`, `Xenova/bge-small-en-v1.5`, 384 dims), `LLM_PROVIDER=groq`, `STT_PROVIDER=livekit`, and `TTS_PROVIDER=livekit`.

3. **Create database schema**
   Open your Supabase Dashboard → **SQL Editor**, paste [db/schema.sql](db/schema.sql), and execute it.

4. **Place knowledge base PDFs in `docs/` and ingest**
   ```bash
   npm run ingest
   ```
   Re-running `npm run ingest` hashes each PDF and skips unchanged files with zero duplicates.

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

- **Additional KB PDFs:** Add `lauki-billing-faq.pdf`, `lauki-network-coverage.pdf`, and `lauki-plans.pdf` to `docs/` when available and run `npm run ingest`.
- **Authoritative Network Status Feed:** Replace the `check_network_status` stub in [rag/tools.js](rag/tools.js) with an official operator outage/maintenance API when available.
- **Optional Call Transcript Persistence:** Enable transcript persistence in Supabase if moving beyond testing mode.
- **External STT/TTS Adapters:** Wire direct provider plugins in [agent/providers/stt.js](agent/providers/stt.js) and [agent/providers/tts.js](agent/providers/tts.js) if switching away from `STT_PROVIDER=livekit` / `TTS_PROVIDER=livekit`.
