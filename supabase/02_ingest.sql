-- 3단계: 피클(auto_sync.py) -> Edge Function(ingest) -> 이 함수 -> 테이블. 여러 번 실행해도 된다.
-- 등록된 테이블만 쓰거나 읽을 수 있다. 사용자가 화면에서 입력하는 테이블은 can_write 로 등록하지 않는다.
create table if not exists public.ingest_tables (
  table_name  text primary key,
  can_write   boolean not null default false,
  can_replace boolean not null default false,  -- 보낸 목록에 없는 행을 지우는 replace 허용
  protect_cols text[] not null default '{}',   -- 사용자가 화면에서 바꾸는 열. 피클이 보내면 거절한다
  read_order  text   -- 읽기를 허용하려면 정렬할 열(기본키, 여러 개면 쉼표)을 적는다. 비어 있으면 읽을 수 없다
);
alter table public.ingest_tables enable row level security;  -- 정책 없음: 로그인 사용자는 접근 불가
revoke all on public.ingest_tables from anon, authenticated;
grant select on public.ingest_tables to service_role;

create or replace function public.ingest_rows(p_table text, p_rows jsonb, p_mode text default 'upsert')
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  reg public.ingest_tables; rel oid; keys text[]; pk text[]; bad text;
  cols text; sets text; pk_list text; pk_match text; n_up int := 0; n_del int := 0;
begin
  select * into reg from public.ingest_tables where table_name = p_table;
  if not found or not reg.can_write then raise exception '쓰기가 허용되지 않은 테이블: %', p_table using errcode = '42501'; end if;
  if p_mode not in ('upsert', 'replace') then raise exception '알 수 없는 mode: %', p_mode using errcode = '22023'; end if;
  if p_mode = 'replace' and not reg.can_replace then raise exception 'replace 가 허용되지 않은 테이블: %', p_table using errcode = '42501'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then raise exception 'rows 는 배열이어야 합니다' using errcode = '22023'; end if;
  -- 수집 실패로 빈 목록이 왔을 때 테이블이 통째로 비워지는 것을 막는다
  if jsonb_array_length(p_rows) = 0 then raise exception 'rows 가 비어 있습니다' using errcode = '22023'; end if;

  rel := pg_catalog.to_regclass('public.' || pg_catalog.quote_ident(p_table));
  if rel is null then raise exception '없는 테이블: %', p_table using errcode = '42P01'; end if;

  select array_agg(k order by k) into keys from jsonb_object_keys(p_rows -> 0) k;
  if exists (select 1 from jsonb_array_elements(p_rows) r
             where (select array_agg(k order by k) from jsonb_object_keys(r) k) is distinct from keys) then
    raise exception '모든 행의 열 이름이 같아야 합니다' using errcode = '22023';
  end if;
  select k into bad from unnest(keys) k
   where not exists (select 1 from pg_catalog.pg_attribute a where a.attrelid = rel and a.attname = k and a.attnum > 0 and not a.attisdropped) limit 1;
  if keys && reg.protect_cols then raise exception '피클이 쓸 수 없는 열이 있습니다: %', reg.protect_cols using errcode = '42501'; end if;
  if bad is not null then raise exception '없는 열: %.%', p_table, bad using errcode = '42703'; end if;

  select array_agg(a.attname::text order by a.attnum) into pk
    from pg_catalog.pg_index i join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = any (i.indkey)
   where i.indrelid = rel and i.indisprimary;
  select string_agg(format('%I', k), ', ') into cols from unnest(keys) k;

  if pk is null or not (pk <@ keys) then
    -- where true: API 연결의 safeupdate 가 WHERE 없는 DELETE 를 거절한다
    -- 자동 번호 기본키처럼 보낸 행에 키가 없으면 겹치는 행을 알 수 없다. 전체 교체만 가능하다
    if p_mode <> 'replace' then raise exception '기본키(%)가 rows 에 없어 upsert 할 수 없습니다', pk using errcode = '22023'; end if;
    execute format('delete from public.%I where true', p_table); get diagnostics n_del = row_count;
    execute format('insert into public.%I (%s) select %s from jsonb_populate_recordset(null::public.%I, $1)', p_table, cols, cols, p_table) using p_rows;
    get diagnostics n_up = row_count;
  else
    select string_agg(format('%I', k), ', '), string_agg(format('s.%I = t.%I', k, k), ' and ') into pk_list, pk_match from unnest(pk) k;
    if p_mode = 'replace' then
      execute format('delete from public.%I t where not exists (select 1 from jsonb_populate_recordset(null::public.%I, $1) s where %s)', p_table, p_table, pk_match) using p_rows;
      get diagnostics n_del = row_count;
    end if;
    select string_agg(format('%I = excluded.%I', k, k), ', ') into sets from unnest(keys) k where k <> all (pk);
    execute format('insert into public.%I (%s) select %s from jsonb_populate_recordset(null::public.%I, $1) on conflict (%s) do %s',
      p_table, cols, cols, p_table, pk_list, coalesce('update set ' || sets, 'nothing')) using p_rows;
    get diagnostics n_up = row_count;
  end if;
  return jsonb_build_object('table', p_table, 'written', n_up, 'deleted', n_del);
end $$;
revoke all on function public.ingest_rows(text, jsonb, text) from public, anon, authenticated;
grant execute on function public.ingest_rows(text, jsonb, text) to service_role;

-- 피클이 만드는 데이터(쓰기)와 화면에서 입력하는 데이터(읽기)
insert into public.ingest_tables (table_name, can_write, can_replace, protect_cols, read_order) values
  ('lib_loans',           true,  true,  '{}', null),
  ('lib_holds',           true,  true,  '{}', null),
  ('lib_reserves',        true,  true,  '{}', null),
  ('lib_logs',            true,  true,  '{}', null),
  ('lib_series',          true,  true,  '{}', null),
  ('lib_books',           true,  true,  '{}', null),
  ('lib_feed',            true,  false, '{}', null),
  ('family_feed',         true,  false, '{}', null),
  ('kakao_memos',         true,  false, '{cat_override,cat_override_at,deleted_at}', null),
  ('kakao_attachments',   true,  false, '{}', null),
  ('lib_excluded',        false, false, '{}', 'name'),
  ('lib_custom_series',   false, false, '{}', 'name'),
  ('lib_book_marks',      false, false, '{}', 'book_key'),
  ('lib_cancel_requests', true,  false, '{}', 'lib,who,t,kind')   -- 처리한 요청에 processed_at 을 적는다
on conflict (table_name) do update set can_write = excluded.can_write, can_replace = excluded.can_replace,
  protect_cols = excluded.protect_cols, read_order = excluded.read_order;
