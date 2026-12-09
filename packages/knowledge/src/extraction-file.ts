// The extracted text kept with a document's files (7.7: "The extracted text is saved with the
// document's files, so a chunking change never pays for OCR twice"), at `{file prefix}extracted.json`,
// under the upload's folder, so deletion step 4 and the drift job treat it with the original.

import { domain, type Services } from '@devresponse/voice-api-kit';
import { storesThatMayHold, UPLOAD_LIMITS } from '@devresponse/voice-contracts';
import { z } from 'zod';

/** What a document's extraction file holds (QUESTIONS.md Q15). */
export const ExtractionFileSchema = z.strictObject({
  version: z.literal(1),
  /** Every page in order; a page waiting for OCR has empty text and its number in `ocrPending`. */
  pages: z.array(
    z.strictObject({
      n: z.number().int().positive(),
      text: z.string(),
      source: z.enum(['text', 'ocr']),
      confidence: z.number().min(0).max(100).optional(),
    }),
  ),
  warnings: z.array(z.string().max(500)).max(1000),
  /** The pages extraction flagged for OCR that OCR hasn't read yet. */
  ocrPending: z.array(z.number().int().positive()),
  /** The pages extraction flagged for OCR, read or not (`counts.ocr_pages`). */
  ocrPages: z.array(z.number().int().positive()),
});
export type ExtractionFile = z.infer<typeof ExtractionFileSchema>;

/** The extraction file's key under the document's file prefix. */
export function extractionKey(filePrefix: string): string {
  return `${filePrefix}extracted.json`;
}

/** The plain text the agent reads (`GET …/text`): the pages read so far, in order. */
export function extractedText(file: ExtractionFile): string {
  return file.pages
    .map((page) => page.text.trim())
    .filter((text) => text !== '')
    .join('\n\n');
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of stream) {
    parts.push(part);
    size += part.byteLength;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/**
 * Reads an object from each store in turn, as every reader does, since a storage switch leaves
 * earlier files in the other store (7.7 step 4). Null when no store has it. `maxBytes` caps the read.
 */
export async function readFromStores(s: Services, key: string, maxBytes: number): Promise<Uint8Array | null> {
  for (const { adapter } of storesThatMayHold(s.adapters)) {
    const stream = await adapter.get(key, maxBytes);
    if (stream !== null) return readAll(stream);
  }
  return null;
}

/** The extraction file's cap: at most the document's own cap, which its text never passes in JSON by much. */
const EXTRACTION_FILE_MAX_BYTES = UPLOAD_LIMITS.KNOWLEDGE_DOCUMENT_MAX_BYTES * 4;

/** The document's extraction file, or null when none is saved yet (or a store holds one it can't read). */
export async function loadExtraction(s: Services, filePrefix: string): Promise<ExtractionFile | null> {
  const bytes = await readFromStores(s, extractionKey(filePrefix), EXTRACTION_FILE_MAX_BYTES);
  if (bytes === null) return null;
  try {
    const parsed = ExtractionFileSchema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    if (parsed.success) return parsed.data;
  } catch {
    // Falls through: unreadable, as if absent, so extraction runs again.
  }
  s.logger.warn('a document has an extraction file that does not parse; extracting again', { prefix: filePrefix });
  return null;
}

/** Saves the extraction file to the active store, through failover (7.3). */
export async function saveExtraction(s: Services, filePrefix: string, file: ExtractionFile): Promise<void> {
  const body = new TextEncoder().encode(JSON.stringify(ExtractionFileSchema.parse(file)));
  await domain(s, 'failover').withFailover('storage', (store) =>
    store.put(extractionKey(filePrefix), new Blob([body]).stream(), { contentType: 'application/json' }),
  );
}
