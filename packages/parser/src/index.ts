// @devresponse/voice-parser (W1-PARSE; design 7.7, 12): the parser role's app, and the `local`
// clients other roles reach it through. README.md has the wiring.

export { createParserApp, type ParserApp, type ParserAppOptions } from './app.ts';
export { type ChildOverride, childEnvironment } from './children.ts';
export {
  createLocalDocumentExtractor,
  ERROR_ANSWER_MAX_BYTES,
  extractionAnswerBytes,
  type Fetch,
  type LocalClientOptions,
  LocalDocumentExtractor,
} from './client.ts';
export { env, parserClientSettingsFromEnv } from './env.ts';
export { OCR_PAGE_TIMEOUT_MS } from './limits.ts';
