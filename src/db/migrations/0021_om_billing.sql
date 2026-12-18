-- =====================================================================
-- O&M Contract Billing: bills sent by the O&M operator (tenant) to the
-- plant owner, and payments received. FIFO allocation is computed at
-- read-time, not stored.
-- =====================================================================

CREATE TABLE app.om_bills (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL,
  plant_id              uuid NOT NULL,
  service_month         text NOT NULL,                             -- 'YYYY-MM' (the month the work was done)
  submission_date       date NOT NULL,                             -- when the bill was sent to the owner
  due_date              date NOT NULL,                             -- submission_date + 45 days (default)
  fixed_charge          numeric(14,2) NOT NULL DEFAULT 0,
  variable_charge       numeric(14,2) NOT NULL DEFAULT 0,
  before_gst            numeric(14,2) NOT NULL DEFAULT 0,          -- fixed + variable (computed)
  gst_rate              numeric(5,4) NOT NULL DEFAULT 0.1800,      -- e.g. 0.18 = 18%
  gst_amount            numeric(14,2) NOT NULL DEFAULT 0,          -- before_gst × gst_rate (computed)
  total_amount          numeric(14,2) NOT NULL DEFAULT 0,          -- before_gst + gst_amount (computed)
  penalty_deduction     numeric(14,2) NOT NULL DEFAULT 0,          -- penalty on operator (gone forever)
  sd_deduction          numeric(14,2) NOT NULL DEFAULT 0,          -- security deposit held by owner
  withhold_deduction    numeric(14,2) NOT NULL DEFAULT 0,          -- withheld by owner
  withhold_released     numeric(14,2) NOT NULL DEFAULT 0,          -- previously withheld, now released
  statutory_deduction   numeric(14,2) NOT NULL DEFAULT 0,          -- statutory deduction by owner
  other_deduction       numeric(14,2) NOT NULL DEFAULT 0,          -- any other deduction
  certified_amount      numeric(14,2) NOT NULL DEFAULT 0,          -- total − deductions + released (computed)
  notes                 text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_at            timestamptz,
  updated_by            uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, plant_id) REFERENCES app.plants (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX om_bills_plant_ix ON app.om_bills (tenant_id, plant_id, submission_date);
CREATE INDEX om_bills_due_ix   ON app.om_bills (tenant_id, due_date);

CREATE TABLE app.om_payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  plant_id        uuid NOT NULL,
  payment_date    date NOT NULL,
  amount          numeric(14,2) NOT NULL,
  reference       text,                                           -- cheque no / UTR / NEFT ref
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_at      timestamptz,
  updated_by      uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, plant_id) REFERENCES app.plants (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX om_payments_plant_ix ON app.om_payments (tenant_id, plant_id, payment_date);

-- RLS (same pattern as 0020)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['om_bills', 'om_payments'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY p_%1$s_tenant ON app.%1$I FOR ALL TO app_user
                    USING (tenant_id = app.current_tenant()) WITH CHECK (tenant_id = app.current_tenant())', t);
    EXECUTE format('CREATE POLICY p_%1$s_admin ON app.%1$I FOR ALL TO admin_user USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON app.om_bills TO app_user;
GRANT SELECT, INSERT, UPDATE ON app.om_payments TO app_user;
