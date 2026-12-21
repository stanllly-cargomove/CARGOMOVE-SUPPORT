-- Save an edited pending registration and its linked company's CargoMove ID together.
create function public.edit_registration_cargomove_id(
  p_submission_id text, p_submission_updated_at timestamptz,
  p_company_id text, p_company_updated_at timestamptz, p_cargomove_id text,
  p_data jsonb, p_company_name text, p_company_reg_no text
) returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  submission public.registration_submissions%rowtype;
  company public.companies%rowtype;
  id_field text;
  id_value text := btrim(p_cargomove_id);
begin
  if id_value is null or length(id_value) not between 1 and 500 then
    raise exception 'Enter a valid CargoMove ID.' using errcode = '22023';
  end if;

  select * into submission from public.registration_submissions
    where id = p_submission_id and status = 'PENDING'
      and updated_at = p_submission_updated_at and company_id = p_company_id
    for update;
  if not found then return null; end if;

  if submission.cargomove_upload->>'state' not in ('FAILED', 'SUCCESS') then
    raise exception 'Verify the active CargoMove upload before editing this registration.';
  end if;

  select * into company from public.companies
    where id = p_company_id and updated_at = p_company_updated_at
    for update;
  if not found then return null; end if;

  -- Match getCompanyExternalId, including legacy Haulage/Haulier types.
  if position('HAUL' in upper(company.company_type)) > 0 then
    id_field := 'haulier_id';
    update public.companies set haulier_id = id_value where id = company.id;
  else
    id_field := 'forwarding_agent_id';
    update public.companies set forwarding_agent_id = id_value where id = company.id;
  end if;

  if submission.registration_type = 'COMPANY' then
    p_data := jsonb_set(p_data, array['company', id_field], to_jsonb(id_value));
  end if;

  update public.registration_submissions
    set data = p_data,
        company_name = coalesce(p_company_name, submission.company_name),
        company_reg_no = coalesce(p_company_reg_no, submission.company_reg_no)
    where id = submission.id returning * into submission;

  select * into company from public.companies where id = p_company_id;
  return jsonb_build_object('submission', to_jsonb(submission), 'company', to_jsonb(company));
end;
$$;

revoke all on function public.edit_registration_cargomove_id(text, timestamptz, text, timestamptz, text, jsonb, text, text) from public, anon, authenticated;
grant execute on function public.edit_registration_cargomove_id(text, timestamptz, text, timestamptz, text, jsonb, text, text) to service_role;
