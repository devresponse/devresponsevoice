// The AWS KMS key wrapper (design 7.5, 12; contracts QUESTIONS.md Q11): each organization
// credential row's data key is wrapped by our own key in AWS KMS (ca-central-1, imported key
// material), bound to the row by the KMS encryption context. Unwrapped data keys are cached by the
// credentials package, so KMS is never on the call path.
//
// Failures are VendorErrors with a kind (7.3; contracts Q6). The client makes one attempt per call
// and gives up after `timeoutMs`: retries belong to the caller, which caches what it unwrapped.

import { DecryptCommand, EncryptCommand, KMSClient, type KMSClientConfig } from '@aws-sdk/client-kms';
import type { KeyWrapper, VendorFailureKind, WrappedKey } from '@devresponse/voice-contracts';
import { VendorError } from '@devresponse/voice-contracts';

/** The adapter ID, as VendorErrors and logs name it. */
export const KMS_AWS_ADAPTER_ID = 'kms-aws';

/** How long one KMS request may take before it fails as `timeout`. */
export const KMS_DEFAULT_TIMEOUT_MS = 5_000;

export interface KmsKeyWrapperOptions {
  /**
   * The key that wraps new data keys: a key ID, a key ARN, an alias name (`alias/voice-credentials`)
   * or an alias ARN. Point an alias at a new key to rotate: rows wrapped before still unwrap, because
   * each one names the key that wrapped it (`WrappedKey.keyId`, the key's ARN).
   */
  keyId: string;
  /** Default `ca-central-1` (7.5). */
  region?: string;
  /** Static credentials. Without them, the AWS SDK's default chain applies. */
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  /** Another endpoint, such as a local fake of KMS in tests. */
  endpoint?: string;
  /** Default KMS_DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** A KeyWrapper over AWS KMS `Encrypt` and `Decrypt` (7.5). */
export class KmsKeyWrapper implements KeyWrapper {
  readonly id = KMS_AWS_ADAPTER_ID;
  readonly #keyId: string;
  readonly #client: KMSClient;
  readonly #timeoutMs: number;

  constructor(options: KmsKeyWrapperOptions) {
    if (options.keyId.trim().length === 0) throw new TypeError('KmsKeyWrapper: keyId is empty');
    this.#keyId = options.keyId;
    this.#timeoutMs = options.timeoutMs ?? KMS_DEFAULT_TIMEOUT_MS;
    const config: KMSClientConfig = {
      region: options.region ?? 'ca-central-1',
      // One attempt: a failure is the caller's to count and retry (7.3).
      maxAttempts: 1,
    };
    if (options.credentials !== undefined) config.credentials = options.credentials;
    if (options.endpoint !== undefined) config.endpoint = options.endpoint;
    this.#client = new KMSClient(config);
  }

  async wrap(dataKey: Uint8Array, context: Readonly<Record<string, string>>): Promise<WrappedKey> {
    const answer = await this.#send('wrap', (abortSignal) =>
      this.#client.send(
        new EncryptCommand({ KeyId: this.#keyId, Plaintext: dataKey, EncryptionContext: contextOf(context) }),
        { abortSignal },
      ),
    );
    if (answer.CiphertextBlob === undefined || answer.KeyId === undefined) {
      throw this.#error('unavailable', 'KMS Encrypt answered without a ciphertext or a key ID');
    }
    return { keyId: answer.KeyId, ciphertext: new Uint8Array(answer.CiphertextBlob) };
  }

