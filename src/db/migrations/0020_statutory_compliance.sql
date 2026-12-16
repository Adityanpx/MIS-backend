-- =====================================================================
-- Statutory Compliance tracker: Bank Guarantee / Insurance / CTO / CTE / Labour Licence / Factory Licence
-- records, each with an expiry/renewal date and a versioned document attached (original + renewals).
-- =====================================================================

CREATE TABLE app.compliance_records (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  plant_id            uuid NOT NULL,
  kind                text NOT NULL CHECK (kind IN (
                        'bank_guarantee','insurance','cto','cte','labour_licence','factory_licence')),
  document            text NOT NULL,                                  -- document / policy name shown on the card
  code_base           text,                                           -- e.g. BG-01 (same across all copies of one document)
  code_no             text,                                           -- e.g. BG-01-ORIGINAL, BG-01-R1
  copy_type           text NOT NULL DEFAULT 'original'
                      CHECK (copy_type IN ('original','renewal','amendment','new')),
  authority           text,                                           -- issuing bank / insurer / authority
  bg_number           text,
  bg_value            numeric(14,2),
  policy_number       text,
  sum_assured_value   numeric(14,2),
  premium_amount      numeric(14,2),
  persons_insured_no  integer,
  valid_from          date,
  expiry              date,
  applicability       text NOT NULL DEFAULT 'applicable'
                      CHECK (applicability IN ('applicable','not_applicable')),
  notes               text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_at          timestamptz,
  updated_by          uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, plant_id) REFERENCES app.plants (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX compliance_records_plant_ix ON app.compliance_records (tenant_id, plant_id, kind);
CREATE INDEX compliance_records_expiry_ix ON app.compliance_records (tenant_id, plant_id, expiry)
  WHERE applicability = 'applicable';

CREATE TABLE app.compliance_documents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  record_id     uuid NOT NULL,
  version       integer NOT NULL,
  file_name     text NOT NULL,
  file_key      text NOT NULL,
  mime          text NOT NULL,
  size_bytes    bigint NOT NULL,
  uploaded_at   timestamptz NOT NULL DEFAULT now(),
  uploaded_by   uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, record_id, version),
  FOREIGN KEY (tenant_id, record_id) REFERENCES app.compliance_records (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX compliance_documents_record_ix ON app.compliance_documents (tenant_id, record_id, version);

-- RLS: the 0009 generator loop already ran once, so new tenant tables need it added explicitly (same pattern as 0013/0014/0017).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['compliance_records', 'compliance_documents'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY p_%1$s_tenant ON app.%1$I FOR ALL TO app_user
                    USING (tenant_id = app.current_tenant()) WITH CHECK (tenant_id = app.current_tenant())', t);
    EXECUTE format('CREATE POLICY p_%1$s_admin ON app.%1$I FOR ALL TO admin_user USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON app.compliance_records TO app_user;
GRANT SELECT, INSERT ON app.compliance_documents TO app_user; -- append-only version history, same as breakdown_updates
