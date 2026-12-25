-- "EB power" is now "Grid Power" and "Safety shoes" is now "PPE Kits" on plants that already exist.
-- Only the default names are changed; a name a client typed themselves stays.
UPDATE app.parameters SET name = 'Grid Power consumed'
  WHERE code = 'EB_KWH' AND lower(name) = 'eb power consumed';
UPDATE app.parameters SET short_name = 'Grid Power'
  WHERE code = 'EB_KWH' AND lower(short_name) = 'eb power';

UPDATE app.safety_items s SET name = 'PPE Kits'
  WHERE lower(s.name) = 'safety shoes'
    AND NOT EXISTS (SELECT 1 FROM app.safety_items o
                    WHERE o.tenant_id = s.tenant_id AND o.plant_id = s.plant_id AND o.name = 'PPE Kits');
UPDATE app.parameters SET name = 'PPE Kits available'
  WHERE lower(name) = 'safety shoes available';
UPDATE app.parameters SET short_name = 'PPE Kits'
  WHERE lower(short_name) = 'safety shoes';
