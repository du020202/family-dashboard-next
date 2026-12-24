-- 2단계: family_ 테이블 실시간 알림. 여러 번 실행해도 된다.
-- 알림은 각 테이블의 SELECT RLS 정책을 통과한 로그인 사용자에게만 간다.
-- 예외: DELETE 알림은 RLS 로 거르지 않으며 지워진 행의 기본키만 담긴다 (replica identity 를 full 로 바꾸지 말 것).
do $$
declare t text;
begin
  foreach t in array array[
    'family_todos','family_routine_items','family_routine_checks','family_messages','family_status',
    'family_events','family_ddays','family_ach_records','family_hidden','family_settings'
  ] loop
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

select tablename from pg_publication_tables
where pubname = 'supabase_realtime' and schemaname = 'public' and tablename like 'family\_%' order by 1;
