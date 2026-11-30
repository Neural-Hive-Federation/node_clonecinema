-- ===========================================================================
-- 🦅 CLONECINEMA — TABLA: SCOUT_WINNERS (Radar de Virales Fénix)
-- ===========================================================================

create table if not exists public.scout_winners (
  id text primary key,
  youtube_id text,
  title text not null,
  author text not null,
  platform text not null default 'tiktok',
  url text not null,
  niche text default 'Radar Social: Tendencias Globales',
  views text,
  likes text,
  duration integer default 15,
  upload_date text,
  thumbnail text,
  hook_type text,
  hook_description text,
  recommended_concept text,
  viral_score numeric(5,2) default 90.00,
  status text not null default 'available' check (status in ('available', 'in_production', 'cloned')),
  analytics jsonb default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists scout_winners_viral_score_idx on public.scout_winners (viral_score desc);
create index if not exists scout_winners_status_idx on public.scout_winners (status);
create index if not exists scout_winners_created_at_idx on public.scout_winners (created_at desc);

-- Políticas RLS abiertas para lectura del radar y escritura de servicios
alter table public.scout_winners enable row level security;

create policy "scout_winners_public_read" on public.scout_winners
  for select using (true);

create policy "scout_winners_service_all" on public.scout_winners
  for all using (true) with check (true);
