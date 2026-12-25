// The chat's own words, in the languages it speaks (contracts `ChatLanguageSchema`): what a widget shows
// when its organization wrote nothing, and the frame of the instant answers (answers.ts).

import type { ChatLanguage, Weekday } from '@devresponse/voice-contracts';

export interface ChatWords {
  title: string;
  greeting(org: string): string;
  hello: string;
  welcome: string;
  /** Nothing was found to answer with. */
  nothing: string;
  /** A visitor who wants the team, or an appointment, and what follows once they sent the form. */
  offerMessage: string;
  offerAppointment: string;
  messageSent: string;
  appointmentSent: string;
  askedAppointment: string;
  forService: string;
  when: string;
  /** The answer broke off, or none could be made. */
  failed: string;
  openNow: string;
  closedNow: string;
  hours: string;
  closed: string;
  closures: string;
  midnight: string;
  services: string;
  from(title: string): string;
  minutes(count: number): string;
  days: Readonly<Record<Weekday, string>>;
}

export const WORDS: Readonly<Record<ChatLanguage, ChatWords>> = {
  en: {
    title: 'Chat with us',
    greeting: (org) => `Hello! I'm the automated assistant of ${org}. What would you like to know?`,
    hello: 'Hello! What would you like to know? You can ask about our hours, our services or anything else.',
    welcome: "You're welcome! Is there anything else you'd like to know?",
    nothing: "I couldn't find an answer to that. Could you ask it another way, or leave a message for our team?",
    offerMessage: 'You can leave a message for our team here, and they will get back to you.',
    offerAppointment: 'You can ask for an appointment here. Our team will contact you to confirm the time.',
    messageSent: 'Thank you. Our team has your message and will get back to you.',
    appointmentSent: 'Thank you. Our team has your request and will contact you to confirm the time.',
    askedAppointment: 'I would like an appointment.',
    forService: 'For:',
    when: 'When:',
    failed: 'Something went wrong. Please try again in a moment.',
    openNow: "We're open now.",
    closedNow: "We're closed now.",
    hours: 'Our hours:',
    closed: 'closed',
    closures: 'Upcoming closures:',
    midnight: 'midnight',
    services: 'Our services:',
    from: (title) => `From “${title}”:`,
    minutes: (count) => `${count} min`,
    days: {
      mon: 'Monday',
      tue: 'Tuesday',
      wed: 'Wednesday',
      thu: 'Thursday',
      fri: 'Friday',
      sat: 'Saturday',
      sun: 'Sunday',
    },
  },
  fr: {
    title: 'Clavardez avec nous',
    greeting: (org) => `Bonjour ! Je suis l’assistant automatisé de ${org}. Que voulez-vous savoir ?`,
    hello:
      'Bonjour ! Que voulez-vous savoir ? Vous pouvez poser une question sur nos heures, nos services ou autre chose.',
    welcome: 'Avec plaisir ! Voulez-vous savoir autre chose ?',
    nothing:
      'Je n’ai pas trouvé de réponse à cette question. Pouvez-vous la poser autrement ou laisser un message à notre équipe ?',
    offerMessage: 'Vous pouvez laisser un message à notre équipe ici, et elle vous répondra.',
    offerAppointment:
      'Vous pouvez demander un rendez-vous ici. Notre équipe communiquera avec vous pour confirmer l’heure.',
    messageSent: 'Merci. Notre équipe a votre message et vous répondra.',
    appointmentSent: 'Merci. Notre équipe a votre demande et communiquera avec vous pour confirmer l’heure.',
    askedAppointment: 'J’aimerais un rendez-vous.',
    forService: 'Pour :',
    when: 'Quand :',
    failed: 'Un problème est survenu. Veuillez réessayer dans un instant.',
    openNow: 'Nous sommes ouverts en ce moment.',
    closedNow: 'Nous sommes fermés en ce moment.',
    hours: 'Nos heures :',
    closed: 'fermé',
    closures: 'Fermetures à venir :',
    midnight: 'minuit',
    services: 'Nos services :',
    from: (title) => `Tiré de « ${title} » :`,
    minutes: (count) => `${count} min`,
    days: {
      mon: 'Lundi',
      tue: 'Mardi',
      wed: 'Mercredi',
      thu: 'Jeudi',
      fri: 'Vendredi',
      sat: 'Samedi',
      sun: 'Dimanche',
    },
  },
};
