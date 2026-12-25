// The model LLM jobs run on by default (7.1 "LLM jobs": short summaries and translations), chosen
// from Anthropic's current models in December 2026 for cost and speed (QUESTIONS.md Q3).
export const ANTHROPIC_DEFAULT_TEXT_MODEL = 'claude-haiku-5-5';

// The model that answers text chats when Anthropic is the active adapter (design 21.1): the same one,
// which answers fast and costs little (QUESTIONS.md Q9).
export const ANTHROPIC_DEFAULT_CHAT_MODEL = 'claude-haiku-5-5';
