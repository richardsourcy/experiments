create table if not exists public.study_plans (
  id uuid primary key default gen_random_uuid(),
  session_id text not null references public.study_sessions(id) on delete cascade,
  version integer not null,
  status text not null default 'active' check (status in ('active', 'superseded', 'complete', 'rejected')),
  product_summary text not null default '',
  eligibility jsonb not null default '{"allowed": true, "reason": null}'::jsonb,
  plan jsonb not null,
  current_requirement_id text,
  replan_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(session_id, version)
);
create index if not exists study_plans_session_version on public.study_plans(session_id, version desc);

create table if not exists public.study_facts (
  id uuid primary key default gen_random_uuid(),
  session_id text not null references public.study_sessions(id) on delete cascade,
  plan_version integer not null,
  fact_key text not null,
  label text not null,
  value text not null,
  status text not null check (status in ('confirmed', 'inferred', 'market_guidance', 'unknown')),
  source text not null check (source in ('user', 'image', 'research', 'inference')),
  source_message_id uuid references public.study_messages(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(session_id, fact_key)
);
create index if not exists study_facts_session on public.study_facts(session_id, updated_at desc);

create table if not exists public.study_research_findings (
  id uuid primary key default gen_random_uuid(),
  session_id text not null references public.study_sessions(id) on delete cascade,
  plan_version integer not null,
  finding_id text not null,
  stream text not null,
  title text not null,
  detail text not null,
  why_it_matters text not null,
  priority text not null check (priority in ('essential', 'quote_affecting', 'optional')),
  source_label text not null,
  source_url text,
  source_type text not null,
  confidence text not null check (confidence in ('high', 'medium', 'low')),
  created_at timestamptz not null default now(),
  unique(session_id, plan_version, finding_id)
);
create index if not exists study_research_session on public.study_research_findings(session_id, plan_version desc);

create table if not exists public.study_turn_decisions (
  id uuid primary key default gen_random_uuid(),
  session_id text not null references public.study_sessions(id) on delete cascade,
  user_message_id uuid references public.study_messages(id) on delete set null,
  assistant_message_id uuid references public.study_messages(id) on delete set null,
  plan_id uuid references public.study_plans(id) on delete set null,
  plan_version integer,
  requirement_id text,
  proposed_status text,
  applied_status text,
  model_key text check (model_key in ('luna', 'terra')),
  decision_reason text,
  needs_replan boolean not null default false,
  replan_reason text,
  context_snapshot jsonb not null default '{}'::jsonb,
  fact_updates jsonb not null default '[]'::jsonb,
  planner_latency_ms integer not null default 0,
  research_latency_ms integer not null default 0,
  response_latency_ms integer not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists study_turn_decisions_session on public.study_turn_decisions(session_id, created_at desc);

alter table public.study_sessions add column if not exists current_plan_id uuid references public.study_plans(id) on delete set null;
alter table public.study_sessions add column if not exists plan_version integer not null default 0;
alter table public.study_sessions add column if not exists active_requirement_id text;
