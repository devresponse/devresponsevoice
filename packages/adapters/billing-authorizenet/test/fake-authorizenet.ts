// An HTTP-level fake of the parts of Authorize.net's API the adapter uses, built from its reference and
// the official `authorizenet` package 1.0.10: one address, a request named by its first part, answers of
// 200 with codes of their own behind a byte order mark, transactions that settle once a day, and signed
// webhooks. It refuses a part it doesn't know, and parts out of the schema's order, as the real one does.
// It can't stand for the real one: runbook.md has what to try in a sandbox account.

import { createHmac } from 'node:crypto';
import type { VendorFailureKind } from '@devresponse/voice-contracts';
import type { BillingProviderDriver, CardAnswer } from '@devresponse/voice-contracts/suites';
import { invoiceNumber, pageOf } from '../src/references.ts';

// biome-ignore lint/suspicious/noExplicitAny: the API's objects as JSON; the adapter's types say what they hold
type Json = Record<string, any>;

/** The parts each part may have, in the schema's order. A part that isn't here holds a value. */
const PARTS: Readonly<Record<string, readonly string[]>> = {
  merchantAuthentication: ['name', 'transactionKey'],
  createTransactionRequest: ['merchantAuthentication', 'refId', 'transactionRequest'],
  getTransactionDetailsRequest: ['merchantAuthentication', 'refId', 'transId'],
  getHostedPaymentPageRequest: ['merchantAuthentication', 'refId', 'transactionRequest', 'hostedPaymentSettings'],
  getHostedProfilePageRequest: ['merchantAuthentication', 'refId', 'customerProfileId', 'hostedProfileSettings'],
  createCustomerProfileRequest: ['merchantAuthentication', 'refId', 'profile', 'validationMode'],
  updateCustomerProfileRequest: ['merchantAuthentication', 'refId', 'profile'],
  getCustomerProfileRequest: ['merchantAuthentication', 'refId', 'customerProfileId'],
  createCustomerProfileFromTransactionRequest: [
    'merchantAuthentication',
    'refId',
    'transId',
    'customer',
    'customerProfileId',
  ],
  deleteCustomerPaymentProfileRequest: [
    'merchantAuthentication',
    'refId',
    'customerProfileId',
    'customerPaymentProfileId',
  ],
  getTransactionListForCustomerRequest: [
    'merchantAuthentication',
    'refId',
    'customerProfileId',
    'customerPaymentProfileId',
    'sorting',
    'paging',
  ],
  getUnsettledTransactionListRequest: ['merchantAuthentication', 'refId', 'status', 'sorting', 'paging'],
  getSettledBatchListRequest: [
    'merchantAuthentication',
    'refId',
    'includeStatistics',
    'firstSettlementDate',
    'lastSettlementDate',
  ],
  getTransactionListRequest: ['merchantAuthentication', 'refId', 'batchId', 'sorting', 'paging'],
  getMerchantDetailsRequest: ['merchantAuthentication', 'refId'],
  sorting: ['orderBy', 'orderDescending'],
  paging: ['limit', 'offset'],
  transactionRequest: [
    'transactionType',
    'amount',
    'currencyCode',
    'payment',
    'profile',
    'solution',
    'authCode',
    'refTransId',
    'splitTenderId',
    'order',
    'lineItems',
    'tax',
    'duty',
    'shipping',
    'taxExempt',
    'poNumber',
    'customer',
    'billTo',
    'shipTo',
    'customerIP',
    'transactionSettings',
    'userFields',
    'surcharge',
    'merchantDescriptor',
    'tip',
    'processingOptions',
    'subsequentAuthInformation',
  ],
  payment: ['creditCard'],
  creditCard: ['cardNumber', 'expirationDate', 'cardCode'],
  // Of a transaction, and of a customer.
  profile: [
    'createProfile',
    'merchantCustomerId',
    'description',
    'email',
    'customerProfileId',
    'paymentProfile',
    'shippingProfileId',
  ],
  paymentProfile: ['paymentProfileId', 'cardCode'],
  order: ['invoiceNumber', 'description', 'discountAmount'],
  tax: ['amount', 'name', 'description'],
  transactionSettings: ['setting'],
  hostedPaymentSettings: ['setting'],
  hostedProfileSettings: ['setting'],
  setting: ['settingName', 'settingValue'],
  processingOptions: ['isFirstRecurringPayment', 'isFirstSubsequentAuth', 'isSubsequentAuth', 'isStoredCredentials'],
};
const LONGEST: Readonly<Record<string, number>> = {
  invoiceNumber: 20,
  description: 255,
  merchantCustomerId: 20,
  email: 255,
  name: 31,
  refId: 20,
};

