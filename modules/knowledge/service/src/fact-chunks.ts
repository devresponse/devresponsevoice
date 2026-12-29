// The chunks of FAQs and services (design 7.6: searchKnowledge searches "documents, FAQs and
// services"; contracts ToolPassage kinds `faq` and `service`; QUESTIONS.md Q7, Q21). Each such fact is
// one chunk, rewritten in the transaction that writes the fact, so a search finds the new text by
// keyword from that commit and never the old text again; deleting the fact deletes its chunk
// (`ON DELETE CASCADE`). The `knowledge.embed_fact` job then adds the chunk's vector. External indexes
// follow through the outbox, by the fact's ID as the chunk's document (src/outbox.ts): a rewrite or a
// deletion removes the old chunk there, and the embedding job upserts the new one with its vector.

import { domain, type Services } from '@devresponse/voice-api-kit';
import { knowledgeTokens, type OrgTransaction } from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import type { JobSender } from '@devresponse/voice-jobs';
import { chunkLanguage, normalizeText } from './chunking.ts';
import { type KnowledgeTx, kdb, scoped, withKnowledge } from './db.ts';
import type { Fact, FaqPayload, ServicePayload } from './facts.ts';
import { liveGenerations, POSTGRES_INDEX } from './generations.ts';
import { queueRemoval, queueUpserts } from './outbox.ts';
import { isVector, vectorText } from './vectors.ts';

/** The facts that are searched as chunks. Hours and closures are getOrgHours' alone. */
export type IndexedFactKind = 'faq' | 'service';

/** Which fact the `knowledge.embed_fact` job embeds. */
export interface FactRef {
  orgId: string;
  factId: string;
}

/** A FAQ as a passage: its question, then its answer, on the next line. */
export function faqChunkText(faq: FaqPayload): string {
  return normalizeText(`${faq.question.trim()}\n${faq.answer.trim()}`);
}

/**
 * A service as a passage: its name, description, duration and price, a sentence each, such as
 * "Haircut. A wash, cut and style. 45 minutes. Price: 40.00 CAD." (QUESTIONS.md Q21).
 */
export function serviceChunkText(service: ServicePayload): string {
  const parts = [
    service.name,
    service.description,
    service.durationMinutes === null ? null : `${service.durationMinutes} minutes`,
    service.price === null ? null : `Price: ${amountText(service.price.amountMinor, service.price.currency)}`,
    service.priceNote === null ? null : service.price === null ? `Price: ${service.priceNote}` : service.priceNote,
  ];
  return normalizeText(
    parts
      .map((part) => part?.trim() ?? '')
      .filter((part) => part.length > 0)
      .map(sentence)
      .join(' '),
  );
}

/** The text of a fact's one chunk. */
export function factChunkText(fact: Fact<'faq'> | Fact<'service'>): string {
  return fact.kind === 'faq' ? faqChunkText(fact.payload) : serviceChunkText(fact.payload);
}

/**
 * Replaces the fact's chunk, in the transaction that writes the fact. The new chunk joins every live
 * generation at once by keyword (a `knowledge.vectors` row without a vector, QUESTIONS.md Q8); its vector
 * follows from the `knowledge.embed_fact` job, which the caller queues in the same transaction. The
 * chunk it replaces leaves the external indexes through the outbox.
 */
export async function writeFactChunk(
  tx: OrgTransaction,
  fact: Fact<'faq'> | Fact<'service'>,
  now: Date,
  send: JobSender,
): Promise<string> {
  return scoped(tx, (db) => writeChunk(db, tx, fact, now, send));
}

async function writeChunk(
  db: KnowledgeTx,
  tx: OrgTransaction,
  fact: Fact<'faq'> | Fact<'service'>,
  now: Date,
  send: JobSender,
): Promise<string> {
  const replaced = await db.deleteFrom('knowledge.chunks').where('fact_id', '=', fact.id).executeTakeFirst();
  if (Number(replaced.numDeletedRows) > 0) await queueRemoval(send, tx, fact.id);
  const text = factChunkText(fact);
  const id = newId('chunk', now.getTime());
  await db
    .insertInto('knowledge.chunks')
    .values({
      id,
      org_id: tx.orgId,
      kind: fact.kind,
      fact_id: fact.id,
      seq: 0,
      text,
      language: chunkLanguage(text),
      token_count: knowledgeTokens(text),
      page: null,
      source: 'fact',
      ocr_confidence: null,
    })
    .execute();
  const generations = await db
    .selectFrom('knowledge.index_state')
    .select(['generation', 'fingerprint'])
    .where('adapter', '=', POSTGRES_INDEX)
    .where('status', '!=', 'retired')
    .execute();
  if (generations.length > 0) {
    await db
      .insertInto('knowledge.vectors')
      .values(
        generations.map((generation) => ({
          org_id: tx.orgId,
          chunk_id: id,
          generation: generation.generation,
          fingerprint: generation.fingerprint,
          embedding: null,
        })),
      )
      .execute();
  }
  return id;
}

