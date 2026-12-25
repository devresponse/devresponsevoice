-- The binding of `llm.chat` (design 7.1, 21.1): OpenAI live, Anthropic coded until an operator prepares
-- it. An existing row is never replaced. Written as voice_platform, as the first bindings were.

SET LOCAL ROLE voice_platform;

INSERT INTO vendor_bindings (dependency, adapter_order, levels, mode, active) VALUES
  ('llm.chat', ARRAY['openai', 'anthropic'], '{"openai": "live", "anthropic": "coded"}', 'auto', 'openai')
ON CONFLICT (dependency) DO NOTHING;

RESET ROLE;
