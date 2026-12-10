-- ===========================================================================
-- 🎭 CLONECINEMA — 0005: MODO RPG INTERACTIVO (Estados de campaña aislados)
-- No toca 0001..0004. Solo amplía la tabla projects.
-- El modo rpg NO usa projects.shots: su narrativa vive en projects.game_state.
-- ===========================================================================

begin;

-- ---------------------------------------------------------------------------
-- 1. projects.mode acepta el cuarto modo de producción: 'rpg'
--    Se buscan y eliminan los CHECK existentes sobre la columna `mode`
--    (Postgres nombra el inline como projects_mode_check, pero variar el
--    nombre es posible, así que se resuelve por definición).
-- ---------------------------------------------------------------------------
do $$
declare
  v_constraint record;
begin
  for v_constraint in
    select conname
      from pg_constraint
     where conrelid = 'public.projects'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%mode%'
  loop
    execute format('alter table public.projects drop constraint %I', v_constraint.conname);
  end loop;
end;
$$;

alter table public.projects
  add constraint projects_mode_check
  check (mode in ('clone', 'ad', 'saga', 'rpg'));

-- ---------------------------------------------------------------------------
-- 2. Estado de campaña RPG (HUD, afinidades, banderas, árbol de episodios
--    y decisiones A/B/C). Null para los tres modos lineales.
-- ---------------------------------------------------------------------------
alter table public.projects
  add column if not exists game_state jsonb default null;

comment on column public.projects.game_state is
  'Estado de campaña del modo rpg: RpgCampaignState (HUD, afinidades, flags, episodio actual). Null en clone/ad/saga.';

-- Sanea el CHECK también para filas antiguas (todas son clone/ad/saga).
update public.projects
   set game_state = null
 where mode <> 'rpg'
   and game_state is not null;

-- ---------------------------------------------------------------------------
-- 3. Índice GIN para consultas de campaña por contención
--    Ej: select * from projects where game_state @> '{"universeGenre":"cyberpunk"}';
-- ---------------------------------------------------------------------------
create index if not exists projects_game_state_idx
  on public.projects using gin (game_state jsonb_path_ops);

commit;
