-- Admin status changes can complete an asset whose CargoMove verification is
-- unavailable. Preserve the actual upload audit; Done does not imply that the
-- verifier observed SUCCESS. Existing queue reconciliation stops scheduling.
create or replace function public.guard_registration_upload() returns trigger
language plpgsql security definer set search_path=public,pg_temp as $$
declare v_job public.registration_uploads%rowtype;
begin
  select * into v_job from public.registration_uploads where submission_id=old.id order by attempt desc limit 1;
  if tg_op='DELETE' then
    if found and v_job.state not in ('SUCCESS','FAILED') then raise exception 'Verify the active CargoMove upload before deleting this registration'; end if;
    return old;
  end if;
  if v_job.id is null then new.cargomove_upload=null; return new; end if;
  if v_job.state not in ('SUCCESS','FAILED') and
    (new.data is distinct from old.data or new.company_id is distinct from old.company_id or
     new.reference_no is distinct from old.reference_no or new.registration_type is distinct from old.registration_type or
     new.port_id is distinct from old.port_id or new.port_location is distinct from old.port_location) then
    raise exception 'Verify the active CargoMove upload before editing this registration';
  end if;
  new.cargomove_upload=public.registration_upload_summary(v_job);
  if v_job.state<>'SUCCESS' then
    if new.status<>'DONE' and v_job.state<>'FAILED' then new.status='PENDING'; end if;
    new.exported_at=null; new.export_filename=null;
  end if;
  return new;
end $$;

-- A verification already in flight may still update the audit after manual
-- completion. It must not reopen the submission or its automatic schedule.
create or replace function public.sync_registration_upload() returns trigger
language plpgsql security definer set search_path=public,pg_temp as $$
begin
  update public.registration_submissions set cargomove_upload=public.registration_upload_summary(new),
    status=case when status in ('DONE','REJECTED') or new.state='SUCCESS' then status else 'PENDING' end,
    exported_at=case when new.state='SUCCESS' then new.updated_at else null end,
    export_filename=case when new.state='SUCCESS' then new.filename else null end
  where id=new.submission_id;
  return new;
end $$;

revoke all on function public.guard_registration_upload(),public.sync_registration_upload() from public,anon,authenticated;
