// An amount of money as an email says it.

import type { Money } from '@devresponse/voice-contracts';

/** Such as `$87.00`; another currency than the Canadian dollar has its code. */
export const moneyText = ({ amountMinor, currency }: Money): string =>
  new Intl.NumberFormat('en-CA', { style: 'currency', currency }).format(amountMinor / 100);
