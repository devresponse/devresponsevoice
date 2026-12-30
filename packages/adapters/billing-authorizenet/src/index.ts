// Authorize.net, the second payment provider (docs/design/billing-design.md, section 6): a card gateway.
// It charges cards and keeps them, and that is all, so the least a provider can do is what this shows:
// `renewals` is null, because its own recurring billing can't change a period or say what it did in time,
// and `salesTax` is false. Our jobs renew, and our settings hold the tax.
//
// It has no idempotency keys and no record of a payment page. Every sale carries an invoice number made
// from our order, and `charge` and `refund` look for that before they ask for anything. The API also
// refuses the same amount on the same card with the same number for eight hours, which holds when two
// copies ask at the same time.

import {
  type BillingProvider,
  type BillingProviderMode,
  type CardPageRequest,
  type CatalogChange,
  type ChargeRecord,
  type ChargeRequest,
  type CheckoutPage,
  type CheckoutRecord,
  type CheckoutRequest,
  type Money,
  type OrgId,
  type ProviderMessage,
  type ProviderPage,
  type ProviderRecord,
  type ProviderRef,
  type RefundRecord,
  type RefundRequest,
  Secret,
  VendorError,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';
import { AUTHORIZENET_ID, AuthorizeNetClient, AuthorizeNetError, type ClientSettings } from './client.ts';
import { env } from './env.ts';
import {
  type BatchSummary,
  CONFIRM_RESPONSE,
  type CustomerProfile,
  chargeRecord,
  instant,
  REASON,
  refundRecord,
  type TransactionDetails,
  type TransactionResponse,
  type TransactionSummary,
  toDecimal,
  totalOf,
  UNSETTLED,
  unmadeRecord,
  voidRecord,
} from './objects.ts';
import {
  describe,
  invoiceNumber,
  isTransactionId,
  type PageRef,
  pageId,
  pageOf,
  type Sale,
  saleOf,
  unmadeOf,
  voidedOf,
} from './references.ts';
import { readWebhook } from './webhook.ts';

export { AUTHORIZENET_ID, type Fetch } from './client.ts';
export { SIGNATURE_HEADER } from './webhook.ts';
export { env };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** How long a page works after it was asked for ("The token is valid for 15 minutes"). */
const PAGE_WORKS_MS = 15 * MINUTE_MS;
/** The longest time the API compares a sale with the ones before it: eight hours, in seconds. */
const DUPLICATE_WINDOW_S = '28800';
/** A payment is given to the bank once a day; a weekend or a holiday makes it later. */
const SETTLES_WITHIN_MS = 4 * DAY_MS;
/** The most days a list of batches covers, and how long they are kept. */
const BATCHES_MS = 30 * DAY_MS;
const KEPT_MS = 730 * DAY_MS;
const PAGE_SIZE = 1_000;
/** The API's code for a customer who has as many cards as one may have: ten. */
const TOO_MANY_CARDS = 'E00042';
/**
 * How a charge of a stored card is marked for the card networks ("Card on File" of the API's reference). A
 * renewal is marked by the setting `recurringBilling` alone. The network's ID of the first payment, which
 * the later ones refer to, is kept and sent with the customer's profile.
 */
const STARTED_BY: Readonly<Record<ChargeRequest['startedBy'], { processingOptions?: Record<string, true> }>> = {
  customer: { processingOptions: { isStoredCredentials: true } },
  agreement: { processingOptions: { isSubsequentAuth: true } },
  renewal: {},
};
const AT_ONCE = 5;

const PAGES = { test: 'https://test.authorize.net', live: 'https://accept.authorize.net' } as const;

export interface AuthorizeNetSettings extends ClientSettings {
  signatureKey?: Secret | undefined;
  /** The one currency the merchant account takes. */
  currency: string;
  now?: (() => Date) | undefined;
}

export function authorizeNetSettingsFromEnv(
  source?: Readonly<Record<string, string | undefined>>,
): AuthorizeNetSettings {
  const vars = env.read(source);
  const secret = (value: string | undefined) => (value === undefined ? undefined : new Secret(value));
  return {
    loginId: vars.AUTHORIZENET_API_LOGIN_ID,
    transactionKey: secret(vars.AUTHORIZENET_TRANSACTION_KEY),
    signatureKey: secret(vars.AUTHORIZENET_SIGNATURE_KEY),
    mode: vars.AUTHORIZENET_MODE,
    currency: vars.AUTHORIZENET_CURRENCY,
  };
}

type Setting = { settingName: string; settingValue: string };
const setting = (settingName: string, value: unknown): Setting => ({
  settingName,
  settingValue: typeof value === 'string' ? value : JSON.stringify(value),
});

export class AuthorizeNetBilling implements BillingProvider {
  readonly id = AUTHORIZENET_ID;
  readonly mode: BillingProviderMode | null;
  readonly salesTax = false;
  readonly renewals = null;
  readonly #settings: AuthorizeNetSettings;
  readonly #api: AuthorizeNetClient;
  readonly #now: () => Date;

  constructor(settings: AuthorizeNetSettings) {
    this.#settings = settings;
    this.#api = new AuthorizeNetClient(settings);
    this.#now = settings.now ?? (() => new Date());
    this.mode = settings.loginId === undefined || settings.transactionKey === undefined ? null : settings.mode;
  }

  /** It has no catalog: each sale says what it costs. */
  async syncCatalog(): Promise<CatalogChange[]> {
    return [];
  }

  // Customers ---------------------------------------------------------------------------------------------

  async saveCustomer(customer: {
    customerId: string | null;
    orgId: OrgId;
    name: string;
    email: string;
  }): Promise<string> {
    const { customerId, orgId, name, email } = customer;
    const profile = { merchantCustomerId: invoiceNumber(orgId), description: name.slice(0, 255), email };
    if (customerId !== null) {
      await this.#api.send('updateCustomerProfileRequest', { profile: { ...profile, customerProfileId: customerId } });
      return customerId;
    }
    try {
      const made = await this.#api.send<{ customerProfileId: string }>('createCustomerProfileRequest', { profile });
      return made.customerProfileId;
    } catch (error) {
      // The answer to an earlier request was lost: it names the customer that one made.
      if (error instanceof AuthorizeNetError && error.code === 'E00039' && error.names !== null) return error.names;
      throw error;
    }
  }

  /** The customer's cards in the order they were entered: their IDs count up. */
  async #cards(customerId: string): Promise<string[]> {
    const { profile } = await this.#api.send<{ profile: CustomerProfile }>('getCustomerProfileRequest', {
      customerProfileId: customerId,
    });
    const ids = (profile.paymentProfiles ?? []).map((card) => card.customerPaymentProfileId);
    return ids.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  }

  /** The card that was entered last: the one the customer means. Null without one. */
  async #newestCard(customerId: string): Promise<string | null> {
    return (await this.#cards(customerId)).at(-1) ?? null;
  }

  async customerPage(input: { customerId: string; returnUrl: string }): Promise<ProviderPage> {
    return this.#cardPage('manage', input.customerId, input.returnUrl);
  }

  /** A page for cards only: `manage` shows the ones on file, `addPayment` takes a new one. */
  async #cardPage(page: 'manage' | 'addPayment', customerId: string, returnUrl: string): Promise<ProviderPage> {
    const { token } = await this.#api.send<{ token: string }>('getHostedProfilePageRequest', {
      customerProfileId: customerId,
      hostedProfileSettings: {
        setting: [
          setting('hostedProfileReturnUrl', returnUrl),
          setting('hostedProfileReturnUrlText', 'Back'),
          setting('hostedProfilePageBorderVisible', true),
          // Asks the bank about the card with an amount it gives back at once, which needs the address.
          setting('hostedProfileValidationMode', 'liveMode'),
          setting('hostedProfileBillingAddressRequired', true),
          setting('hostedProfileCardCodeRequired', true),
          setting('hostedProfileManageOptions', 'showPayment'),
          setting('hostedProfilePaymentOptions', 'showCreditCard'),
        ],
      },
    });
    return { url: `${this.#pages()}/customer/${page}`, fields: { token } };
  }

  #pages(): string {
    return PAGES[this.#settings.mode];
  }

  // The payment page --------------------------------------------------------------------------------------

  /**
   * A page works for 15 minutes, so the same order gets a new one each time, under the same ID. Until
   * `expiresAt` a caller may ask for it again.
   */
  async checkout(request: CheckoutRequest): Promise<CheckoutPage> {
    const { orderId, orgId, customerId, lines, expiresAt } = request;
    const first = lines[0];
    if (first === undefined) throw this.#error('invalid_request', 'nothing to sell');
    if (expiresAt <= this.#now()) throw this.#error('invalid_request', "the order's time is over");
    const amount = priceOf(request);
    const tax = this.#given(amount, request.tax);
    const page: PageRef = { orderId, orgId, customerId, expiresAt, cardBefore: null };
    const total = { ...amount, amountMinor: amount.amountMinor + tax.amountMinor };
    const recurring = lines.some(({ item }) => item.interval !== null);
    if (total.amountMinor === 0) {
      // Nothing is due, and a payment of nothing can't be made: the page takes the card for later ones.
      return this.cardPage(request);
    }
    const what = lines.map(({ item, quantity }) => (quantity === 1 ? item.name : `${quantity} x ${item.name}`));
    const { token } = await this.#api.send<{ token: string }>('getHostedPaymentPageRequest', {
      transactionRequest: {
        transactionType: 'authCaptureTransaction',
        amount: toDecimal(total),
        currencyCode: total.currency,
        profile: { customerProfileId: customerId },
        ...this.#named(what.join(', '), { id: orderId, orgId, keepsCard: recurring || request.keepCard }, tax),
      },
      hostedPaymentSettings: {
        setting: [
          setting('hostedPaymentReturnOptions', {
            showReceipt: true,
            url: request.returnUrl,
            urlText: 'Back to DevResponse',
            cancelUrl: request.cancelUrl,
            cancelUrlText: 'Cancel',
          }),
          setting('hostedPaymentButtonOptions', { text: 'Pay' }),
          setting('hostedPaymentPaymentOptions', {
            cardCodeRequired: true,
            showCreditCard: true,
            showBankAccount: false,
          }),
          setting('hostedPaymentBillingAddressOptions', { show: true, required: true }),
          setting('hostedPaymentCustomerOptions', {
            showEmail: false,
            requiredEmail: false,
            addPaymentProfile: true,
          }),
          setting('hostedPaymentOrderOptions', { show: true }),
        ],
      },
    });
    return { checkoutId: pageId(page), url: `${this.#pages()}/payment/payment`, fields: { token } };
  }

  async cardPage(request: CardPageRequest): Promise<CheckoutPage> {
    const { orderId, orgId, customerId, returnUrl, expiresAt } = request;
    if (expiresAt <= this.#now()) throw this.#error('invalid_request', "the order's time is over");
    const cardBefore = (await this.#newestCard(customerId)) ?? '';
    return {
      checkoutId: pageId({ orderId, orgId, customerId, expiresAt, cardBefore }),
      ...(await this.#cardPage('addPayment', customerId, returnUrl)),
    };
  }

  /** What names a sale of ours, in the order the API's schema has it. */
  #named(what: string, sale: Sale, tax: Money | null) {
    return {
      order: { invoiceNumber: invoiceNumber(sale.id), description: describe(what, sale) },
      ...(tax === null || tax.amountMinor === 0 ? {} : { tax: { amount: toDecimal(tax), name: 'Sales tax' } }),
    };
  }

  /** The tax the caller gave, once it and the amount are ones this account can take. */
  #given(amount: Money, tax: Money | null): Money {
    if (tax === null) throw this.#error('invalid_request', 'the caller works out the sales tax');
    const { currency } = this.#settings;
    if (amount.currency !== currency || tax.currency !== currency) {
      throw this.#error('invalid_request', `the account takes ${currency} only`);
    }
    return tax;
  }

  /** It can't be closed: it stops by itself, 15 minutes after it was opened. */
  async closeCheckout(): Promise<void> {}

  async #readPage(id: string): Promise<CheckoutRecord | null> {
    const page = pageOf(id);
    if (page === null) return null;
    const { orderId, orgId, customerId, cardBefore } = page;
    const record: CheckoutRecord = {
      kind: 'checkout',
      id,
      orderId,
      orgId,
      status: 'open',
      customerId,
      chargeId: null,
      subscriptionId: null,
    };
    // One that was asked for in its last minute works for 15 more.
    const over = this.#now().getTime() >= page.expiresAt.getTime() + PAGE_WORKS_MS;
    if (cardBefore !== null) {
      const card = await this.#newestCard(customerId);
      if (card !== null && (cardBefore === '' || BigInt(card) > BigInt(cardBefore)))
        return { ...record, status: 'paid' };
      return over ? { ...record, status: 'expired' } : record;
    }
    // Before it counts as expired, the batches of its time say so too: the shorter lists may leave out a
    // payment without a saved card once it has settled.
    const since = over ? new Date(page.expiresAt.getTime() - 2 * DAY_MS) : null;
    const charge = best(await this.#sales(orderId, customerId, since));
    if (charge?.status === 'paid') return { ...record, status: 'paid', chargeId: charge.id };
    return over && charge?.status !== 'waiting' ? { ...record, status: 'expired' } : record;
  }

  // Charges -----------------------------------------------------------------------------------------------

  async charge(request: ChargeRequest): Promise<ChargeRecord> {
    const { orderId, orgId, customerId, amount } = request;
    const tax = this.#given(amount, request.tax);
    const earlier = best(await this.#sales(orderId, customerId, null));
    if (earlier !== null) return earlier;
    const unmade = () => unmadeRecord({ orderId, orgId, customerId, amount, tax, at: this.#now() });
    const card = await this.#newestCard(customerId);
    if (card === null) return unmade();
    const answer = await this.#transact({
      transactionType: 'authCaptureTransaction',
      amount: toDecimal({ ...amount, amountMinor: amount.amountMinor + tax.amountMinor }),
      currencyCode: amount.currency,
      profile: { customerProfileId: customerId, paymentProfile: { paymentProfileId: card } },
      ...this.#named(request.description, { id: orderId, orgId, keepsCard: false }, tax),
      transactionSettings: {
        setting: [
          setting('duplicateWindow', DUPLICATE_WINDOW_S),
          // The receipt: we send none of our own.
          setting('emailCustomer', true),
          setting('recurringBilling', request.startedBy === 'renewal'),
        ],
      },
      ...STARTED_BY[request.startedBy],
    });
    const { transId } = answer;
    if (isTransactionId(transId)) {
      const made = await this.#chargeAt(transId);
      if (made === null) throw this.#error('unavailable', `the charge ${transId} can't be read yet`);
      return made.status === 'failed' && answer.rawResponseCode === CONFIRM_RESPONSE
        ? { ...made, failure: 'confirm' }
        : made;
    }
    const reason = answer.errors?.[0]?.errorCode ?? 'none';
    if (reason === REASON.DUPLICATE) {
      const other = best(await this.#sales(orderId, customerId, null));
      if (other !== null) return other;
      throw this.#error('unavailable', 'the same charge was made a moment ago, and its record is not there yet');
    }
    if (REASON.CARD.has(reason)) return unmade();
    throw this.#refused(reason, 'a charge');
  }

  /** Runs one transaction. One that is refused isn't an error: its answer says why. */
  async #transact(transactionRequest: Record<string, unknown>): Promise<TransactionResponse> {
    const { transactionResponse } = await this.#api.send<{ transactionResponse?: TransactionResponse }>(
      'createTransactionRequest',
      { transactionRequest },
      'transactionResponse',
    );
    return transactionResponse ?? {};
  }

  #refused(reason: string, what: string): VendorError {
    const kind = REASON.TRY_AGAIN.has(reason) ? 'unavailable' : reason === '13' ? 'auth' : 'invalid_request';
    return this.#error(kind, `${what} was refused with the reason ${/^\w{1,8}$/.test(reason) ? reason : 'unknown'}`);
  }

  async giveUp(chargeId: string): Promise<ChargeRecord> {
    const unmade = unmadeOf(chargeId);
    if (unmade !== null) return unmadeRecord(unmade, 'void');
    const charge = isTransactionId(chargeId) ? await this.#chargeAt(chargeId) : null;
    if (charge === null) throw this.#error('not_found', 'no such charge');
    if (charge.status === 'waiting') {
      // Held for a person to look at: taken back, so nobody approves it later.
      await this.#transact({ transactionType: 'voidTransaction', refTransId: chargeId });
      return (await this.#chargeAt(chargeId)) ?? charge;
    }
    // A refused one is over: nothing here tries it again, and nobody can pay it.
    return charge.status === 'failed' ? { ...charge, status: 'void', failure: null } : charge;
  }

  // Refunds -------------------------------------------------------------------------------------------------

  /**
   * Only money that the bank has can go back in part. Before the day's payments have settled, a whole
   * payment is taken back instead, and part of one has to wait: null.
   */
  async refund(request: RefundRequest): Promise<RefundRecord | null> {
    const { refundId, chargeId, amount } = request;
    const tax = this.#given(amount, request.tax);
    const total = amount.amountMinor + tax.amountMinor;
    const payment = isTransactionId(chargeId) ? await this.#details(chargeId) : null;
    const charge = payment === null ? null : chargeRecord(payment, this.#settings.currency);
    if (payment === null || charge?.status !== 'paid') {
      throw this.#error('invalid_request', 'the charge took no money');
    }
    if (total > totalOf(payment)) throw this.#error('invalid_request', 'more than the charge has left');
    const ours = (record: RefundRecord | null) => (record === null ? null : { ...record, refundId });
    if (payment.transactionStatus === 'voided') {
      if (total === totalOf(payment)) return ours(voidRecord(payment, this.#settings.currency));
      throw this.#error('invalid_request', 'all of the charge went back already');
    }
    const wholeUnsettled = total === totalOf(payment) && UNSETTLED.has(payment.transactionStatus);
    if (wholeUnsettled) {
      const answer = await this.#transact({ transactionType: 'voidTransaction', refTransId: chargeId });
      const after = voidRecord((await this.#details(chargeId)) ?? payment, this.#settings.currency);
      if (after !== null) return ours(after);
      // It has just settled: the next look pays it back as a refund.
      if (answer.responseCode !== '1') return null;
      throw this.#error('unavailable', "the refund can't be read yet");
    }
    if (UNSETTLED.has(payment.transactionStatus)) return null;

    const earlier = await this.#refundOf(refundId, charge);
    if (earlier !== null) return earlier;
    const answer = await this.#transact({
      transactionType: 'refundTransaction',
      amount: toDecimal({ ...amount, amountMinor: total }),
      currencyCode: amount.currency,
      payment: {
        creditCard: {
          cardNumber: (payment.payment?.creditCard?.cardNumber ?? '').slice(-4),
          expirationDate: 'XXXX',
        },
      },
      refTransId: chargeId,
      ...this.#named(
        `Refund: ${request.reason}`,
        { id: refundId, orgId: charge.orgId ?? 'unknown', keepsCard: false },
        null,
      ),
      transactionSettings: { setting: [setting('duplicateWindow', DUPLICATE_WINDOW_S)] },
    });
    if (isTransactionId(answer.transId)) {
      const made = await this.#details(answer.transId);
      const record = made === null ? null : refundRecord(made, this.#settings.currency);
      if (record === null) throw this.#error('unavailable', "the refund can't be read yet");
      return record;
    }
    const reason = answer.errors?.[0]?.errorCode ?? 'none';
    if (reason === REASON.DUPLICATE) {
      const other = await this.#refundOf(refundId, charge);
      if (other !== null) return other;
      throw this.#error('unavailable', 'the same refund was made a moment ago, and its record is not there yet');
    }
    throw this.#refused(reason, 'a refund');
  }

  async #refundOf(refundId: string, charge: ChargeRecord): Promise<RefundRecord | null> {
    // Its answer can only have been lost since the caller first asked, which is days ago at most.
    const since = new Date(Math.max(charge.createdAt.getTime(), this.#now().getTime() - SETTLES_WITHIN_MS));
    for (const details of await this.#carrying(refundId, charge.customerId, since)) {
      const record = refundRecord(details, this.#settings.currency);
      if (record !== null && record.status !== 'failed') return record;
    }
    return null;
  }

  // Reading -------------------------------------------------------------------------------------------------

  async read(ref: ProviderRef): Promise<ProviderRecord | null> {
    const { currency } = this.#settings;
    switch (ref.kind) {
      case 'checkout':
        return this.#readPage(ref.id);
      case 'charge': {
        const unmade = unmadeOf(ref.id);
        if (unmade !== null) return unmadeRecord(unmade);
        const details = isTransactionId(ref.id) ? await this.#details(ref.id) : null;
        if (details === null) return null;
        const charge = chargeRecord(details, currency);
        if (charge?.status === 'paid') await this.#keepCard(details);
        return charge;
      }
      case 'refund': {
        const voided = voidedOf(ref.id);
        if (voided !== null) {
          const details = await this.#details(voided);
          return details === null ? null : voidRecord(details, currency);
        }
        const details = isTransactionId(ref.id) ? await this.#details(ref.id) : null;
        return details === null ? null : refundRecord(details, currency);
      }
      // It renews nothing, and the bank tells us of a dispute by letter (runbook.md).
      case 'subscription':
      case 'dispute':
        return null;
    }
  }

  /** The page lets the customer leave "save this card" unticked, which a plan needs: then it is saved here. */
  async #keepCard(details: TransactionDetails): Promise<void> {
    const sale = saleOf(details.order?.description);
    const { customerProfileId, customerPaymentProfileId } = details.profile ?? {};
    const isNew = this.#now().getTime() - instant(details.submitTimeUTC).getTime() < DAY_MS;
    if (sale?.keepsCard !== true || customerPaymentProfileId !== undefined || !isNew) return;
    if (customerProfileId === undefined) return;
    const save = () =>
      this.#api.send('createCustomerProfileFromTransactionRequest', { transId: details.transId, customerProfileId });
    try {
      await save().catch(async (error: unknown) => {
        if (!(error instanceof AuthorizeNetError) || error.code !== TOO_MANY_CARDS) throw error;
        // Only the newest card is ever charged, so the oldest makes room for it.
        const [oldest] = await this.#cards(customerProfileId);
        if (oldest === undefined) throw error;
        await this.#api.send('deleteCustomerPaymentProfileRequest', {
          customerProfileId,
          customerPaymentProfileId: oldest,
        });
        await save();
      });
    } catch (error) {
      // It is on file already. Any other refusal of it leaves a renewal without a card, which tells the
      // owner; the payment stands all the same.
      if (!(error instanceof AuthorizeNetError) || error.kind !== 'invalid_request') throw error;
    }
  }

  async #details(transId: string): Promise<TransactionDetails | null> {
    try {
      const { transaction } = await this.#api.send<{ transaction: TransactionDetails }>(
        'getTransactionDetailsRequest',
        { transId },
      );
      return transaction;
    } catch (error) {
      if (error instanceof AuthorizeNetError && error.kind === 'not_found') return null;
      throw error;
    }
  }

  async #chargeAt(transId: string): Promise<ChargeRecord | null> {
    const details = await this.#details(transId);
    return details === null ? null : chargeRecord(details, this.#settings.currency);
  }

  /** The charges of an order. */
  async #sales(orderId: string, customerId: string, since: Date | null): Promise<ChargeRecord[]> {
    const found = await this.#carrying(orderId, customerId, since);
    return found.flatMap((details) => chargeRecord(details, this.#settings.currency) ?? []);
  }

  /**
   * The transactions that carry the name of this order or refund: among the customer's, among all that
   * haven't settled, and with `since` in the batches settled from then on.
   */
  async #carrying(id: string, customerId: string | null, since: Date | null): Promise<TransactionDetails[]> {
    const number = invoiceNumber(id);
    const lists = await Promise.all([
      customerId === null
        ? []
        : this.#list('getTransactionListForCustomerRequest', { customerProfileId: customerId }, 1),
      this.#list('getUnsettledTransactionListRequest'),
      since === null ? [] : this.#settled(since, this.#now()),
    ]);
    const ids = new Set(lists.flat().flatMap((one) => (one.invoiceNumber === number ? [one.transId] : [])));
    const details = await Promise.all([...ids].map((transId) => this.#details(transId)));
    return details.filter((one) => one !== null && saleOf(one.order?.description)?.id === id) as TransactionDetails[];
  }

  /** A list of transactions, newest first; the customer's own only as far as its first page. */
  async #list(name: string, about: Record<string, unknown> = {}, pages = Number.POSITIVE_INFINITY) {
    const found: TransactionSummary[] = [];
    for (let offset = 1; offset <= pages; offset += 1) {
      const { transactions } = await this.#api.send<{ transactions?: TransactionSummary[] }>(name, {
        ...about,
        sorting: { orderBy: 'submitTimeUTC', orderDescending: true },
        paging: { limit: PAGE_SIZE, offset },
      });
      found.push(...(transactions ?? []));
      if ((transactions?.length ?? 0) < PAGE_SIZE) break;
    }
    return found;
  }

  /** Every transaction of the batches settled in this time. */
  async #settled(from: Date, to: Date): Promise<TransactionSummary[]> {
    const batches: BatchSummary[] = [];
    for (let start = from.getTime(); start < to.getTime(); start += BATCHES_MS) {
      const { batchList } = await this.#api.send<{ batchList?: BatchSummary[] }>('getSettledBatchListRequest', {
        includeStatistics: false,
        firstSettlementDate: new Date(start).toISOString(),
        lastSettlementDate: new Date(Math.min(start + BATCHES_MS, to.getTime())).toISOString(),
      });
      batches.push(...(batchList ?? []));
    }
    const ids = [...new Set(batches.map((batch) => batch.batchId))];
    return (await inTurn(ids, (batchId) => this.#list('getTransactionListRequest', { batchId }))).flat();
  }

  async charges(from: Date, to: Date): Promise<ChargeRecord[]> {
    const now = this.#now().getTime();
    const first = new Date(Math.max(from.getTime(), now - KEPT_MS));
    const last = new Date(Math.min(to.getTime() + SETTLES_WITHIN_MS, now));
    const lists = await Promise.all([this.#list('getUnsettledTransactionListRequest'), this.#settled(first, last)]);
    const ids = new Set(
      lists.flat().flatMap((one) => {
        const at = instant(one.submitTimeUTC);
        return at >= from && at < to && !one.transactionStatus.startsWith('refund') ? [one.transId] : [];
      }),
    );
    const found = await inTurn([...ids], (id) => this.#chargeAt(id));
    return found.filter((charge) => charge !== null);
  }

  // Messages, and whether it answers ------------------------------------------------------------------------

  webhook(request: Request): Promise<ProviderMessage[]> {
    return readWebhook(request, this.#settings.signatureKey);
  }

  /** Also that the account takes our currency, which no other answer says before a sale fails. */
  async check(): Promise<void> {
    const { currencies } = await this.#api.send<{ currencies?: string[] }>('getMerchantDetailsRequest');
    const { currency } = this.#settings;
    if (currencies !== undefined && !currencies.includes(currency)) {
      throw this.#error('invalid_request', `the account doesn't take ${currency} (AUTHORIZENET_CURRENCY)`);
    }
  }

  #error(kind: VendorFailureKind, message: string): VendorError {
    return new VendorError({ kind, adapter: AUTHORIZENET_ID, message: `${AUTHORIZENET_ID}: ${message}` });
  }
}

export function createAuthorizeNetBilling(
  settings: AuthorizeNetSettings = authorizeNetSettingsFromEnv(),
): AuthorizeNetBilling {
  return new AuthorizeNetBilling(settings);
}

/** What the lines cost, less the discount. */
function priceOf({ lines, discount }: Pick<CheckoutRequest, 'lines' | 'discount'>): Money {
  const currency = lines[0]?.item.amount.currency ?? '';
  const sum = lines.reduce((total, { item, quantity }) => total + item.amount.amountMinor * quantity, 0);
  if (discount === null) return { amountMinor: sum, currency };
  const { off } = discount;
  const minor = 'percent' in off ? Math.round((sum * off.percent) / 100) : off.amount.amountMinor;
  return { amountMinor: Math.max(0, sum - minor), currency };
}

/** The charge that says how the order went: the paid one, or one that may still be, or the last refused. */
function best(charges: readonly ChargeRecord[]): ChargeRecord | null {
  const of = (status: ChargeRecord['status']) => charges.find((charge) => charge.status === status);
  return of('paid') ?? of('waiting') ?? charges[0] ?? null;
}

/** Does the work on each item, a few at a time. */
async function inTurn<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const done: R[] = [];
  for (let start = 0; start < items.length; start += AT_ONCE) {
    done.push(...(await Promise.all(items.slice(start, start + AT_ONCE).map(work))));
  }
  return done;
}
