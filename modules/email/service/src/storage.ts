// Where a mail's bodies live (db/migrations email baseline header): in object storage, through the active
// store (`adapterFor('storage')`), under `orgs/{org}/email/{message}/`, apart from the uploads' folders
// (`orgs/{org}/files/`) that the knowledge drift job lists for orphans. Reads try every store that may
// hold the object (7.1: "reads try both"); a deletion deletes the message's folder in every one of them.
// The organization purge deletes everything under `orgs/{org}/`, this folder included.

import { type AdapterLookup, storesThatMayHold } from '@devresponse/voice-contracts';

const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

function segment(id: string): string {
  if (!SEGMENT.test(id)) throw new TypeError(`an ID in an object key is 1 to 128 letters, digits, "_" or "-": ${id}`);
  return id;
}

/** A mail's folder, ending in `/`, so as a prefix it never covers another mail's. */
export function messageFolder(orgId: string, messageId: string): string {
  return `orgs/${segment(orgId)}/email/${segment(messageId)}/`;
}

export const textKey = (orgId: string, messageId: string) => `${messageFolder(orgId, messageId)}body.txt`;
export const htmlKey = (orgId: string, messageId: string) => `${messageFolder(orgId, messageId)}body.html`;
export const rawKey = (orgId: string, messageId: string) => `${messageFolder(orgId, messageId)}raw.json`;
export const attachmentKey = (orgId: string, messageId: string, attachmentId: string) =>
  `${messageFolder(orgId, messageId)}attachments/${segment(attachmentId)}`;

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** Writes `body` to the active store. */
export async function putObject(
  adapters: Pick<AdapterLookup, 'adapterFor'>,
  key: string,
  body: Uint8Array | string,
  contentType: string,
): Promise<number> {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  await adapters.adapterFor('storage').put(key, streamOf(bytes), { contentType });
  return bytes.length;
}

/** Reads a text object from the first store that has it; null when none does. */
export async function getText(
  adapters: Pick<AdapterLookup, 'adapters'>,
  key: string,
  maxBytes: number = 50_000_000,
): Promise<string | null> {
  for (const store of storesThatMayHold(adapters)) {
    const stream = await store.adapter.get(key, maxBytes);
    if (stream === null) continue;
    return await new Response(stream).text();
  }
  return null;
}

/** Deletes a mail's folder in every store that may hold it. Throws when a store kept a key. */
export async function deleteMessageObjects(
  adapters: Pick<AdapterLookup, 'adapters'>,
  orgId: string,
  messageId: string,
): Promise<number> {
  let deleted = 0;
  for (const store of storesThatMayHold(adapters)) {
    const result = await store.adapter.deletePrefix(messageFolder(orgId, messageId));
    if (result.failedKeys.length > 0) {
      throw new Error(`${store.id} kept ${result.failedKeys.length} objects of email message ${messageId}`);
    }
    deleted += result.deleted;
  }
  return deleted;
}
