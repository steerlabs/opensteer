/**
 * The tables of `billing.ts`. Kept beside the numbered migrations, as browser sign-up's are, so that
 * the Account of before still starts: its strict migrator refuses a name it does not know. Only
 * adds tables and columns and can run any number of times.
 */
export const billingSql = `DO $billing$
DECLARE permission record;
BEGIN
  SET LOCAL lock_timeout = '2s';
  PERFORM pg_advisory_xact_lock(hashtextextended('billing-schema', 0));
  IF to_regclass('public.billing_settings') IS NOT NULL THEN RETURN; END IF;
  ALTER TABLE public.cloud_computers ADD COLUMN IF NOT EXISTS billing_grace_until timestamptz,
    ADD COLUMN IF NOT EXISTS billing_grace_invoice text,
    ADD COLUMN IF NOT EXISTS billing_paid_until timestamptz,
    ADD COLUMN IF NOT EXISTS billing_recovered_at timestamptz,
    ADD COLUMN IF NOT EXISTS billing_last_grace_until timestamptz,
    ADD COLUMN IF NOT EXISTS billing_ended_early boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS billing_ending boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS billing_cancel_requested boolean NOT NULL DEFAULT false;
  ALTER TABLE public.cloud_computer_checkouts ADD COLUMN IF NOT EXISTS refund_requested boolean NOT NULL DEFAULT false;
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
    -- Leave room before the next monthly invoice, even in the shortest month.
    grace_days integer NOT NULL DEFAULT 7 CHECK (grace_days BETWEEN 0 AND 20),
    tries_per_hour integer NOT NULL DEFAULT 5 CHECK (tries_per_hour > 0),
    tries_per_day integer NOT NULL DEFAULT 10 CHECK (tries_per_day > 0)
  );
  INSERT INTO public.billing_settings(product) VALUES ('browser'), ('computer');
  -- An installation role may have custom default grants. Keep only the owner's grants.
  FOR permission IN
    SELECT DISTINCT c.relname, a.grantee
      FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
      WHERE c.relnamespace = 'public'::regnamespace AND a.grantee <> c.relowner
        AND c.relname IN ('billing_customers', 'billing_settings')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s CASCADE', permission.relname,
      CASE WHEN permission.grantee = 0 THEN 'PUBLIC'
           ELSE quote_ident(pg_catalog.pg_get_userbyid(permission.grantee)) END);
  END LOOP;
END
$billing$;
`;
