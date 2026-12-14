-- Indian Telecom Voice Agent Schema (Supabase Postgres + pgvector)
-- Note: vector(384) matches the default free local embedding model (Xenova/bge-small-en-v1.5).
-- If switching EMBEDDING_PROVIDER to OpenAI text-embedding-3-small, alter vector(384) to vector(1536).

create extension if not exists vector;
create extension if not exists pgcrypto;

-- 1. Knowledge base chunks
create table if not exists public.knowledge_chunks (
  id uuid primary key default gen_random_uuid(),
  content text not null,
  embedding vector(384) not null,
  metadata jsonb not null default '{}'::jsonb,
  source_file text not null,
  source_hash text not null,
  page integer not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_knowledge_chunks_embedding_hnsw
  on public.knowledge_chunks
  using hnsw (embedding vector_cosine_ops);

create index if not exists idx_knowledge_chunks_metadata_gin
  on public.knowledge_chunks
  using gin (metadata);

create index if not exists idx_knowledge_chunks_source_file
  on public.knowledge_chunks (source_file);

-- 2. Support tickets
create table if not exists public.tickets (
  id uuid primary key default gen_random_uuid(),
  city text not null,
  locality text not null,
  operator text not null,
  symptom text not null,
  time_observed text not null,
  indoor_outdoor text not null,
  device_model text,
  tests_performed text,
  customer_impact text,
  status text not null default 'open',
  created_at timestamptz not null default now()
);

create index if not exists idx_tickets_created_at
  on public.tickets (created_at desc);

-- 3. Ingestion tracking table for idempotency
create table if not exists public.ingest_files (
  source_file text primary key,
  source_hash text not null,
  chunk_count integer not null,
  ingested_at timestamptz not null default now()
);

-- 4. Row Level Security & explicit service_role grants
alter table public.knowledge_chunks enable row level security;
alter table public.tickets enable row level security;
alter table public.ingest_files enable row level security;

grant usage on schema public to service_role;
grant all privileges on table public.knowledge_chunks, public.tickets, public.ingest_files to service_role;

drop policy if exists service_role_all_knowledge_chunks on public.knowledge_chunks;
create policy service_role_all_knowledge_chunks
  on public.knowledge_chunks
  for all
  to service_role
  using (true)
  with check (true);

drop policy if exists service_role_all_tickets on public.tickets;
create policy service_role_all_tickets
  on public.tickets
  for all
  to service_role
  using (true)
  with check (true);

drop policy if exists service_role_all_ingest_files on public.ingest_files;
create policy service_role_all_ingest_files
  on public.ingest_files
  for all
  to service_role
  using (true)
  with check (true);

-- 5. Transactional chunk replacement for idempotent re-ingestion
create or replace function public.replace_document_chunks(
  p_source_file text,
  p_source_hash text,
  p_chunks jsonb
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  inserted_count integer := 0;
begin
  delete from public.knowledge_chunks
  where source_file = p_source_file;

  insert into public.knowledge_chunks (
    content,
    embedding,
    metadata,
    source_file,
    source_hash,
    page
  )
  select
    item->>'content',
    (item->>'embedding')::vector(384),
    coalesce(item->'metadata', '{}'::jsonb),
    p_source_file,
    p_source_hash,
    (item->>'page')::integer
  from jsonb_array_elements(p_chunks) as item;

  get diagnostics inserted_count = row_count;

  insert into public.ingest_files (source_file, source_hash, chunk_count, ingested_at)
  values (p_source_file, p_source_hash, inserted_count, now())
  on conflict (source_file) do update
    set source_hash = excluded.source_hash,
        chunk_count = excluded.chunk_count,
        ingested_at = excluded.ingested_at;

  return inserted_count;
end;
$$;

-- 6. Semantic similarity search with optional JSONB metadata containment filter
create or replace function public.match_knowledge_chunks(
  query_embedding vector(384),
  match_count integer default 5,
  filter jsonb default '{}'::jsonb
)
returns table (
  id uuid,
  content text,
  metadata jsonb,
  source_file text,
  source_hash text,
  page integer,
  similarity double precision
)
language sql
stable
security definer
set search_path = public
as $$
  select
    kc.id,
    kc.content,
    kc.metadata,
    kc.source_file,
    kc.source_hash,
    kc.page,
    1 - (kc.embedding <=> query_embedding) as similarity
  from public.knowledge_chunks kc
  where (filter = '{}'::jsonb or kc.metadata @> filter)
  order by kc.embedding <=> query_embedding
  limit match_count;
$$;

grant execute on function public.replace_document_chunks(text, text, jsonb) to service_role;
grant execute on function public.match_knowledge_chunks(vector(384), integer, jsonb) to service_role;

-- 7. Calls & live call turns (dashboard history + outbound SIP tracking)
create table if not exists public.calls (
  id uuid primary key default gen_random_uuid(),
  room_name text unique not null,
  direction text not null check (direction in ('test', 'outbound')),
  phone_masked text,
  phone_hash text,
  purpose text,
  customer_first_name text,
  status text not null default 'dialing',
  outcome text,
  failure_reason text,
  started_at timestamptz default now(),
  answered_at timestamptz,
  ended_at timestamptz,
  duration_seconds int,
  dnd_status text default 'not_checked',
  consent_recorded boolean not null default false
);

create index if not exists idx_calls_started_at
  on public.calls (started_at desc);

create index if not exists idx_calls_phone_hash
  on public.calls (phone_hash);

create table if not exists public.call_turns (
  id uuid primary key default gen_random_uuid(),
  call_id uuid references public.calls(id) on delete cascade,
  turn_index int not null,
  speaker text not null check (speaker in ('customer', 'agent')),
  text text not null,
  sources jsonb default '[]'::jsonb,
  latency_ms int,
  created_at timestamptz default now(),
  unique (call_id, turn_index)
);

create index if not exists idx_call_turns_call_id
  on public.call_turns (call_id, turn_index);

alter table public.calls enable row level security;
alter table public.call_turns enable row level security;

grant all privileges on table public.calls, public.call_turns to service_role;

drop policy if exists service_role_all_calls on public.calls;
create policy service_role_all_calls
  on public.calls
  for all
  to service_role
  using (true)
  with check (true);

drop policy if exists service_role_all_call_turns on public.call_turns;
create policy service_role_all_call_turns
  on public.call_turns
  for all
  to service_role
  using (true)
  with check (true);
