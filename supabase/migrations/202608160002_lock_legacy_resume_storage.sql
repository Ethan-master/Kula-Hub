begin;

-- New application code writes resume artifacts only to Google Drive. Keep the
-- private bucket readable/deletable for rows created before the Drive-first
-- cutover, but prevent authenticated clients from adding or replacing files.
update storage.buckets
set
  public = false,
  file_size_limit = 2097152,
  allowed_mime_types = array[
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ]
where id = 'resumes';

drop policy if exists "users upload own resume files" on storage.objects;
drop policy if exists "users update own resume files" on storage.objects;
drop policy if exists "users read own resume files" on storage.objects;
drop policy if exists "users delete own resume files" on storage.objects;

create policy "users read referenced legacy resume files"
on storage.objects for select to authenticated
using (
  bucket_id = 'resumes'
  and (storage.foldername(name))[1] = (select auth.uid())::text
  and exists (
    select 1
    from public.applications as application
    where application.user_id = (select auth.uid())
      and (
        application.resume_word_path = storage.objects.name
        or application.resume_pdf_path = storage.objects.name
      )
  )
);

create policy "users delete referenced legacy resume files"
on storage.objects for delete to authenticated
using (
  bucket_id = 'resumes'
  and (storage.foldername(name))[1] = (select auth.uid())::text
  and exists (
    select 1
    from public.applications as application
    where application.user_id = (select auth.uid())
      and (
        application.resume_word_path = storage.objects.name
        or application.resume_pdf_path = storage.objects.name
      )
  )
);

commit;