class Refused extends Error {
  readonly code: string;
  constructor(code: string, text: string) {
    super(text);
    this.code = code;
  }
}

/** Checks a part against the schema: known parts, in its order, none too long. */
function checkParts(name: string, value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) checkParts(name, item);
    return;
  }
  const allowed = PARTS[name];
  if (typeof value !== 'object' || value === null) {
    if (allowed !== undefined) throw new Refused('E00003', `${name} has no parts`);
    if (String(value).length > (LONGEST[name] ?? Number.POSITIVE_INFINITY)) {
      throw new Refused('E00015', `The field length is invalid for ${name}.`);
    }
    return;
  }
  if (allowed === undefined) throw new Refused('E00003', `The element '${name}' has invalid child elements.`);
  let last = -1;
  for (const [part, inner] of Object.entries(value)) {
    const at = allowed.indexOf(part);
    if (at <= last) throw new Refused('E00003', `The element '${name}' has invalid child element '${part}'.`);
    last = at;
    checkParts(part, inner);
  }
}

export interface FakeAuthorizeNetOptions {
  loginId: string;
  transactionKey: string;
  signatureKey: string;
  now?: () => Date;
  /** Moves the clock on, for `expire`. */
  advanceTo?: (at: Date) => void;
}

interface Card {
  id: string;
  /** The last four digits of the made-up card. */
  digits: string;
}

/** Kept here, because nothing else holds a request nobody answers: once collected, it is never aborted. */
const unanswered: Request[] = [];

export class FakeAuthorizeNet implements BillingProviderDriver {
  /** Every request, by its name, without the keys. */
  readonly requests: Array<{ name: string; parts: Json }> = [];
  /** Whether the customer ticks "save this card" on the payment page. */
  ticksSave = true;
  /** Whether the account's fraud filters hold the next payments for a person. */
  holds = false;
  /** The currencies the account takes. */
  currencies = ['CAD'];
  readonly #options: FakeAuthorizeNetOptions;
  readonly #customers = new Map<string, { merchantCustomerId: string; name: string; email: string; cards: Card[] }>();
  readonly #tokens = new Map<string, { at: number; customerId: string; sale: Json | null }>();
  readonly #transactions = new Map<string, Json>();
  readonly #batches = new Map<string, { at: Date; ids: string[] }>();
  #messages: Json[] = [];
  #failures: VendorFailureKind[] = [];
  #card: CardAnswer = 'paid';
  #count = 60_000_000_000;

  constructor(options: FakeAuthorizeNetOptions) {
    this.#options = options;
  }

  // HTTP --------------------------------------------------------------------------------------------------

