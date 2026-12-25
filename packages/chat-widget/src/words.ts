// The panel's own words, in the languages the chat speaks.

import type { ChatLanguage } from '@devresponse/voice-contracts';

export const WORDS = {
  en: {
    notice: 'Answers are automated and can be wrong.',
    ask: 'Ask a question',
    send: 'Send',
    close: 'Close chat',
    again: 'New chat',
    writing: 'Writing an answer',
    you: 'You asked',
    answer: 'Answer',
    team: 'Our team',
    from: 'From',
    hours: 'our hours',
    services: 'our services',
    failed: 'The answer could not be loaded. Check your connection and try again.',
    busy: 'Too many messages at once. Wait a minute and try again.',
    check: 'Complete the check above to start the chat.',
    retry: 'Try again',
    other: 'Français',
  },
  fr: {
    notice: 'Les réponses sont automatisées et peuvent contenir des erreurs.',
    ask: 'Posez une question',
    send: 'Envoyer',
    close: 'Fermer le clavardage',
    again: 'Nouvelle conversation',
    writing: 'Rédaction de la réponse',
    you: 'Votre question',
    answer: 'Réponse',
    team: 'Notre équipe',
    from: 'Source :',
    hours: 'nos heures',
    services: 'nos services',
    failed: 'La réponse n’a pas pu être chargée. Vérifiez votre connexion et réessayez.',
    busy: 'Trop de messages à la fois. Attendez une minute et réessayez.',
    check: 'Terminez la vérification ci-dessus pour commencer.',
    retry: 'Réessayer',
    other: 'English',
  },
} as const satisfies Record<ChatLanguage, Record<string, string>>;

/** The first language wanted that the widget offers, or the widget's default. */
export function pickLanguage(offered: readonly ChatLanguage[], wanted: ReadonlyArray<string | null>): ChatLanguage {
  for (const one of wanted) {
    const found = offered.find((language) => one?.toLowerCase().split('-')[0] === language);
    if (found !== undefined) return found;
  }
  return offered[0] ?? 'en';
}
