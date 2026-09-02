alter table public.study_messages
  add column if not exists perceived_duration_ms integer;

alter table public.study_events
  add column if not exists perceived_duration_ms integer;

alter table public.study_turn_decisions
  add column if not exists perceived_response_latency_ms integer;

comment on column public.study_messages.duration_ms is
  'Total work time for the response, including background preparation when first surfaced.';

comment on column public.study_messages.perceived_duration_ms is
  'User-visible wait after sending the message; populated only when background-prepared work is first surfaced.';
