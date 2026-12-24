-- O&M billing: the client types the certified amount, so a bill can exist before it is certified (NULL).
-- short_certified stays as the stored difference (net payable − certified; 0 until certified).
ALTER TABLE app.om_bills
  ALTER COLUMN certified_amount DROP NOT NULL,
  ALTER COLUMN certified_amount DROP DEFAULT;
