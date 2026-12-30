// What selling needs beyond the module's own tables, and which provider a piece of work uses: a new
// purchase the active one, everything after it the one that holds it (docs/design/billing-design.md,
// section 6). A provider is only ever asked outside a transaction: the organization's lock is never held
// while somebody else's server answers.

import { ApiProblem, env as apiKitEnv, domain, type Services } from '@devresponse/voice-api-kit';
import {
  type AdapterLookup,
  type BillingProvider,
  type BillingProviderMode,
  DomainError,
  type EventSink,
  isVendorError,
  type OrgTransaction,
  type PeopleDirectory,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { VoiceDatabase } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { limitsOf } from '../context.ts';
import { env, type TaxRates } from '../env.ts';
import type { BillingLimitsService } from '../service.ts';

export interface PaymentDeps {
  db: Kysely<VoiceDatabase>;
  limits: BillingLimitsService;
  adapters: AdapterLookup;
  people: PeopleDirectory;
  events: EventSink<OrgTransaction>;
  now: () => Date;
  logger: Logger;
  /** The sales tax we add where the provider adds none. */
  taxRates: TaxRates;
}

const taxRates = new WeakMap<Services, TaxRates>();

/** Sets the rates for one `Services` (tests). Without it, BILLING_TAX_RATES is read. */
export function useTaxRates(services: Services, rates: TaxRates): void {
  taxRates.set(services, rates);
}

const taxRatesOf = (services: Services): TaxRates => taxRates.get(services) ?? env.read().BILLING_TAX_RATES;

export function paymentDeps(services: Services, logger: Logger = services.logger): PaymentDeps {
  return {
    db: services.db,
    limits: limitsOf(services),
    adapters: services.adapters,
    people: domain(services, 'people'),
    events: domain(services, 'events'),
    now: services.now,
    logger,
    taxRates: taxRatesOf(services),
  };
}

/** A provider whose keys are set. */
export type OpenProvider = BillingProvider & { readonly mode: BillingProviderMode };

export const isOpen = (provider: BillingProvider): provider is OpenProvider => provider.mode !== null;

/** The provider of new purchases, or null while none is set up here. */
function openProvider(adapters: AdapterLookup): OpenProvider | null {
  const provider = adapters.adapterFor('payments');
  return isOpen(provider) ? provider : null;
}

/** Whether a purchase here now needs to know where the customer is: we add its sales tax. */
export function asksRegion(services: Services): boolean {
  const provider = openProvider(services.adapters);
  return provider !== null && !provider.salesTax && taxRatesOf(services).size > 0;
}

/** Whether anything can be bought here now. */
export const paymentsOpen = (adapters: AdapterLookup): boolean => openProvider(adapters) !== null;

export function sellingProvider(adapters: AdapterLookup): OpenProvider {
  const provider = openProvider(adapters);
  if (provider === null) {
    throw new DomainError('unavailable', "Buying isn't open here yet: no payment provider is set up.");
  }
  return provider;
}

/**
 * The provider that holds an order or a subscription; null when this server can't reach it: it isn't
 * coded any more, or its keys are now of the other mode, test or live.
 */
export function holdingProvider(
  adapters: AdapterLookup,
  held: { provider: string; mode: string },
): OpenProvider | null {
  const provider = adapters.adapter('payments', held.provider);
  return provider !== null && isOpen(provider) && provider.mode === held.mode ? provider : null;
}

/** The same for a request of a person, who can only be told to try later. */
export function reachableProvider(adapters: AdapterLookup, held: { provider: string; mode: string }): OpenProvider {
  const provider = holdingProvider(adapters, held);
  if (provider === null)
    throw new DomainError('unavailable', "The payment provider of this plan can't be reached now.");
  return provider;
}

/** Whether the provider answered, and won't do this however often it is asked. */
export const isRefusal = (error: unknown): boolean =>
  isVendorError(error) && (error.kind === 'invalid_request' || error.kind === 'not_found');

/** Runs a request's work at the provider: its failure answers 503, with what went wrong in the log only. */
export async function askProvider<T>(logger: Logger, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!isVendorError(error)) throw error;
    logger.error('the payment provider failed', { provider: error.adapter, kind: error.kind, message: error.message });
    throw new ApiProblem('unavailable', {
      detail:
        error.kind === 'invalid_request'
          ? "The payment provider refused this. Check the card and the address on the provider's page, or ask us."
          : "The payment provider doesn't answer now. Try again in a few minutes.",
    });
  }
}

// Where a person comes back to ------------------------------------------------------------------------

/** The pages a person may be sent back to from the provider's. */
export interface ReturnPages {
  /** VOICE_UI_ORIGIN, such as https://voice.devresponse.com. */
  uiOrigin: string | undefined;
  /** API_BROWSER_ORIGINS: the sites of our other products. */
  origins: readonly string[];
}

const returnPages = new WeakMap<Services, ReturnPages>();

/** Sets the pages for one `Services` (tests). Without it, the API kit's environment is read. */
export function useReturnPages(services: Services, pages: ReturnPages): void {
  returnPages.set(services, pages);
}

export function returnPagesOf(services: Services): ReturnPages {
  const set = returnPages.get(services);
  if (set !== undefined) return set;
  const { VOICE_UI_ORIGIN, API_BROWSER_ORIGINS } = apiKitEnv.read();
  return { uiOrigin: VOICE_UI_ORIGIN, origins: API_BROWSER_ORIGINS };
}

/**
 * The page a person comes back to: the one asked for, when it is on a site of ours, or else the billing
 * screen. An address elsewhere is refused, so nobody can use our checkout to send people to their own site.
 */
export function returnPage(pages: ReturnPages, wanted: string | undefined): string {
  const { uiOrigin, origins } = pages;
  if (wanted === undefined) {
    if (uiOrigin === undefined) {
      throw new DomainError('unavailable', 'VOICE_UI_ORIGIN is not set, so there is no page to come back to.');
    }
    return new URL('/app/voice/billing', uiOrigin).toString();
  }
  const url = new URL(wanted);
  const ours = [...(uiOrigin === undefined ? [] : [new URL(uiOrigin).origin]), ...origins];
  if (!ours.includes(url.origin)) {
    throw new DomainError('invalid_input', "return_url must be on a DevResponse site: its address isn't one of them.");
  }
  return url.toString();
}

/** The page with what it needs to show how the purchase went. */
export function withQuery(page: string, query: Readonly<Record<string, string>>): string {
  const url = new URL(page);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  return url.toString();
}
