// Checking a recording's first bytes against the type the engine declares (IN-8; 10.9: uploads are
// checked the same way), and reading those bytes without losing them from the stream.

/** Whether the bytes start as the declared audio type does; an unknown type fails. */
export function checkAudioHead(head: Uint8Array, contentType: string): boolean {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  const ascii = (from: number, text: string) => [...text].every((char, i) => head[from + i] === char.charCodeAt(0));
  switch (type) {
    case 'audio/wav':
    case 'audio/wave':
    case 'audio/x-wav':
      return ascii(0, 'RIFF') && ascii(8, 'WAVE');
    case 'audio/mpeg':
    case 'audio/mp3':
      return ascii(0, 'ID3') || (head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0);
    case 'audio/ogg':
      return ascii(0, 'OggS');
    case 'audio/webm':
      return head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
      return ascii(4, 'ftyp');
    default:
      return false;
  }
}

/** The object key's extension for a checked type. */
export function extensionFor(contentType: string): string {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (type.includes('wav')) return 'wav';
  if (type === 'audio/mpeg' || type === 'audio/mp3') return 'mp3';
  if (type === 'audio/ogg') return 'ogg';
  if (type === 'audio/webm') return 'webm';
  return 'm4a';
}

/**
 * Reads at least `bytes` bytes (fewer when the stream is shorter) and gives them back with a stream
 * that yields everything, those bytes first.
 */
export async function withHead(
  stream: ReadableStream<Uint8Array>,
  bytes: number,
): Promise<{ head: Uint8Array; body: ReadableStream<Uint8Array> }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let done = false;
  while (size < bytes) {
    const next = await reader.read();
    if (next.done) {
      done = true;
      break;
    }
    chunks.push(next.value);
    size += next.value.byteLength;
  }
  const head = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    head.set(chunk, at);
    at += chunk.byteLength;
  }
  let first = true;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (first) {
        first = false;
        if (head.byteLength > 0) controller.enqueue(head);
        if (done) controller.close();
        return;
      }
      const next = await reader.read();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { head, body };
}
