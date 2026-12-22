-- Keep the physical file evidence separate from each reference's processing result.
alter table public.registration_uploads add column if not exists workbook_rows integer[];
alter table public.registration_uploads add column if not exists file_result jsonb;

create or replace function public.registration_upload_summary(p_job public.registration_uploads) returns jsonb
language sql immutable set search_path=public,pg_temp as $$
  select jsonb_build_object('id',coalesce(p_job.batch_id,p_job.id),'state',p_job.state,'filename',p_job.filename,
    'message',p_job.message,'successCount',p_job.success_count,'errorCount',p_job.error_count,
    'expectedRows',p_job.expected_rows,'updatedAt',p_job.updated_at,'fileResult',p_job.file_result);
$$;

drop function if exists public.transition_registration_upload_batch(uuid,uuid,text,text,integer,text,uuid,integer,integer,text[],timestamptz);
create or replace function public.transition_registration_upload_batch(p_id uuid,p_token uuid,p_state text,p_message text,
  p_expected_rows integer default null,p_upload_id text default null,p_scheduler_run_id uuid default null,
  p_success_count integer default null,p_error_count integer default null,p_existing_upload_ids text[] default null,
  p_upload_started_at timestamptz default null,p_row_owners text[] default null,p_failed_rows integer[] default null) returns jsonb
language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_owner uuid; v_job public.registration_uploads%rowtype; v_result jsonb;
  v_rows integer[]; v_errors integer[]; v_total integer; v_split boolean;
begin
  select coalesce(batch_id,id) into v_owner from public.registration_uploads where id=p_id;
  perform 1 from public.registration_submissions where id in
    (select submission_id from public.registration_uploads where coalesce(batch_id,id)=v_owner) order by id for update;
  if p_row_owners is not null and (p_state <> 'UPLOADING' or cardinality(p_row_owners) is distinct from p_expected_rows
    or exists(select unnest(p_row_owners) except select submission_id from public.registration_uploads where batch_id=v_owner))
    then raise exception 'Invalid workbook row mapping'; end if;
  for v_job in select * from public.registration_uploads where coalesce(batch_id,id)=v_owner order by id for update loop
    if p_row_owners is not null then
      -- Excel row 1 is the header.
      select array_agg(i+1 order by i) into v_rows from generate_subscripts(p_row_owners,1) i
        where p_row_owners[i]=v_job.submission_id;
      if v_rows is null then raise exception 'Missing workbook rows'; end if;
      update public.registration_uploads set workbook_rows=v_rows where id=v_job.id;
    end if;
    if p_state='FAILED' and p_success_count>0 and v_job.workbook_rows is not null then
      v_total=cardinality(v_job.workbook_rows);
      v_split=p_error_count>0 and p_success_count+p_error_count=v_job.expected_rows
        and cardinality(p_failed_rows)=p_error_count
        and (select count(distinct n) from unnest(p_failed_rows) n where n between 2 and v_job.expected_rows+1)=p_error_count;
      v_errors=array(select unnest(v_job.workbook_rows) intersect select unnest(p_failed_rows) order by 1);
      update public.registration_uploads set
        file_result=jsonb_build_object('successCount',p_success_count,'errorCount',p_error_count,'expectedRows',v_job.expected_rows,
          'message',left(p_message,500),'firstRow',v_job.workbook_rows[1],'lastRow',v_job.workbook_rows[v_total],
          'verified',coalesce(v_split,false),'failedRows',v_errors),
        expected_rows=case when v_split then v_total else expected_rows end
      where id=v_job.id;
      if v_split then
        perform public.transition_registration_upload(v_job.id,p_token,
          case when cardinality(v_errors)=0 then 'SUCCESS' else 'FAILED' end,
          case when cardinality(v_errors)=0 then 'CargoMove processed all rows for this reference.'
            else 'CargoMove rejected Excel rows '||array_to_string(v_errors,', ')||' for this reference. Review the file details.' end,
          null,p_upload_id,p_scheduler_run_id,v_total-cardinality(v_errors),cardinality(v_errors));
      else
        perform public.transition_registration_upload(v_job.id,p_token,'FAILED',
          'Partial file upload. The result for this reference is unverified. Check CargoMove before retrying.',
          null,p_upload_id,p_scheduler_run_id,p_success_count,p_error_count);
      end if;
    else
      perform public.transition_registration_upload(v_job.id,p_token,p_state,p_message,p_expected_rows,p_upload_id,p_scheduler_run_id,p_success_count,p_error_count);
    end if;
    if p_existing_upload_ids is not null then
      update public.registration_uploads set existing_upload_ids=p_existing_upload_ids,upload_started_at=p_upload_started_at where id=v_job.id;
    end if;
  end loop;
  select to_jsonb(j) into v_result from public.registration_uploads j where id=v_owner;
  return v_result;
end $$;

revoke all on function public.transition_registration_upload_batch(uuid,uuid,text,text,integer,text,uuid,integer,integer,text[],timestamptz,text[],integer[]) from public,anon,authenticated;
grant execute on function public.transition_registration_upload_batch(uuid,uuid,text,text,integer,text,uuid,integer,integer,text[],timestamptz,text[],integer[]) to service_role;
