// A child's entry (7.7 "Parser service"): started by the parser role with `node:child_process`, on
// the parent's own runtime, with an environment holding only PATH. It reads one frame on stdin (the
// job, then the file), writes one JSON answer on stdout and exits. It holds no secret, opens no
// connection and writes nothing to disk but OCR's language links (ocr.ts). The parent's timer, memory
// watchdog and output cap bound it; whatever it answers is checked again by the client.

import { ChildJobSchema, unframe } from '../protocol.ts';
import { convertGreeting } from './audio.ts';
import { runJob } from './extract.ts';

async function readStdin(): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Uint8Array);
  return Buffer.concat(chunks);
}

function answer(value: unknown, exitCode: number): void {
  process.stdout.write(`${JSON.stringify(value)}\n`, () => process.exit(exitCode));
}

process.on('uncaughtException', () => answer({ ok: false, code: 'internal_error' }, 1));
process.on('unhandledRejection', () => answer({ ok: false, code: 'internal_error' }, 1));

try {
  const { job, file } = unframe(await readStdin());
  const parsed = ChildJobSchema.safeParse(job);
  if (!parsed.success) answer({ ok: false, badRequest: 'job' }, 0);
  else if (parsed.data.kind === 'greeting') {
    const { type, target, limits } = parsed.data;
    answer(await convertGreeting(file, type, target, limits), 0);
  } else answer(await runJob(parsed.data, file), 0);
} catch {
  answer({ ok: false, code: 'internal_error' }, 1);
}