  readonly fetch = async (request: Request): Promise<Response> => {
    const failure = this.#failures.shift();
    switch (failure) {
      case 'unavailable':
        return new Response('<html>Service Unavailable</html>', { status: 503 });
      case 'rate_limited':
        return new Response('', { status: 429, headers: { 'retry-after': '7' } });
      case 'timeout':
        unanswered.push(request);
        await new Promise((_, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
        break;
      default:
    }
    try {
      if (failure === 'auth') throw new Refused('E00007', 'User authentication failed.');
      if (failure === 'quota') throw new Refused('E00008', 'The account or API user is inactive.');
      const body = (await request.json()) as Json;
      const [[name, parts] = ['', {}], ...others] = Object.entries(body) as Array<[string, Json]>;
      if (others.length > 0 || PARTS[name] === undefined) throw new Refused('E00004', 'The name is invalid.');
      checkParts(name, parts);
      const { merchantAuthentication: keys, ...rest } = parts;
      if (keys?.name !== this.#options.loginId || keys?.transactionKey !== this.#options.transactionKey) {
        throw new Refused('E00007', 'User authentication failed due to invalid authentication values.');
      }
      this.requests.push({ name, parts: structuredClone(rest) });
      return answer('Ok', 'I00001', 'Successful.', this.#answer(name, rest));
    } catch (error) {
      if (error instanceof Refused) return answer('Error', error.code, error.message);
      throw error;
    }
  };

  #answer(name: string, parts: Json): Json {
    switch (name) {
      case 'getMerchantDetailsRequest':
        return { isTestMode: false, merchantName: 'DevResponse', currencies: this.currencies };
      case 'createCustomerProfileRequest':
        return this.#createCustomer(parts.profile);
      case 'updateCustomerProfileRequest': {
        const { merchantCustomerId, description, email, customerProfileId } = parts.profile;
        Object.assign(this.#customer(customerProfileId), { merchantCustomerId, name: description, email });
        return {};
      }
      case 'getCustomerProfileRequest': {
        const { cards, name: description, email } = this.#customer(parts.customerProfileId);
        const paymentProfiles = cards.map((card) => ({
          customerPaymentProfileId: card.id,
          payment: { creditCard: { cardNumber: `XXXX${card.digits}`, expirationDate: 'XXXX' } },
        }));
        return {
          profile: {
            customerProfileId: parts.customerProfileId,
            description,
            email,
            ...(cards.length === 0 ? {} : { paymentProfiles }),
          },
        };
      }
      case 'createCustomerProfileFromTransactionRequest':
        return this.#saveCard(parts);
      case 'deleteCustomerPaymentProfileRequest': {
        const customer = this.#customer(parts.customerProfileId);
        const card = customer.cards.findIndex((one) => one.id === parts.customerPaymentProfileId);
        if (card === -1) throw new Refused('E00040', 'The record cannot be found.');
        customer.cards.splice(card, 1);
        return {};
      }
      case 'getHostedPaymentPageRequest':
        return { token: this.#newToken(this.#sellable(parts.transactionRequest), parts.transactionRequest) };
      case 'getHostedProfilePageRequest':
        this.#customer(parts.customerProfileId);
        return { token: this.#newToken(parts.customerProfileId, null) };
      case 'createTransactionRequest':
        return this.#transact(parts.transactionRequest);
      case 'getTransactionDetailsRequest': {
        const { batchId: _, ...transaction } = this.#transaction(parts.transId);
        return { transaction };
      }
      case 'getTransactionListForCustomerRequest':
        this.#customer(parts.customerProfileId);
        return this.#listed(parts, (one) => {
          const { customerProfileId, customerPaymentProfileId } = one.profile ?? {};
          return customerProfileId === parts.customerProfileId && customerPaymentProfileId !== undefined;
        });
      case 'getUnsettledTransactionListRequest':
        return this.#listed(parts, (one) => one.batchId === undefined);
      case 'getTransactionListRequest':
        return this.#listed(parts, (one) => one.batchId === parts.batchId);
      case 'getSettledBatchListRequest': {
        const [first, last] = [new Date(parts.firstSettlementDate), new Date(parts.lastSettlementDate)];
        if (last.getTime() - first.getTime() > 31 * 86_400_000) {
          throw new Refused('E00013', 'The date range is invalid.');
        }
        const inRange = [...this.#batches].filter(([, { at }]) => at >= first && at <= last);
        const batchList = inRange.map(([batchId, { at }]) => ({
          batchId,
          settlementTimeUTC: at.toISOString(),
          settlementState: 'settledSuccessfully',
        }));
        return batchList.length === 0 ? {} : { batchList };
      }
      default:
        throw new Refused('E00004', 'The name is invalid.');
    }
  }

  #createCustomer({ merchantCustomerId, description, email }: Json): Json {
    for (const [id, one] of this.#customers) {
      if (one.merchantCustomerId === merchantCustomerId && one.name === description && one.email === email) {
        throw new Refused('E00039', `A duplicate record with ID ${id} already exists.`);
      }
    }
    const id = this.#newId();
    this.#customers.set(id, { merchantCustomerId, name: description, email, cards: [] });
    return { customerProfileId: id, customerPaymentProfileIdList: [] };
  }

  #customer(id: string) {
    const found = this.#customers.get(id);
    if (found === undefined) throw new Refused('E00040', 'The record cannot be found.');
    return found;
  }

  #transaction(id: string): Json {
    const found = this.#transactions.get(id);
    if (found === undefined) throw new Refused('E00040', 'The record cannot be found.');
    return found;
  }

  #saveCard({ transId, customerProfileId }: Json): Json {
    const customer = this.#customer(customerProfileId);
    const digits = this.#transaction(transId).payment.creditCard.cardNumber.slice(-4);
    const known = customer.cards.find((card) => card.digits === digits);
    if (known !== undefined) throw new Refused('E00039', 'A duplicate customer payment profile already exists.');
    if (customer.cards.length >= 10) throw new Refused('E00042', 'You cannot add more than 10 payment profiles.');
    const id = this.#newId();
    customer.cards.push({ id, digits });
    return { customerProfileId, customerPaymentProfileIdList: [id] };
  }

