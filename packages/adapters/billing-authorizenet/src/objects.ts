// The parts of Authorize.net's answers the adapter reads, and the contract's records made of them. The
// names are the API's own (its schema AnetApiSchema.xsd; the official `authorizenet` package 1.0.10).

import type { ChargeRecord, Money, OrgId, RefundRecord } from '@devresponse/voice-contracts';
import { saleOf, type UnmadeCharge, unmadeId, voidId } from './references.ts';

export interface TransactionSummary {
  transId: string;
  submitTimeUTC: string;
  transactionStatus: string;
  invoiceNumber?: string;
}

export interface TransactionDetails {
  transId: string;
  /** Of a refund: the payment it pays back. */
  refTransId?: string;
  submitTimeUTC: string;
  transactionType: string;
  transactionStatus: string;
  /** 1 approved, 2 declined, 3 an error, 4 held for a person to look at. */
  responseCode: number | string;
  order?: { invoiceNumber?: string; description?: string };
  requestedAmount?: number | string;
  authAmount: number | string;
  tax?: { amount?: number | string };
  payment?: { creditCard?: { cardNumber?: string } };
  profile?: { customerProfileId?: string; customerPaymentProfileId?: string };
}

export interface TransactionResponse {
  responseCode?: string;
  /** What the bank itself said. */
  rawResponseCode?: string;
  transId?: string;
  errors?: ReadonlyArray<{ errorCode?: string }>;
}

export interface CustomerProfile {
  customerProfileId: string;
  paymentProfiles?: ReadonlyArray<{ customerPaymentProfileId: string }>;
}

export interface BatchSummary {
  batchId: string;
}

/** A time of theirs; one that names no zone is in UTC. */
export function instant(text: string): Date {
  const at = new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(text) ? text : `${text}Z`);
  if (Number.isNaN(at.getTime())) throw new Error('Authorize.net gave a time that is none');
  return at;
}

export const toDecimal = ({ amountMinor }: Money): string => (amountMinor / 100).toFixed(2);
const toMinor = (amount: number | string | undefined): number => Math.round(Number(amount ?? 0) * 100);

/** What a transaction moved, or would have, tax included. */
export const totalOf = (details: TransactionDetails): number =>
  Math.max(toMinor(details.authAmount), toMinor(details.requestedAmount));

/** The payment was made, and hasn't been given to the bank for the day yet: it can only be taken back whole. */
export const UNSETTLED: ReadonlySet<string> = new Set(['capturedPendingSettlement', 'pendingSettlement']);

const STATUS: Readonly<Record<string, ChargeRecord['status']>> = {
  capturedPendingSettlement: 'paid',
  pendingSettlement: 'paid',
  pendingFinalSettlement: 'paid',
  updatingSettlement: 'paid',
  settledSuccessfully: 'paid',
  approvedReview: 'paid',
  couldNotVoid: 'paid',
  chargeback: 'paid',
  chargebackReversal: 'paid',
  returnedItem: 'paid',
  // Held by the account's fraud filters until a person looks at it there.
  FDSPendingReview: 'waiting',
  FDSAuthorizedPendingReview: 'waiting',
  underReview: 'waiting',
  authorizedPendingCapture: 'waiting',
  authorizedPendingRelease: 'waiting',
  failedReview: 'void',
  expired: 'void',
};

function statusOf({ transactionStatus, responseCode }: TransactionDetails): ChargeRecord['status'] {
  // Taken back before it settled: it was paid, and all of it went back (`voidRecord`). One that was held
  // and never approved took no money.
  if (transactionStatus === 'voided') return Number(responseCode) === 1 ? 'paid' : 'void';
  return STATUS[transactionStatus] ?? 'failed';
}

/** The charge a transaction is; null for a refund, or a sale that isn't ours. */
export function chargeRecord(details: TransactionDetails, currency: string): ChargeRecord | null {
  if (details.transactionType === 'refundTransaction') return null;
  const sale = saleOf(details.order?.description);
  const status = statusOf(details);
  const tax = toMinor(details.tax?.amount);
  const at = instant(details.submitTimeUTC);
  return {
    kind: 'charge',
    id: details.transId,
    orgId: sale?.orgId ?? null,
    orderId: sale?.id ?? null,
    subscriptionId: null,
    customerId: details.profile?.customerProfileId ?? null,
    status,
    amount: { amountMinor: totalOf(details) - tax, currency },
    tax: { amountMinor: tax, currency },
    paymentId: details.transId,
    failure: status === 'failed' ? 'card' : null,
    // Nothing here tries again by itself, and there is no page to pay a refused charge on.
    retryAt: null,
    payUrl: null,
    number: details.transId,
    receiptUrl: null,
    period: null,
    createdAt: at,
    paidAt: status === 'paid' ? at : null,
  };
}

/** A charge that was refused before a card was asked, as the record it would be. */
export function unmadeRecord(charge: UnmadeCharge, status: 'failed' | 'void' = 'failed'): ChargeRecord {
  return {
    kind: 'charge',
    id: unmadeId(charge),
    orgId: charge.orgId as OrgId,
    orderId: charge.orderId,
    subscriptionId: null,
    customerId: charge.customerId,
    status,
    amount: charge.amount,
    tax: charge.tax,
    paymentId: null,
    failure: status === 'failed' ? 'card' : null,
    retryAt: null,
    payUrl: null,
    number: null,
    receiptUrl: null,
    period: null,
    createdAt: charge.at,
    paidAt: null,
  };
}

const REFUND_STATUS: Readonly<Record<string, RefundRecord['status']>> = {
  refundSettledSuccessfully: 'paid',
  refundPendingSettlement: 'waiting',
  // Held for a person, as a payment can be. Until they decide, nobody may pay it back again.
  FDSPendingReview: 'waiting',
  FDSAuthorizedPendingReview: 'waiting',
  underReview: 'waiting',
  pendingFinalSettlement: 'waiting',
  updatingSettlement: 'waiting',
};

export function refundRecord(details: TransactionDetails, currency: string): RefundRecord | null {
  if (details.transactionType !== 'refundTransaction') return null;
  return {
    kind: 'refund',
    id: details.transId,
    refundId: saleOf(details.order?.description)?.id ?? null,
    paymentId: details.refTransId ?? null,
    status: REFUND_STATUS[details.transactionStatus] ?? 'failed',
    total: { amountMinor: totalOf(details), currency },
    createdAt: instant(details.submitTimeUTC),
  };
}

/** The refund that a payment taken back before it settled is; null while it isn't. */
export function voidRecord(details: TransactionDetails, currency: string): RefundRecord | null {
  if (details.transactionStatus !== 'voided' || statusOf(details) !== 'paid') return null;
  return {
    kind: 'refund',
    id: voidId(details.transId),
    // Authorize.net keeps no note on it.
    refundId: null,
    paymentId: details.transId,
    status: 'paid',
    total: { amountMinor: totalOf(details), currency },
    createdAt: instant(details.submitTimeUTC),
  };
}

/** What a refused charge means (the API's "response reason codes"). */
export const REASON = {
  DUPLICATE: '11',
  /** The card itself: its number or date isn't valid, it has expired, or this account doesn't take its kind. */
  CARD: new Set(['6', '7', '8', '17', '27', '28', '37', '44', '45', '65', '78', '315', '316', '317']),
  /** "An error occurred during processing. Please try again." */
  TRY_AGAIN: new Set(['19', '20', '21', '22', '23', '25', '26', '35', '52', '57', '58', '59', '60', '61', '62', '63']),
} as const;

/** The bank wants the card's holder to confirm the payment, which nobody present can't. */
export const CONFIRM_RESPONSE = '1A';
