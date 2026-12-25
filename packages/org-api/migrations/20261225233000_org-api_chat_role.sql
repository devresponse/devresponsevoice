-- The text chat's own role (design 21.2): its copies report to the operator's health like the edge's.
ALTER TABLE org_api_copies DROP CONSTRAINT org_api_copies_role_check;
ALTER TABLE org_api_copies ADD CONSTRAINT org_api_copies_role_check
  CHECK (role IN ('edge', 'runner', 'parser', 'chat'));
