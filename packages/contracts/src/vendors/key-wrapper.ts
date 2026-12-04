// The key management service behind organization credentials (7.5): AWS KMS in ca-central-1,
// with our own imported key material, wraps each row's data key. Adapter: `adapters/kms-aws`,
// with a local fake (W1-CRED). Not a switchable dependency: the secrets fallback is a runbook (7.1).
// It lives here because an adapter may import only contracts (AGENTS.md rule 3).

export interface WrappedKey {
  /** The KMS key that wrapped it, so a rotated key can still unwrap old rows. */
  keyId: string;
  ciphertext: Uint8Array;
}

export interface KeyWrapper {
  readonly id: string;
  /** Wraps a fresh 256-bit data key for one credential row. `context` binds it to the row (KMS encryption context). */
  wrap(dataKey: Uint8Array, context: Readonly<Record<string, string>>): Promise<WrappedKey>;
  /** Unwraps it; fails when the context differs from the one it was wrapped with. */
  unwrap(wrapped: WrappedKey, context: Readonly<Record<string, string>>): Promise<Uint8Array>;
}
