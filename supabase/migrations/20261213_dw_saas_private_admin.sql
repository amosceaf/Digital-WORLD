-- Accès indépendant à la console SaaS : réservé au compte propriétaire Digital World.
CREATE OR REPLACE FUNCTION public.dw_saas_admin_access()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT (select auth.uid()) = '2e9e158d-843f-4a5a-a431-fe083cc6a616'::uuid
$$;

REVOKE ALL ON FUNCTION public.dw_saas_admin_access() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.dw_saas_admin_access() TO authenticated;

CREATE OR REPLACE FUNCTION public.dw_saas_admin_dashboard()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  result jsonb;
BEGIN
  IF (select auth.uid()) IS DISTINCT FROM '2e9e158d-843f-4a5a-a431-fe083cc6a616'::uuid THEN
    RAISE EXCEPTION 'Accès réservé à l’administrateur SaaS principal.' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_build_object(
    'payments_total', count(*),
    'payments_pending', count(*) FILTER (WHERE statut = 'pending'),
    'payments_paid', count(*) FILTER (WHERE statut = 'paid'),
    'payments_failed', count(*) FILTER (WHERE statut = 'failed'),
    'revenue_paid', coalesce(sum(amount_fcfa) FILTER (WHERE statut = 'paid'), 0),
    'companies', count(DISTINCT company_id),
    'payments', coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', id,
          'payment_reference', payment_reference,
          'company_id', company_id,
          'company_name', company_name,
          'email', email,
          'duration_months', duration_months,
          'amount_fcfa', amount_fcfa,
          'statut', statut,
          'provider_reference', provider_reference,
          'created_at', created_at,
          'paid_at', paid_at
        ) ORDER BY created_at DESC
      ), '[]'::jsonb
    )
  )
  INTO result
  FROM public.dw_finance_payments;

  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.dw_saas_admin_dashboard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.dw_saas_admin_dashboard() TO authenticated;