  async unwrap(wrapped: WrappedKey, context: Readonly<Record<string, string>>): Promise<Uint8Array> {
    const answer = await this.#send('unwrap', (abortSignal) =>
      this.#client.send(
        new DecryptCommand({
          CiphertextBlob: wrapped.ciphertext,
          // Naming the key makes KMS refuse a ciphertext that another key wrapped.
          KeyId: wrapped.keyId,
          EncryptionContext: contextOf(context),
        }),
        { abortSignal },
      ),
    );
    if (answer.Plaintext === undefined) throw this.#error('unavailable', 'KMS Decrypt answered without a plaintext');
    return new Uint8Array(answer.Plaintext);
  }

  /** Closes the client's connections. */
  close(): void {
    this.#client.destroy();
  }

  async #send<T>(what: 'wrap' | 'unwrap', request: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      return await request(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) {
        throw this.#error('timeout', `KMS gave no answer to ${what} within ${this.#timeoutMs} ms`, error);
      }
      throw this.#failure(what, error);
    } finally {
      clearTimeout(timer);
    }
  }

  #failure(what: string, error: unknown): VendorError {
    const { name, status } = describe(error);
    const kind = failureKind(name, status);
    // The message names the exception only: KMS's own message may quote the request.
    return this.#error(kind, `KMS refused ${what}: ${name ?? 'an unknown error'}`, error, status);
  }

  #error(kind: VendorFailureKind, message: string, cause?: unknown, status?: number): VendorError {
    return new VendorError({
      kind,
      adapter: this.id,
      message,
      ...(status === undefined ? {} : { status }),
      ...(cause === undefined ? {} : { cause }),
    });
  }
}

/** KMS reads the context as a map; a fresh object keeps the caller's frozen one untouched. */
function contextOf(context: Readonly<Record<string, string>>): Record<string, string> {
  return { ...context };
}

function describe(error: unknown): { name: string | undefined; status: number | undefined } {
  if (typeof error !== 'object' || error === null) return { name: undefined, status: undefined };
  const { name, code, $metadata } = error as {
    name?: unknown;
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const status = typeof $metadata?.httpStatusCode === 'number' ? $metadata.httpStatusCode : undefined;
  const label = typeof name === 'string' && name !== 'Error' ? name : typeof code === 'string' ? code : undefined;
  return { name: label, status };
}

/** KMS exceptions that mean the request or the ciphertext was wrong: our side (7.3). */
const INVALID_REQUEST = new Set([
  'InvalidCiphertextException',
  'IncorrectKeyException',
  'InvalidKeyUsageException',
  'InvalidGrantTokenException',
  'ValidationException',
  'SerializationException',
]);

/** KMS and AWS exceptions that mean our credentials or permissions were refused. */
const AUTH = new Set([
  'AccessDeniedException',
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'IncompleteSignature',
  'MissingAuthenticationToken',
  'ExpiredTokenException',
  'InvalidClientTokenId',
  'CredentialsProviderError',
]);

/**
 * KMS can't do it now: its own failures, and a key that is disabled, pending deletion or waiting
 * for its imported material. Counted toward the breaker, so an operator is told (7.3).
 */
const UNAVAILABLE = new Set([
  'KMSInternalException',
  'DependencyTimeoutException',
  'KeyUnavailableException',
  'DisabledException',
  'KMSInvalidStateException',
  'ExpiredImportTokenException',
]);

/** Network errors from the HTTP client: the service couldn't be reached. */
const NETWORK = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ETIMEDOUT', 'TimeoutError']);

/** Maps a KMS exception to a VendorFailureKind (contracts errors.ts). */
export function failureKind(name: string | undefined, status: number | undefined): VendorFailureKind {
  if (name !== undefined) {
    if (name === 'ThrottlingException') return 'rate_limited';
    // A KMS quota (resource or request) was exceeded: the account can't take the request (Q6).
    if (name === 'LimitExceededException') return 'quota';
    if (name === 'NotFoundException') return 'not_found';
    if (AUTH.has(name)) return 'auth';
    if (INVALID_REQUEST.has(name)) return 'invalid_request';
    if (UNAVAILABLE.has(name) || NETWORK.has(name)) return 'unavailable';
  }
  if (status === 402) return 'quota';
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status === 404) return 'not_found';
  if (status !== undefined && status >= 400 && status < 500) return 'invalid_request';
  // 5xx, and anything without a status: the service can't do it now.
  return 'unavailable';
}
