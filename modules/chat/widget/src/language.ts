// What the loader needs of the languages, kept apart from the panel's words: every page of a website
// loads this.

import type { ChatLanguage } from '@devresponse/voice-contracts';

export const BUTTON_WORDS = {
  en: { close: 'Close chat', new: 'new' },
  fr: { close: 'Fermer le clavardage', new: 'nouveaux' },
} as const satisfies Record<ChatLanguage, Record<string, string>>;

/** The first language wanted that the widget offers, or the widget's default. */
export function pickLanguage(offered: readonly ChatLanguage[], wanted: ReadonlyArray<string | null>): ChatLanguage {
  for (const one of wanted) {
    const found = offered.find((language) => one?.toLowerCase().split('-')[0] === language);
    if (found !== undefined) return found;
  }
  return offered[0] ?? 'en';
}