  #sellable(request: Json): string {
    if (request.transactionType !== 'authCaptureTransaction' || !(Number(request.amount) > 0)) {
      throw new Refused('E00013', 'The amount is invalid.');
    }
    if (!this.currencies.includes(request.currencyCode)) throw new Refused('E00013', 'The currency is invalid.');
    this.#customer(request.profile.customerProfileId);
    return request.profile.customerProfileId;
  }

  #listed({ paging, sorting }: Json, which: (one: Json) => boolean): Json {
    if (paging.limit > 1_000 || paging.offset < 1) throw new Refused('E00013', 'The paging is invalid.');
    const all = [...this.#transactions.values()].filter(which);
    if (sorting.orderDescending) all.reverse();
    const transactions = all.slice((paging.offset - 1) * paging.limit, paging.offset * paging.limit).map((one) => ({
      transId: one.transId,
      submitTimeUTC: one.submitTimeUTC,
      transactionStatus: one.transactionStatus,
      invoiceNumber: one.order?.invoiceNumber,
      settleAmount: one.settleAmount,
    }));
    return transactions.length === 0 ? {} : { transactions, totalNumInResultSet: all.length };
  }

  // Transactions --------------------------------------------------------------------------------------------

  #transact(request: Json): Json {
    switch (request.transactionType) {
      case 'authCaptureTransaction': {
        const customer = this.#customer(this.#sellable(request));
        const cardId = request.profile.paymentProfile?.paymentProfileId;
        const card = customer.cards.find((one) => one.id === cardId);
        if (card === undefined) throw new Refused('E00040', 'Customer Payment Profile ID not found.');
        return this.#sell(request, card);
      }
      case 'voidTransaction': {
        const paid = this.#transactions.get(request.refTransId);
        if (paid === undefined) return refusedWith('16', 'The transaction cannot be found.');
        if (paid.batchId !== undefined) return refusedWith('310', 'This transaction has already been settled.');
        if (paid.transactionStatus !== 'voided') {
          Object.assign(paid, { transactionStatus: 'voided', settleAmount: 0 });
          this.#tell('payment.void.created', paid.transId);
        }
        return { transactionResponse: { responseCode: '1', transId: paid.transId } };
      }
      case 'refundTransaction':
        return this.#payBack(request);
      default:
        throw new Refused('E00060', 'The transaction type is invalid.');
    }
  }

  /** Charges the card, unless the same was charged in the time the request compares with. */
  #sell(request: Json, card: Card, saved = true): Json {
    const window = settingOf(request, 'duplicateWindow') ?? '120';
    const twin = this.#twinOf(request, card, Number(window));
    if (twin) return refusedWith('11', 'A duplicate transaction has been submitted.');
    const paid = this.#card === 'paid';
    const held = paid && this.holds;
    const transId = this.#newId();
    this.#transactions.set(transId, {
      transId,
      submitTimeUTC: this.#now().toISOString(),
      transactionType: 'authCaptureTransaction',
      transactionStatus: held ? 'FDSPendingReview' : paid ? 'capturedPendingSettlement' : 'declined',
      responseCode: held ? 4 : paid ? 1 : 2,
      order: { ...request.order },
      authAmount: Number(request.amount),
      settleAmount: paid ? Number(request.amount) : 0,
      ...(request.tax === undefined ? {} : { tax: { amount: Number(request.tax.amount) } }),
      payment: { creditCard: { cardNumber: `XXXX${card.digits}`, expirationDate: 'XXXX' } },
      profile: {
        customerProfileId: request.profile.customerProfileId,
        ...(saved ? { customerPaymentProfileId: card.id } : {}),
      },
    });
    if (held) this.#tell('payment.fraud.held', transId);
    else if (paid) this.#tell('payment.authcapture.created', transId);
    if (paid) return { transactionResponse: { responseCode: held ? '4' : '1', transId } };
    const rawResponseCode = this.#card === 'confirm' ? '1A' : '05';
    const errors = [{ errorCode: '2', errorText: 'This transaction has been declined.' }];
    return { transactionResponse: { responseCode: '2', rawResponseCode, transId, errors } };
  }

  #twinOf(request: Json, card: Card, windowS: number): boolean {
    const since = this.#now().getTime() - windowS * 1_000;
    return [...this.#transactions.values()].some(
      (one) =>
        one.transactionType === request.transactionType &&
        one.order?.invoiceNumber === request.order?.invoiceNumber &&
        one.authAmount === Number(request.amount) &&
        one.payment.creditCard.cardNumber.endsWith(card.digits) &&
        new Date(one.submitTimeUTC).getTime() > since,
    );
  }

  #payBack(request: Json): Json {
    const paid = this.#transactions.get(request.refTransId);
    if (paid === undefined) return refusedWith('16', 'The transaction cannot be found.');
    const card = { id: '', digits: request.payment.creditCard.cardNumber };
    const sameCard = paid.payment.creditCard.cardNumber.endsWith(card.digits);
    if (paid.transactionStatus !== 'settledSuccessfully' || card.digits.length !== 4 || !sameCard) {
      return refusedWith('54', 'The referenced transaction does not meet the criteria for issuing a credit.');
    }
    const window = settingOf(request, 'duplicateWindow') ?? '120';
    if (this.#twinOf(request, card, Number(window))) return refusedWith('11', 'A duplicate has been submitted.');
    const before = [...this.#transactions.values()]
      .filter((one) => one.refTransId === paid.transId)
      .reduce((sum, one) => sum + one.authAmount, 0);
    if (before + Number(request.amount) > paid.authAmount + 0.001) {
      return refusedWith('55', 'The sum of credits against the referenced transaction would exceed original.');
    }
    const transId = this.#newId();
    this.#transactions.set(transId, {
      transId,
      refTransId: paid.transId,
      submitTimeUTC: this.#now().toISOString(),
      transactionType: 'refundTransaction',
      transactionStatus: this.holds ? 'FDSPendingReview' : 'refundPendingSettlement',
      responseCode: this.holds ? 4 : 1,
      order: { ...request.order },
      authAmount: Number(request.amount),
      settleAmount: Number(request.amount),
      payment: paid.payment,
    });
    this.#tell('payment.refund.created', transId);
    return { transactionResponse: { responseCode: this.holds ? '4' : '1', transId } };
  }

  // The provider's side ---------------------------------------------------------------------------------------

  failNext(kind: VendorFailureKind): void {
    this.#failures.push(kind);
  }

  cards(card: CardAnswer): void {
    this.#card = card;
  }

  /** The customer goes to the page and enters a card: a new one each time. */
  pay(checkoutId: string): void {
    const page = pageOf(checkoutId);
    if (page === null) throw new Error('no such page');
    const token = [...this.#tokens.values()].findLast(({ customerId, sale }) =>
      page.cardBefore === null
        ? sale?.order.invoiceNumber === invoiceNumber(page.orderId)
        : sale === null && customerId === page.customerId,
    );
    if (token === undefined || this.#now().getTime() - token.at > 15 * 60_000) throw new Error('the page has expired');
    const customer = this.#customer(token.customerId);
    const card = { id: this.#newId(), digits: String(this.#count).slice(-4) };
    if (token.sale === null) {
      if (this.#card === 'paid') customer.cards.push(card);
      return;
    }
    this.#sell(token.sale, card, this.ticksSave);
    if (this.#card === 'paid' && this.ticksSave) customer.cards.push(card);
  }

  expire(checkoutId: string): void {
    const page = pageOf(checkoutId);
    if (page === null || this.#options.advanceTo === undefined) throw new Error('no such page, or no clock');
    this.#options.advanceTo(new Date(page.expiresAt.getTime() + 16 * 60_000));
  }

  payCharge(): void {
    throw new Error('there is no page for a refused charge');
  }

  /** The bank gets the day's payments and refunds. */
  settle(): void {
    const batchId = this.#newId();
    const open = [...this.#transactions.values()].filter((one) => one.batchId === undefined);
    for (const one of open) {
      if (one.transactionStatus === 'FDSPendingReview') continue;
      one.batchId = batchId;
      if (one.transactionStatus === 'capturedPendingSettlement') one.transactionStatus = 'settledSuccessfully';
      if (one.transactionStatus === 'refundPendingSettlement') one.transactionStatus = 'refundSettledSuccessfully';
    }
    this.#batches.set(batchId, { at: this.#now(), ids: open.map((one) => one.transId) });
  }

  /** A person at the merchant approves a held payment, or doesn't. */
  review(transId: string, approved: boolean): void {
    const one = this.#transaction(transId);
    Object.assign(
      one,
      approved
        ? { transactionStatus: 'capturedPendingSettlement', responseCode: 1 }
        : { transactionStatus: 'voided', settleAmount: 0 },
    );
    this.#tell(`payment.fraud.${approved ? 'approved' : 'declined'}`, transId);
  }

  /** The newest transaction's ID. */
  last(): string {
    return [...this.#transactions.keys()].at(-1) ?? '';
  }

  cardsOf(customerId: string): number {
    return this.#customer(customerId).cards.length;
  }

  /** The customer enters another card on the page for cards. Answers its ID. */
  addCard(customerId: string): string {
    const id = this.#newId();
    this.#customer(customerId).cards.push({ id, digits: id.slice(-4) });
    return id;
  }

  sells(): [] {
    return [];
  }

  customer(customerId: string): { name: string; email: string } | null {
    const found = this.#customers.get(customerId);
    return found === undefined ? null : { name: found.name, email: found.email };
  }

  takeWebhooks(options: { secret?: string } = {}): Request[] {
    const messages = this.#messages;
    this.#messages = [];
    return messages.map((message) => {
      const body = JSON.stringify(message);
      const mac = createHmac('sha512', options.secret ?? this.#options.signatureKey)
        .update(body)
        .digest('hex')
        .toUpperCase();
      return new Request('https://voice.example.com/hooks/billing/authorizenet', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-ANET-Signature': `sha512=${mac}` },
        body,
      });
    });
  }

  #tell(type: string, id: string): void {
    this.#messages.push({
      notificationId: `note-${this.#newId()}`,
      eventType: `net.authorize.${type}`,
      // Some of theirs name no time zone.
      eventDate: this.#now().toISOString().replace('Z', ''),
      webhookId: 'made-up-webhook',
      payload: { responseCode: 1, entityName: 'transaction', id },
    });
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date();
  }

  #newToken(customerId: string, sale: Json | null): string {
    const token = `token-${this.#newId()}`;
    this.#tokens.set(token, { at: this.#now().getTime(), customerId, sale });
    return token;
  }

  #newId(): string {
    this.#count += 1;
    return String(this.#count);
  }
}

function settingOf(request: Json, name: string): string | undefined {
  return request.transactionSettings?.setting.find((one: Json) => one.settingName === name)?.settingValue;
}

/** A transaction that made no record. */
const refusedWith = (errorCode: string, errorText: string): Json => ({
  transactionResponse: { responseCode: '3', transId: '0', errors: [{ errorCode, errorText }] },
  refused: true,
});

function answer(resultCode: string, code: string, text: string, { refused, ...parts }: Json = {}): Response {
  const failed = refused === true || parts.transactionResponse?.responseCode === '2';
  const messages = failed
    ? { resultCode: 'Error', message: [{ code: 'E00027', text: 'The transaction was unsuccessful.' }] }
    : { resultCode, message: [{ code, text }] };
  return new Response(`\uFEFF${JSON.stringify({ ...parts, messages })}`, {
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
