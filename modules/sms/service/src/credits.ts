// What a text costs in AI credits (docs/design/billing-design.md, "Billable events"; contracts
// BillingLimits.holdUse, countUse). A text is named to the limits by its own sms.messages ID, so it is
// held and charged once however often a job or a webhook runs.
//
// - Before it goes, the credits its estimated segments cost are held; once the carrier took it they are
//   charged for the segments the carrier counted, else for the estimate; a text that didn't go gives
//   them back. The carrier's status webhook corrects the count later (inbound.ts).
// - A text received is charged for its estimated segments: a carrier bills those too.
// - On the organization's own carrier account a text costs no credits, and a claim code AlloPages sends
//   (SMS_CLAIM_CODE_SOURCE) costs nothing and is never refused for want of credits.

import {
  type CountableUse,
  type MeteredUse,
  type OrgTransaction,
  type PaidBy,
  SMS_CLAIM_CODE_SOURCE,
} from '@devresponse/voice-contracts';
import type { SmsDeps } from './deps.ts';

/** The characters a GSM 03.38 text counts as one, and those it counts as two (3GPP TS 23.038, 6.2.1). */
const GSM_BASIC = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
);
const GSM_EXTENDED = new Set('\f^{}\\[~]|€');

/** The segments a carrier will most likely count for `body`: 160 or 70 characters, 153 or 67 each when longer. */
export function estimateSegments(body: string): number {
  let units = 0;
  let gsm = true;
  for (const char of body) {
    if (GSM_BASIC.has(char)) units += 1;
    else if (GSM_EXTENDED.has(char)) units += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (!gsm) units = body.length;
  const [single, each] = gsm ? [160, 153] : [70, 67];
  return units <= single ? 1 : Math.ceil(units / each);
}

/** The text as the limits know it. */
export function textUse(
  kind: 'text_sent' | 'text_received',
  messageId: string,
  quantity: number,
  paidBy: PaidBy,
): MeteredUse {
  return { kind, source: { module: 'sms', id: messageId }, quantity, paidBy };
}

/** Whether a text is a claim code AlloPages asked for, by its row's `source_module`. */
export function isClaimCode(sourceModule: string | null | undefined): boolean {
  return sourceModule === SMS_CLAIM_CODE_SOURCE;
}

/** Charges a sent text for `segments`, or changes what it was charged for before. */
export async function countSent(
  tx: OrgTransaction,
  deps: SmsDeps,
  text: { messageId: string; sourceModule: string | null; segments: number; paidBy: PaidBy; carrier: string },
): Promise<void> {
  const use: CountableUse = {
    ...textUse('text_sent', text.messageId, text.segments, text.paidBy),
    vendor: text.carrier,
    ...(isClaimCode(text.sourceModule) ? { free: 'verification_code' as const } : {}),
  };
  await deps.limits().countUse(tx, use);
}
