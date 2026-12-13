CREATE TABLE IF NOT EXISTS public.dw_finance_payments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_reference uuid NOT NULL UNIQUE,
  callback_token text NOT NULL UNIQUE,
  company_id uuid NOT NULL,
  email text NOT NULL,
  company_name text NOT NULL,
  duration_months integer NOT NULL CHECK (duration_months IN (1,3,6,12)),
  amount_fcfa integer NOT NULL CHECK (amount_fcfa > 0),
  session_id text UNIQUE,
  checkout_url text,
  statut text NOT NULL DEFAULT 'pending' CHECK (statut IN ('pending','paid','failed')),
  provider_reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_dw_finance_payments_pending
  ON public.dw_finance_payments(created_at DESC)
  WHERE statut = 'pending';
ALTER TABLE public.dw_finance_payments ENABLE ROW LEVEL SECURITY;
