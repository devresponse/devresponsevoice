// The types an upload may be, by kind, and the content types each is declared and stored with
// (design 10.9 step 2: "documents: PDF, DOCX, TXT, MD up to 25 MB; greetings: WAV or MP3 up to 5 MB";
// 7.7 "File checks"; contracts Q184, UploadFileTypes). The parser's short type (`pdf`, `wav`…) is what
// the record carries; the content type is what the signed PUT fixes and the final copy is served with.

import {
  type ExtractableType,
  type GreetingType,
  UPLOAD_LIMITS,
  type UploadFileType,
  type UploadKind,
} from '@devresponse/voice-contracts';

/** The content type each checked type is stored and served with (10.9 step 4, "Downloads"). */
export const CONTENT_TYPE_OF: Readonly<Record<UploadFileType, string>> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
  md: 'text/markdown',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
};

/**
 * The content types `POST /v1/uploads` accepts, lowercased and without parameters, and the type each
 * declares: the canonical ones above, and the other names browsers give the same files
 * (QUESTIONS.md Q4).
 */
const DECLARED: Readonly<Record<string, UploadFileType>> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/x-markdown': 'md',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/vnd.wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
};

/** The types each kind may hold (UploadFileTypes). */
export const TYPES_OF_KIND: {
  readonly knowledge_document: readonly ExtractableType[];
  readonly greeting: readonly GreetingType[];
} = {
  knowledge_document: ['pdf', 'docx', 'txt', 'md'],
  greeting: ['wav', 'mp3'],
};

/** The largest file of each kind, in bytes (UPLOAD_LIMITS). */
export function maxBytesOf(kind: UploadKind): number {
  return kind === 'greeting' ? UPLOAD_LIMITS.GREETING_MAX_BYTES : UPLOAD_LIMITS.KNOWLEDGE_DOCUMENT_MAX_BYTES;
}

/** A content type lowercased, without parameters or spaces: `Text/Plain; charset=UTF-8` is `text/plain`. */
export function bareContentType(contentType: string): string {
  return (contentType.split(';')[0] ?? '').trim().toLowerCase();
}

/** The type a declared content type names, or null when it names none Voice takes. */
export function declaredFileType(contentType: string): UploadFileType | null {
  return Object.hasOwn(DECLARED, bareContentType(contentType))
    ? (DECLARED[bareContentType(contentType)] ?? null)
    : null;
}

/** Whether the kind may hold the type. */
export function kindTakes(kind: UploadKind, type: UploadFileType): boolean {
  return (TYPES_OF_KIND[kind] as readonly UploadFileType[]).includes(type);
}

/** The file name extensions that name a type Voice takes, and the type each names. */
const EXTENSIONS: Readonly<Record<string, UploadFileType>> = {
  pdf: 'pdf',
  docx: 'docx',
  txt: 'txt',
  text: 'txt',
  md: 'md',
  markdown: 'md',
  wav: 'wav',
  wave: 'wav',
  mp3: 'mp3',
};

/**
 * Whether the file name's extension agrees with the declared type (7.7 "File checks": "the declared
 * extension and the type read from the bytes must match"). A name without an extension, or with one
 * that names no type Voice takes, says nothing and agrees; one that names another type disagrees, so a
 * `.doc`, `.exe` or `.docm` passes only if the bytes do, and `Menu.pdf` can't be declared as text
 * (QUESTIONS.md Q5). Text files agree with either text type: their bytes can't tell TXT from MD.
 */
export function extensionAgrees(fileName: string, type: UploadFileType): boolean {
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0 || dot === fileName.length - 1) return true;
  const extension = fileName
    .slice(dot + 1)
    .trim()
    .toLowerCase();
  if (!Object.hasOwn(EXTENSIONS, extension)) return true;
  const named = EXTENSIONS[extension];
  if (named === type) return true;
  return isText(named) && isText(type);
}

function isText(type: UploadFileType | undefined): boolean {
  return type === 'txt' || type === 'md';
}
