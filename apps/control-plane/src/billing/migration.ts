/**
 * The tables of `billing.ts`. Kept beside the numbered migrations, as browser sign-up's are, so that
 * the Account of before still starts: its strict migrator refuses a name it does not know. Only
 * adds, can run any number of times, and touches no table that was there.
 */
export const billingSql = `DO $billing$
DECLARE permission record;
BEGIN
  SET LOCAL lock_timeout = '2s';
  PERFORM pg_advisory_xact_lock(hashtextextended('billing-schema', 0));
  IF to_regclass('public.billing_settings') IS NOT NULL THEN RETURN; END IF;
  -- No foreign key: the customer is still to be deleted at Stripe once the Account is gone.
  CREATE TABLE public.billing_customers (
    account_id text PRIMARY KEY,
    request_key uuid NOT NULL,
    requested_at timestamptz NOT NULL,
    unsure boolean NOT NULL DEFAULT false,
    stripe_customer_id text UNIQUE,
    delete_wanted boolean NOT NULL DEFAULT false
  );
  CREATE TABLE public.billing_settings (
    product text PRIMARY KEY CHECK (product IN ('browser', 'computer')),
    sales_stopped boolean NOT NULL DEFAULT false,
    tries_per_hour integer NOT NULL DEFAULT 5 CHECK (tries_per_hour > 0),
    tries_per_day integer NOT NULL DEFAULT 10 CHECK (tries_per_day > 0),
    sales_per_hour integer NOT NULL DEFAULT 30 CHECK (sales_per_hour > 0)
  );
  INSERT INTO public.billing_settings(product) VALUES ('browser'), ('computer');
  -- Every sale to somebody new, for the limit by the hour. It names nobody.
  CREATE TABLE public.billing_sales (
    id text PRIMARY KEY,
    product text NOT NULL REFERENCES public.billing_settings(product),
    sold_at timestamptz NOT NULL
  );
  CREATE INDEX billing_sales_recent ON public.billing_sales(sold_at);
  -- No foreign key: a payment is still to be given back once the Account is gone.
  CREATE TABLE public.billing_orders (
    request_id uuid PRIMARY KEY,
    account_id text NOT NULL,
    product text NOT NULL CHECK (product = 'browser'),
    price_id text NOT NULL,
    currency text NOT NULL,
    terms text NOT NULL,
    status text NOT NULL
      CHECK (status IN ('open', 'completed', 'expired', 'refunding', 'refunded')),
    stripe_session_id text UNIQUE,
    url text,
    created_at timestamptz NOT NULL,
    asked_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    paid_at timestamptz
  );
  CREATE UNIQUE INDEX billing_orders_one_open ON public.billing_orders(account_id, product)
    WHERE status = 'open';
  CREATE INDEX billing_orders_account ON public.billing_orders(account_id, created_at);
  -- An installation role may have custom default grants. Keep only the owner's grants.
  FOR permission IN
    SELECT DISTINCT c.relname, a.grantee
      FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
      WHERE c.relnamespace = 'public'::regnamespace AND a.grantee <> c.relowner
        AND c.relname IN ('billing_customers', 'billing_settings', 'billing_sales', 'billing_orders')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s CASCADE', permission.relname,
      CASE WHEN permission.grantee = 0 THEN 'PUBLIC'
           ELSE quote_ident(pg_catalog.pg_get_userbyid(permission.grantee)) END);
  END LOOP;
END
$billing$;
`;
