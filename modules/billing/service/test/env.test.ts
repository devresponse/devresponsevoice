// The sales tax rates an accountant gives (BILLING_TAX_RATES): all of Canada or none, so no province is
// sold to without the federal tax by mistake. What a unit costs us (BILLING_UNIT_COSTS): all or none too.

import { describe, expect, it } from '@devresponse/voice-testing';
import { CANADA, env, UNIT_COST_NAMES } from '../src/env.ts';

const parse = (text?: string) => env.vars.BILLING_TAX_RATES.safeParse(text);
const all = CANADA.map((region) => `${region}=5`).join(',');
const problem = (text: string) => parse(text).error?.issues[0]?.message;

describe('BILLING_TAX_RATES', () => {
  it('is no tax at all while it is unset or empty', () => {
    expect([parse().data?.size, parse('').data?.size, parse(' , ').data?.size]).toEqual([0, 0, 0]);
  });

  it('has a rate for each province and territory, and any region beside them', () => {
    const rates = parse(`${all.replace('CA-QC=5', 'CA-QC=14.975').replace('CA-ON=5', ' CA-ON=13 ')}, US-NY=0`).data;
    expect([rates?.get('CA-QC'), rates?.get('CA-ON'), rates?.get('CA-YT'), rates?.get('US-NY')]).toEqual([
      14.975, 13, 5, 0,
    ]);
    expect(rates?.size).toBe(14);
  });

  it('refuses a province that was forgotten or is there twice, and what is no rate', () => {
    expect(problem(all.replace('CA-YT=5', ''))).toBe('the rates of CA-YT are missing (0 for none)');
    expect(problem(`${all},CA-ON=13`)).toBe('CA-ON is there twice');
    for (const text of ['CA-ON', 'Ontario=13', 'CA-ON=13%', 'CA-ON=-1', 'CA-ON=130']) {
      expect(problem(text)).toBe('a list such as CA-ON=13,CA-QC=14.975');
    }
  });
});

describe('BILLING_UNIT_COSTS', () => {
  const costs = (text?: string) => env.vars.BILLING_UNIT_COSTS.safeParse(text);
  const every = UNIT_COST_NAMES.map((name) => `${name}=1`).join(',');
  const refusal = (text: string) => costs(text).error?.issues[0]?.message;

  it('is not known while it is unset or empty', () => {
    expect([costs().data, costs('').data]).toEqual([null, null]);
  });

  it('has a number for everything we pay for', () => {
    expect(costs(every.replace('text_sent=1', 'text_sent=2.25')).data).toMatchObject({ text_sent: 2.25, email: 1 });
  });

  it('refuses a cost that was forgotten, one it does not know, and what is no number', () => {
    expect(refusal(every.replace('email=1,', ''))).toBe('email missing (0 for none)');
    expect(refusal(`${every},server=1`)).toContain('server: not a cost, which are voice_in_minute,');
    expect(refusal(`${every},email=1`)).toBe('email is there twice');
    expect(refusal('email=-1')).toBe('a list such as voice_in_minute=4.5,text_sent=2');
  });
});
