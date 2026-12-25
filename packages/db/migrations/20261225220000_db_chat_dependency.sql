-- `llm.chat`, the model that answers text chats, is a dependency of its own (design 7.1, 21.1), so
-- vendor_bindings may hold a row for it. Its first row is written by the server's migration.

ALTER TABLE vendor_bindings DROP CONSTRAINT vendor_bindings_dependency_check;
ALTER TABLE vendor_bindings ADD CONSTRAINT vendor_bindings_dependency_check CHECK (
  dependency IN (
    'voice.inbound', 'voice.outbound', 'carrier', 'carrier.numbers', 'outbound.routes', 'email', 'llm.jobs',
    'llm.chat', 'embeddings', 'search.index', 'storage', 'payments', 'document.extraction'
  )
);
