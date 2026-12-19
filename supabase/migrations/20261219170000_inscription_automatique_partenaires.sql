create or replace function public.inscrire_partenaire(p_nom text, p_telephone text default null)
returns text
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_email text := lower(trim(coalesce((select auth.jwt() ->> 'email'), '')));
  v_id bigint;
  v_owner uuid;
  v_code text;
begin
  if v_uid is null or v_email = '' then
    raise exception 'authentification_requise';
  end if;

  if length(trim(coalesce(p_nom, ''))) < 2 or length(trim(p_nom)) > 120 then
    raise exception 'nom_invalide';
  end if;

  if p_telephone is not null and length(trim(p_telephone)) > 40 then
    raise exception 'telephone_invalide';
  end if;

  -- Claim an existing admin-created partner record when the email matches.
  select id, user_id, code
    into v_id, v_owner, v_code
  from public.partenaires
  where lower(email) = v_email or user_id = v_uid
  order by (user_id = v_uid) desc
  limit 1
  for update;

  if found then
    if v_owner is not null and v_owner <> v_uid then
      raise exception 'compte_partenaire_deja_associe';
    end if;

    update public.partenaires
       set user_id = v_uid
     where id = v_id and (user_id is null or user_id = v_uid);

    return v_code;
  end if;

  loop
    v_code := 'DW' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));
    exit when not exists (
      select 1 from public.partenaires where upper(code) = upper(v_code)
    );
  end loop;

  insert into public.partenaires (nom, email, telephone, code, user_id, actif)
  values (trim(p_nom), v_email, nullif(trim(coalesce(p_telephone, '')), ''), v_code, v_uid, true)
  returning id, code into v_id, v_code;

  return v_code;
end;
$function$;

revoke all on function public.inscrire_partenaire(text, text) from public;
revoke all on function public.inscrire_partenaire(text, text) from anon;
grant execute on function public.inscrire_partenaire(text, text) to authenticated;

grant insert on public.partenaires to authenticated;
drop policy if exists partenaires_register_self on public.partenaires;
create policy partenaires_register_self
on public.partenaires
for insert
to authenticated
with check (
  user_id = (select auth.uid())
  and lower(email) = lower((select auth.jwt() ->> 'email'))
  and actif = true
  and length(trim(nom)) between 2 and 120
);
