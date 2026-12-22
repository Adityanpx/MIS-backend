-- =====================================================================
-- O&M Billing: the client's revised tracker (O&M BILLING & PAYMENT TRACKER.xlsx +
-- the "Revised" dashboards).
--   * a bill has a category (O&M, PV, SD-CLAIM) and its own service from / to dates
--   * Short Certified Amount: what the client certified below the net payable
--   * certified amount = net payable − short certified, where
--     net payable = total − (statutory + SD + penalty + withhold − withhold released + other)
--   * a payment carries the same category
-- Everything else (ledger, registers, aging, refundable balances) is derived at read-time.
-- =====================================================================

ALTER TABLE app.om_bills
  ADD COLUMN category        text          NOT NULL DEFAULT 'O&M' CHECK (category IN ('O&M', 'PV', 'SD-CLAIM')),
  ADD COLUMN service_from    date,
  ADD COLUMN service_to      date,
  ADD COLUMN short_certified numeric(14,2) NOT NULL DEFAULT 0 CHECK (short_certified >= 0);

UPDATE app.om_bills
   SET service_from = (service_month || '-01')::date,
       service_to   = ((service_month || '-01')::date + interval '1 month' - interval '1 day')::date
 WHERE service_from IS NULL;

ALTER TABLE app.om_bills
  ALTER COLUMN service_from SET NOT NULL,
  ALTER COLUMN service_to   SET NOT NULL,
  ADD CONSTRAINT om_bills_service_range CHECK (service_to >= service_from);

ALTER TABLE app.om_payments
  ADD COLUMN category text NOT NULL DEFAULT 'O&M' CHECK (category IN ('O&M', 'PV', 'SD-CLAIM'));

-- the old certified amount ignored SD and withholding; recompute it with the revised rule
UPDATE app.om_bills
   SET certified_amount = total_amount
         - (statutory_deduction + sd_deduction + penalty_deduction + withhold_deduction - withhold_released + other_deduction)
         - short_certified;
