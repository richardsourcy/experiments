create extension if not exists pgcrypto;

create table if not exists public.study_sessions (
  id text primary key,
  active_topic_id text not null default 'general',
  active_model text not null default 'luna' check (active_model in ('luna', 'terra')),
  pending_candidate text,
  candidate_count integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.study_messages (
  id uuid primary key default gen_random_uuid(),
  session_id text not null references public.study_sessions(id) on delete cascade,
  ordinal integer not null,
  role text not null check (role in ('user', 'assistant')),
  content text not null default '',
  model_key text check (model_key in ('luna', 'terra')),
  topic_id text,
  routing_reason text,
  duration_ms integer,
  attempts integer,
  image_object_path text,
  image_name text,
  image_mime_type text,
  created_at timestamptz not null default now(),
  unique(session_id, ordinal)
);
create index if not exists study_messages_session_ordinal on public.study_messages(session_id, ordinal);

create table if not exists public.study_events (
  id bigint generated always as identity primary key,
  session_id text not null references public.study_sessions(id) on delete cascade,
  kind text not null,
  model_key text check (model_key in ('luna', 'terra')),
  topic_id text,
  routing_reason text,
  router_latency_ms integer,
  duration_ms integer,
  attempts integer,
  success boolean not null,
  created_at timestamptz not null default now()
);
create index if not exists study_events_model_created_at on public.study_events(model_key, created_at desc);

insert into storage.buckets (id, name, public) values ('study-uploads', 'study-uploads', false)
on conflict (id) do nothing;

-- All application access uses the service-role key on the server. No browser policy is created.
