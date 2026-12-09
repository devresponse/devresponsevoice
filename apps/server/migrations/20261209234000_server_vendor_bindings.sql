-- The first vendor_bindings rows (design 7.1, 7.2, 7.4; briefs QUESTIONS.md Q8): one for each
-- dependency whose live adapter this build codes. Each row lists 7.1's whole order, with the live
-- adapter `live` and the others `coded`: the adapter lookup skips one that no build codes yet, and
-- W1-FAIL's prepare makes a coded one Ready, so a later fallback needs no new row. Mode `auto`, except
-- `manual` for carrier.numbers, which only an operator switches (MANUAL_ONLY_DEPENDENCIES).
-- An existing row is never replaced (ON CONFLICT DO NOTHING), so this can't undo a switch.
-- outbound.routes (W2-DIAL) and payments (phase 4) get their rows when their live adapter is coded.
--
-- vendor_bindings is the platform's (forced row-level security), so the rows are written as
-- voice_platform, whatever user runs the migrations; RESET ROLE hands the transaction back to that
-- user for the migration's own bookkeeping.

SET LOCAL ROLE voice_platform;

INSERT INTO vendor_bindings (dependency, adapter_order, levels, mode, active) VALUES
  ('voice.inbound', ARRAY['gpt-live', 'ultravox', 'elevenlabs'],
    '{"gpt-live": "live", "ultravox": "coded", "elevenlabs": "coded"}', 'auto', 'gpt-live'),
  ('voice.outbound', ARRAY['gpt-live', 'ultravox', 'elevenlabs'],
    '{"gpt-live": "live", "ultravox": "coded", "elevenlabs": "coded"}', 'auto', 'gpt-live'),
  ('carrier', ARRAY['twilio', 'telnyx'],
    '{"twilio": "live", "telnyx": "coded"}', 'auto', 'twilio'),
  ('carrier.numbers', ARRAY['twilio', 'telnyx'],
    '{"twilio": "live", "telnyx": "coded"}', 'manual', 'twilio'),
  ('email', ARRAY['ses', 'postmark'],
    '{"ses": "live", "postmark": "coded"}', 'auto', 'ses'),
  ('llm.jobs', ARRAY['openai', 'anthropic'],
    '{"openai": "live", "anthropic": "coded"}', 'auto', 'openai'),
  ('embeddings', ARRAY['openai', 'cohere', 'voyage'],
    '{"openai": "live", "cohere": "coded", "voyage": "coded"}', 'auto', 'openai'),
  ('search.index', ARRAY['postgres', 'turbopuffer', 'kosha'],
    '{"postgres": "live", "turbopuffer": "coded", "kosha": "coded"}', 'auto', 'postgres'),
  ('storage', ARRAY['r2', 's3'],
    '{"r2": "live", "s3": "coded"}', 'auto', 'r2'),
  ('document.extraction', ARRAY['local', 'azure_di'],
    '{"local": "live", "azure_di": "coded"}', 'auto', 'local')
ON CONFLICT (dependency) DO NOTHING;

RESET ROLE;
