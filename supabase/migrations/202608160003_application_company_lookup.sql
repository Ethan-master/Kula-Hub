begin;

-- A compact, normalized duplicate check avoids downloading every application
-- merely to compare company names in the browser.
create or replace function public.has_application_company(
  candidate_profile_id uuid,
  candidate_company text
)
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select exists (
    select 1
    from public.applications as application
    where application.user_id = (select auth.uid())
      and application.profile_id = candidate_profile_id
      and pg_catalog.lower(pg_catalog.btrim(application.company)) =
          pg_catalog.lower(pg_catalog.btrim(candidate_company))
  );
$$;

revoke all on function public.has_application_company(uuid, text) from public;
grant execute on function public.has_application_company(uuid, text) to authenticated;

notify pgrst, 'reload schema';

commit;