/**
 * The `knowledge.embed_fact` job's work: embeds the fact's chunk with the active embedder (the
 * organization's own key, contracts Q17) and saves the vector in every live generation that holds
 * that embedder's vectors, and the chunk by keyword in the others (7.6 "Generations"). An
 * organization's first chunk starts its generation 1; `queueFill` queues the organization's re-embed when
 * a generation got the chunk by keyword only (src/reembed.ts; QUESTIONS.md Q34). The chunk goes to the
 * external spaces of the generations holding its vector through the outbox. A chunk the fact replaced
 * or deleted meanwhile is left alone: its own job, or none, follows. Throws while the embedder fails,
 * so the job retries.
 */
export async function embedFactChunk(
  s: Services,
  ref: FactRef,
  queueFill: (tx: OrgTransaction) => Promise<void>,
): Promise<'embedded' | 'gone'> {
  const chunks = await withKnowledge(s.db, ref.orgId, (tx) =>
    kdb(tx)
      .selectFrom('knowledge.chunks')
      .select(['id', 'text'])
      .where('fact_id', '=', ref.factId)
      .orderBy('seq')
      .execute(),
  );
  if (chunks.length === 0) return 'gone';
  const embedded = await domain(s, 'failover').withFailover(
    'embeddings',
    async (embedder) => ({
      fingerprint: embedder.fingerprint,
      vectors: await embedder.embed(
        chunks.map((chunk) => chunk.text),
        { inputType: 'document' },
      ),
    }),
    { orgId: ref.orgId },
  );
  if (embedded.vectors.length !== chunks.length || !embedded.vectors.every(isVector)) {
    throw new Error('the embedder answered malformed vectors');
  }
  return withKnowledge(s.db, ref.orgId, async (tx) => {
    const db = kdb(tx);
    const vectors = new Map(chunks.map((chunk, i) => [chunk.id, embedded.vectors[i] as number[]]));
    // Locked, so a concurrent rewrite of the fact waits for this save or this save sees it gone.
    const still = await db
      .selectFrom('knowledge.chunks')
      .select('id')
      .where('fact_id', '=', ref.factId)
      .where('id', 'in', [...vectors.keys()])
      .forUpdate()
      .execute();
    if (still.length === 0) return 'gone';
    const generations = await liveGenerations(tx, embedded.fingerprint);
    for (const generation of generations) {
      const withVectors = generation.fingerprint === embedded.fingerprint;
      const rows = still.map((chunk) => ({
        org_id: tx.orgId,
        chunk_id: chunk.id,
        generation: generation.generation,
        fingerprint: generation.fingerprint,
        embedding: withVectors ? vectorText(vectors.get(chunk.id) as number[]) : null,
      }));
      await db
        .insertInto('knowledge.vectors')
        .values(rows)
        .onConflict((conflict) =>
          withVectors
            ? conflict
                .columns(['chunk_id', 'generation'])
                .doUpdateSet({ embedding: (eb) => eb.ref('excluded.embedding') })
            : conflict.columns(['chunk_id', 'generation']).doNothing(),
        )
        .execute();
    }
    if (generations.some((generation) => generation.fingerprint !== embedded.fingerprint)) await queueFill(tx);
    await queueUpserts(
      s.jobs.send,
      tx,
      still.map((chunk) => ({ chunkId: chunk.id, docKey: ref.factId })),
      generations
        .filter((generation) => generation.fingerprint === embedded.fingerprint)
        .map((generation) => generation.generation),
    );
    return 'embedded';
  });
}

/** A part as a sentence: it ends with a full stop unless it already ends a sentence. */
function sentence(part: string): string {
  return /[.!?…:;]$/u.test(part) ? part : `${part}.`;
}

/** An amount in minor units as its major units with the currency's own decimals, such as `40.00 CAD`. */
function amountText(amountMinor: number, currency: string): string {
  let digits = 2;
  try {
    digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    // A code Intl doesn't know keeps two decimals.
  }
  return `${(amountMinor / 10 ** digits).toFixed(digits)} ${currency}`;
}
