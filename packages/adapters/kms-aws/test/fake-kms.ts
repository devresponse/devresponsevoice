// An HTTP-level fake of AWS KMS for the adapter's tests: the AWS JSON 1.1 protocol of `Encrypt` and
// `Decrypt` (X-Amz-Target `TrentService.*`), with aliases, encryption contexts read as a map, and the
// exceptions KMS answers. It checks no signature. Ciphertexts name the key that made them, as KMS's
// do, and are sealed with AES-256-GCM over the context, so a changed context or byte is refused.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { VendorFailureKind } from '@devresponse/voice-contracts';

const ACCOUNT_ARN = 'arn:aws:kms:ca-central-1:000000000000';
export const FAKE_KMS_ALIAS = 'alias/voice-credentials-test';
const IV_BYTES = 12;
const utf8 = new TextEncoder();

/** Web Crypto's key type; Node's typings declare `CryptoKey` as a value only. */
type AesKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** One injected failure, answered to the next request. */
type Failure = { kind: VendorFailureKind } | { kind: 'timeout'; holdMs: number };

export class FakeKms {
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  readonly #keys = new Map<string, Promise<AesKey>>();
  readonly #failures: Failure[] = [];
  #current: string;
  #count = 1;
  #requests = 0;

  constructor() {
    this.#current = `${ACCOUNT_ARN}:key/fake-0001`;
    this.#server = createServer((req, res) => {
      void this.#handle(req, res);
    });
    this.#server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });
  }

  /** Starts listening on a free local port and resolves to the endpoint URL. */
  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    const { port } = this.#server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async close(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  /** Points the alias at a new key, as a manual rotation of imported key material does. Returns its ARN. */
  rotate(): string {
    this.#count += 1;
    this.#current = `${ACCOUNT_ARN}:key/fake-${String(this.#count).padStart(4, '0')}`;
    return this.#current;
  }

  /** The next request fails as `kind` says; a `timeout` is held for `holdMs` and then answered 500. */
  failNext(kind: VendorFailureKind, holdMs = 2_000): void {
    this.#failures.push(kind === 'timeout' ? { kind, holdMs } : { kind });
  }

  get requests(): number {
    return this.#requests;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.#requests += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const failure = this.#failures.shift();
    if (failure !== undefined) {
      if (failure.kind === 'timeout') {
        await new Promise((resolve) => setTimeout(resolve, 'holdMs' in failure ? failure.holdMs : 0));
        if (!res.destroyed) answerError(res, 500, 'KMSInternalException');
        return;
      }
      const [status, type] = FAILURE_ANSWERS[failure.kind];
      answerError(res, status, type);
      return;
    }
    const target = String(req.headers['x-amz-target'] ?? '');
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    } catch {
      answerError(res, 400, 'SerializationException');
      return;
    }
    try {
      if (target === 'TrentService.Encrypt') return answer(res, await this.#encrypt(body));
      if (target === 'TrentService.Decrypt') return answer(res, await this.#decrypt(body));
      answerError(res, 400, 'UnknownOperationException');
    } catch (error) {
      answerError(res, 400, error instanceof KmsException ? error.type : 'ValidationException');
    }
  }

  async #encrypt(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const arn = this.#resolve(String(body.KeyId ?? ''));
    const plaintext = Buffer.from(String(body.Plaintext ?? ''), 'base64');
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: contextBytes(body.EncryptionContext) },
        await this.#key(arn),
        plaintext,
      ),
    );
    const name = utf8.encode(arn);
    const blob = Buffer.concat([Buffer.from([name.length]), name, iv, sealed]);
    return { CiphertextBlob: blob.toString('base64'), KeyId: arn, EncryptionAlgorithm: 'SYMMETRIC_DEFAULT' };
  }

  async #decrypt(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const blob = Buffer.from(String(body.CiphertextBlob ?? ''), 'base64');
    const length = blob[0] ?? 0;
    if (blob.length <= 1 + length + IV_BYTES) throw new KmsException('InvalidCiphertextException');
    const arn = blob.subarray(1, 1 + length).toString('utf8');
    if (!this.#keys.has(arn)) throw new KmsException('InvalidCiphertextException');
    if (body.KeyId !== undefined && this.#resolve(String(body.KeyId)) !== arn) {
      throw new KmsException('IncorrectKeyException');
    }
    const iv = blob.subarray(1 + length, 1 + length + IV_BYTES);
    try {
      const opened = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: contextBytes(body.EncryptionContext) },
        await this.#key(arn),
        blob.subarray(1 + length + IV_BYTES),
      );
      return {
        Plaintext: Buffer.from(opened).toString('base64'),
        KeyId: arn,
        EncryptionAlgorithm: 'SYMMETRIC_DEFAULT',
      };
    } catch {
      throw new KmsException('InvalidCiphertextException');
    }
  }

  /** An alias or ARN to the key's ARN; an unknown one is NotFoundException. */
  #resolve(keyId: string): string {
    if (keyId === FAKE_KMS_ALIAS || keyId === `${ACCOUNT_ARN}:${FAKE_KMS_ALIAS}`) return this.#current;
    if (keyId.startsWith(`${ACCOUNT_ARN}:key/`)) return keyId;
    throw new KmsException('NotFoundException');
  }

  #key(arn: string): Promise<AesKey> {
    let key = this.#keys.get(arn);
    if (key === undefined) {
      key = crypto.subtle
        .digest('SHA-256', utf8.encode(`fake-kms\n${arn}`))
        .then((material) =>
          crypto.subtle.importKey('raw', material, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
        );
      this.#keys.set(arn, key);
    }
    return key;
  }
}

class KmsException extends Error {
  readonly type: string;
  constructor(type: string) {
    super(type);
    this.type = type;
  }
}

/** How KMS answers each kind of failure: its status and exception type. */
const FAILURE_ANSWERS: Record<Exclude<VendorFailureKind, 'timeout'>, [number, string]> = {
  unavailable: [500, 'KMSInternalException'],
  quota: [400, 'LimitExceededException'],
  rate_limited: [400, 'ThrottlingException'],
  auth: [400, 'AccessDeniedException'],
  invalid_request: [400, 'ValidationException'],
  not_found: [400, 'NotFoundException'],
};

function contextBytes(context: unknown): Uint8Array<ArrayBuffer> {
  const entries = Object.entries((context ?? {}) as Record<string, string>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return utf8.encode(JSON.stringify(entries));
}

function answer(res: ServerResponse, body: Record<string, unknown>): void {
  res.writeHead(200, { 'content-type': 'application/x-amz-json-1.1' });
  res.end(JSON.stringify(body));
}

function answerError(res: ServerResponse, status: number, type: string): void {
  res.writeHead(status, { 'content-type': 'application/x-amz-json-1.1', 'x-amzn-errortype': type });
  res.end(JSON.stringify({ __type: type, message: `fake ${type}` }));
}
