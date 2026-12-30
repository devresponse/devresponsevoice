// QR codes that open a website or the organization's public business page (design 22). The printed code
// holds a short address of Voice's own, so where it leads can change after it is printed.

import { z } from 'zod';

/** Every number of the QR codes (22). */
export const QR_LIMITS = {
  /** Codes one organization may have. */
  CODES_MAX: 500,
  /** A code's name, in characters. */
  NAME_MAX_CHARS: 100,
  /** A web address, in characters. */
  URL_MAX_CHARS: 2_000,
  /** The message printed on a sign, in characters: it fits even the smallest card. */
  MESSAGE_MAX_CHARS: 80,
  /** The days `last_30_days` counts, today included. */
  RECENT_DAYS: 30,
} as const;

/** Where a code leads: a web address of its own, or the organization's public business page. */
export const QrTargetSchema = z.enum(['url', 'profile']);
export type QrTarget = z.infer<typeof QrTargetSchema>;

/** The printed sign's look: a yellow card, a white sheet that uses less toner, or a black card. */
export const QrTemplateSchema = z.enum(['signal', 'front_desk', 'night']);
export type QrTemplate = z.infer<typeof QrTemplateSchema>;

/** The size of one sign. Every size prints on A4 paper: 1, 2, 4 or 8 to a sheet. */
export const QrSizeSchema = z.enum(['a4', 'a5', 'a6', 'a7']);
export type QrSize = z.infer<typeof QrSizeSchema>;

/** What the middle of the code shows: the product's name, or nothing. */
export const QrMarkSchema = z.enum(['name', 'none']);
export type QrMark = z.infer<typeof QrMarkSchema>;

/** The languages the sign's own words exist in: those of the Voice UI. */
export const QrLanguageSchema = z.enum(['en', 'es', 'fr', 'hi', 'ja', 'pt', 'uk', 'zh']);
export type QrLanguage = z.infer<typeof QrLanguageSchema>;

/** How a code is printed. */
export interface QrSign {
  template: QrTemplate;
  size: QrSize;
  mark: QrMark;
  /** Null: the sign's own words in its language. */
  message: string | null;
  language: QrLanguage;
}

/** What a code's address may be made of: no letter that reads like a digit, and one case only. */
export const QR_SLUG_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
export const QR_SLUG_LENGTH = 10;
export const QR_SLUG = /^[2-9a-hjkmnp-z]{10}$/;

/**
 * The address a code may lead to, as a browser writes it, or null for one it may not: only a web page,
 * and none with a name and password in it, which a printed code would give to everybody.
 */
export function qrTargetUrl(text: string): string | null {
  const trimmed = text.trim();
  // `URL` also takes `https:example.com`, which reads like a mistake.
  if (!/^https?:\/\//i.test(trimmed) || !URL.canParse(trimmed)) return null;
  const url = new URL(trimmed);
  if (url.username !== '' || url.password !== '' || url.hostname === '') return null;
  return url.href;
}

/** A web address a code may lead to, as the person typed it. */
export const QrTargetUrlSchema = z
  .string()
  .min(1)
  .max(QR_LIMITS.URL_MAX_CHARS)
  .refine((text) => qrTargetUrl(text) !== null, 'a web address such as https://www.example.com/menu')
  // Written as a browser does, one letter can become nine characters.
  .refine(
    (text) => (qrTargetUrl(text)?.length ?? 0) <= QR_LIMITS.URL_MAX_CHARS,
    `an address of at most ${QR_LIMITS.URL_MAX_CHARS} characters once its special letters are encoded`,
  );
