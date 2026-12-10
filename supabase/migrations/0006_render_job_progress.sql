-- ===========================================================================
-- CLONECINEMA — PROGRESO DE RENDER PERSISTIDO EN ai_jobs (modo RPG)
-- Permite que GET /api/modes/rpg/status/:jobId responda desde la base de datos
-- aunque el servidor local se haya reiniciado durante un render largo.
-- ===========================================================================

alter table if exists public.ai_jobs
  add column if not exists phase text,
  add column if not exists progress integer not null default 0,
  add column if not exists metadata jsonb not null default '{}'::jsonb;

-- Búsqueda rápida de renders RPG en curso o terminados.
create index if not exists ai_jobs_phase_idx
  on public.ai_jobs (phase)
  where phase is not null;

comment on column public.ai_jobs.phase is 'Fase del render (assets, audio, video, assembly, completed, failed).';
comment on column public.ai_jobs.progress is 'Porcentaje 0-100 reportado por el ejecutor.';
comment on column public.ai_jobs.metadata is 'Datos extra del job (modeId, projectId, log de fases).';
