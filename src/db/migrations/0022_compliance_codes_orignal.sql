-- Statutory compliance codes follow the client's reference dashboard: originals end in "-ORIGNAL" (their spelling).
UPDATE app.compliance_records SET code_no = regexp_replace(code_no, '-ORIGINAL$', '-ORIGNAL') WHERE code_no LIKE '%-ORIGINAL';
