-- =====================================================================
-- Maintenance inside the Overview, matching the client's dashboard:
-- equipment tag/serial, breakdown repair details and split costs, follow-up actions,
-- equipment edit requests, and preventive maintenance (register, plan).
-- =====================================================================

-- ---------------------------------------------------------------- equipment
ALTER TABLE app.equipment ADD COLUMN tag text, ADD COLUMN serial_no text;
UPDATE app.equipment SET tag = code;
ALTER TABLE app.equipment ALTER COLUMN tag SET NOT NULL;

ALTER TABLE app.equipment DROP CONSTRAINT equipment_criticality_check;
UPDATE app.equipment SET criticality = CASE criticality WHEN 'major' THEN 'high' WHEN 'minor' THEN 'low' ELSE criticality END;
ALTER TABLE app.equipment ADD CONSTRAINT equipment_criticality_check
  CHECK (criticality IN ('critical','high','medium','low'));

CREATE UNIQUE INDEX equipment_tag_uq    ON app.equipment (tenant_id, plant_id, upper(tag));
CREATE UNIQUE INDEX equipment_serial_uq ON app.equipment (tenant_id, upper(serial_no)) WHERE serial_no IS NOT NULL;

-- ---------------------------------------------------------------- breakdowns
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'app.breakdowns'::regclass AND contype = 'c' LOOP
    EXECUTE format('ALTER TABLE app.breakdowns DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

ALTER TABLE app.breakdowns
  ADD COLUMN number             integer,
  ADD COLUMN priority           text NOT NULL DEFAULT 'medium',
  ADD COLUMN work_order         text,
  ADD COLUMN contractor         text,
  ADD COLUMN repair_started_at  timestamptz,
  ADD COLUMN repair_finished_at timestamptz,
  ADD COLUMN parts_cost         numeric(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN labour_cost        numeric(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN other_cost         numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE app.breakdowns ALTER COLUMN fault DROP NOT NULL;

WITH n AS (SELECT id, row_number() OVER (PARTITION BY tenant_id ORDER BY created_at, id) AS rn FROM app.breakdowns)
UPDATE app.breakdowns b SET number = n.rn FROM n WHERE n.id = b.id;
ALTER TABLE app.breakdowns ALTER COLUMN number SET NOT NULL;

UPDATE app.breakdowns SET
  status = CASE status WHEN 'open' THEN 'reported' WHEN 'in_progress' THEN 'repairing'
                       WHEN 'awaiting_spares' THEN 'awaiting_parts' WHEN 'restored' THEN 'completed' ELSE 'closed' END,
  impact = CASE impact WHEN 'reduced_capacity' THEN 'partial_capacity' WHEN 'bypass' THEN 'temporary_interruption'
                       WHEN 'plant_stopped' THEN 'full_shutdown' ELSE impact END,
  cause_category = CASE cause_category WHEN 'power_failure' THEN 'electrical' WHEN 'operator_error' THEN 'other'
                                       WHEN 'wear_and_tear' THEN 'mechanical' ELSE cause_category END,
  other_cost = coalesce(cost, 0);

ALTER TABLE app.breakdowns
  ADD CONSTRAINT breakdowns_status_check CHECK (status IN
    ('reported','diagnosing','awaiting_parts','repairing','monitoring','completed','closed')),
  ADD CONSTRAINT breakdowns_priority_check CHECK (priority IN ('critical','high','medium','low')),
  ADD CONSTRAINT breakdowns_category_check CHECK (cause_category IN
    ('mechanical','electrical','instrumentation','civil','process','other')),
  ADD CONSTRAINT breakdowns_impact_check CHECK (impact IN
    ('none','partial_capacity','temporary_interruption','full_shutdown')),
  ADD CONSTRAINT breakdowns_restored_order_check CHECK (restored_at IS NULL OR restored_at >= started_at),
  ADD CONSTRAINT breakdowns_closed_restored_check CHECK (status NOT IN ('completed','closed') OR restored_at IS NOT NULL);

CREATE UNIQUE INDEX breakdowns_number_uq ON app.breakdowns (tenant_id, number);
DROP INDEX app.breakdowns_open_ix;
CREATE INDEX breakdowns_open_ix ON app.breakdowns (tenant_id, plant_id) WHERE status NOT IN ('completed','closed');

-- ---------------------------------------------------------------- follow-up actions
CREATE TABLE app.breakdown_actions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  plant_id      uuid NOT NULL,
  breakdown_id  uuid NOT NULL,
  number        integer NOT NULL,
  description   text NOT NULL,
  owner         text NOT NULL,
  due_date      date NOT NULL,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','completed','cancelled')),
  action_type   text NOT NULL DEFAULT 'corrective'
                CHECK (action_type IN ('corrective','preventive','inspection','spares','other')),
  completed_on  date,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_at    timestamptz,
  updated_by    uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, plant_id)     REFERENCES app.plants     (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, breakdown_id) REFERENCES app.breakdowns (tenant_id, id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------- equipment edit requests
CREATE TABLE app.equipment_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  plant_id      uuid NOT NULL,
  equipment_id  uuid NOT NULL,
  number        integer NOT NULL,
  before_data   jsonb NOT NULL,
  proposed_data jsonb NOT NULL,
  requester     text NOT NULL,
  reason        text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_by    text,
  decided_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, plant_id)     REFERENCES app.plants    (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, equipment_id) REFERENCES app.equipment (tenant_id, id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------- preventive maintenance
CREATE TABLE app.pm_tasks (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  plant_id       uuid NOT NULL,
  seq            bigint GENERATED ALWAYS AS IDENTITY,
  equipment_name text NOT NULL,
  equipment_tag  text,
  part           text NOT NULL,
  action         text NOT NULL,
  frequency      text NOT NULL CHECK (frequency IN ('daily','weekly','monthly','quarterly','yearly')),
  owner          text NOT NULL,
  first_due      date NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, plant_id) REFERENCES app.plants (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX pm_tasks_plant_ix ON app.pm_tasks (tenant_id, plant_id);

-- Only occurrences someone has updated are stored; the rest are worked out from first_due + frequency.
CREATE TABLE app.pm_updates (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  task_id       uuid NOT NULL,
  due_date      date NOT NULL,
  status        text NOT NULL CHECK (status IN ('scheduled','in_progress','completed','cancelled')),
  completed_on  date,
  owner         text NOT NULL,
  notes         text,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, task_id, due_date),
  FOREIGN KEY (tenant_id, task_id) REFERENCES app.pm_tasks (tenant_id, id) ON DELETE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['breakdown_actions','equipment_requests','pm_tasks','pm_updates'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY p_%1$s_tenant ON app.%1$I FOR ALL TO app_user
                    USING (tenant_id = app.current_tenant()) WITH CHECK (tenant_id = app.current_tenant())', t);
    EXECUTE format('CREATE POLICY p_%1$s_admin ON app.%1$I FOR ALL TO admin_user USING (true) WITH CHECK (true)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON app.%I TO app_user', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON app.%I TO admin_user', t);
  END LOOP;
END $$;
