-- What a later `Carrier.ensureTrunk` needs to patch a trunk again (contracts Q250; packages/credentials
-- QUESTIONS.md Q19): the name the trunk was created under at the carrier (`TrunkSpec.name`), unique
-- within one carrier account, and, for a trunk with termination, the carrier's credential list
-- (`TrunkSpec.termination.credentialRef`). The monthly rotation patches only `termination`, and an
-- inbound failover only `origination`, both by that name. The password stays in W1-CRED's
-- `termination_credentials`; the geo permissions are TOLL_FRAUD_CONTROLS.TERMINATION_GEO.

ALTER TABLE trunks ADD COLUMN name text;
-- No code has written a trunk yet; a row added by hand takes its ID as its name.
UPDATE trunks SET name = id WHERE name IS NULL;
ALTER TABLE trunks ALTER COLUMN name SET NOT NULL;
ALTER TABLE trunks ADD CONSTRAINT trunks_carrier_credential_id_name_key UNIQUE (carrier, credential_id, name);

-- Each trunk has a credential list of its own: rotating a list replaces what it holds, so a list two
-- trunks of one account shared would lock one of them out. Rows without termination (null) don't clash.
ALTER TABLE trunks ADD COLUMN termination_credential_ref text;
ALTER TABLE trunks ADD CONSTRAINT trunks_carrier_credential_id_termination_credential_ref_key
  UNIQUE (carrier, credential_id, termination_credential_ref);
