// twilio-setup and twilio-teardown: no row of design section 19. They create and remove the test
// trunk the other checks use: a secure trunk named "phase0-test", a credential list of the same name
// for termination, and (only when asked) the Twilio number attached to the trunk. Both find things by
// that name, so running either twice does no harm. Neither places a call.

import { randomBytes } from 'node:crypto';
import type { Check, CheckContext } from '../context.ts';
import { flag } from '../context.ts';
import { str } from '../http.ts';
import { TWILIO_TRUNKING } from '../twilio.ts';
import { expectOk, type Json, listOf, problem, reporting, TEST_NAME, trunkUrl } from './twilio-common.ts';

function named(items: readonly Json[]): Json | undefined {
  return items.find((item) => str(item, 'friendly_name') === TEST_NAME);
}

async function findTrunk(ctx: CheckContext): Promise<Json | undefined> {
  const res = expectOk(ctx, 'Listing the trunks', await ctx.twilio.get(`${TWILIO_TRUNKING}/Trunks`, { PageSize: 100 }));
  return named(listOf(res.json, 'trunks'));
}

function credentialListsUrl(ctx: CheckContext): string {
  return `${ctx.twilio.account}/SIP/CredentialLists`;
}

async function findCredentialList(ctx: CheckContext): Promise<Json | undefined> {
  const res = expectOk(
    ctx,
    'Listing the credential lists',
    await ctx.twilio.get(`${credentialListsUrl(ctx)}.json`, { PageSize: 100 }),
  );
  return named(listOf(res.json, 'credential_lists'));
}

function sidOf(what: string, json: unknown): string {
  const sid = str(json, 'sid');
  if (sid === undefined) throw new Error(`${what}: the answer has no "sid"`);
  return sid;
}

async function setup(ctx: CheckContext): Promise<void> {
  const { report, twilio, env } = ctx;

  let trunk = await findTrunk(ctx);
  if (trunk === undefined) {
    const res = await twilio.post(`${TWILIO_TRUNKING}/Trunks`, {
      FriendlyName: TEST_NAME,
      DomainName: `phase0-${randomBytes(4).toString('hex')}.pstn.twilio.com`,
      Secure: true,
    });
    if (!res.ok) {
      report.fail('Test trunk', `could not be created: ${problem(ctx, res)}`);
      return;
    }
    trunk = (res.json ?? {}) as Json;
    report.pass('Test trunk', `created "${TEST_NAME}", secure (SRTP and TLS)`);
  } else {
    report.pass('Test trunk', `"${TEST_NAME}" exists already; reused`);
  }
  const trunkSid = sidOf('The trunk', trunk);
  const domain = str(trunk, 'domain_name');
  if (trunk.secure !== true)
    report.fail('Test trunk is secure', 'the trunk does not say secure: true; set it in the Console');

  let list = await findCredentialList(ctx);
  if (list === undefined) {
    const created = await twilio.post(`${credentialListsUrl(ctx)}.json`, { FriendlyName: TEST_NAME });
    if (!created.ok) {
      report.fail('Credential list', `could not be created: ${problem(ctx, created)}`);
      return;
    }
    list = (created.json ?? {}) as Json;
    const credential = await twilio.post(
      `${credentialListsUrl(ctx)}/${sidOf('The credential list', list)}/Credentials.json`,
      {
        Username: env.P0_TRUNK_USERNAME,
        Password: env.P0_TRUNK_PASSWORD,
      },
    );
    if (credential.ok) report.pass('Credential list', `created "${TEST_NAME}" with the credential P0_TRUNK_USERNAME`);
    else report.fail('Credential list', `created, but the credential was refused: ${problem(ctx, credential)}`);
  } else {
    // An earlier run may have made the list and then had its credential refused. The list alone
    // lets no call through, so its credentials are read before it is reused.
    const held = await twilio.get(`${credentialListsUrl(ctx)}/${sidOf('The credential list', list)}/Credentials.json`);
    const usernames = listOf(held.json, 'credentials').map((item) => str(item, 'username'));
    if (!held.ok)
      report.note(
        'Credential list',
        `"${TEST_NAME}" exists already, but its credentials could not be read (${problem(ctx, held)}); check in the Console that it holds P0_TRUNK_USERNAME`,
      );
    else if (!usernames.includes(env.P0_TRUNK_USERNAME))
      report.fail(
        'Credential list',
        `"${TEST_NAME}" exists already but holds no credential for P0_TRUNK_USERNAME (${usernames.length} other credential(s)), so calls through the trunk would fail authentication. Run twilio-teardown and then twilio-setup`,
      );
    else
      report.note(
        'Credential list',
        `"${TEST_NAME}" exists already and holds P0_TRUNK_USERNAME; its password was left alone. If P0_TRUNK_PASSWORD changed, run twilio-teardown and then twilio-setup`,
      );
  }
  const listSid = sidOf('The credential list', list);

  const onTrunk = expectOk(
    ctx,
    "Reading the trunk's credential lists",
    await twilio.get(`${trunkUrl(trunkSid)}/CredentialLists`),
  );
  if (listOf(onTrunk.json, 'credential_lists').some((item) => str(item, 'sid') === listSid)) {
    report.pass('Credential list on the trunk', 'associated already');
  } else {
    const res = await twilio.post(`${trunkUrl(trunkSid)}/CredentialLists`, { CredentialListSid: listSid });
    if (res.ok) report.pass('Credential list on the trunk', 'associated');
    else report.fail('Credential list on the trunk', problem(ctx, res));
  }

  if (flag(ctx.args, 'attach-number') === undefined) {
    report.note(
      'Twilio number on the trunk',
      "not attached. Attaching changes where incoming calls to P0_TWILIO_NUMBER go: to the trunk, instead of the number's own voice URL. The disaster-recovery and failover-codes checks need it; run `twilio-setup --attach-number` when ready",
    );
  } else {
    ctx.say('  Attaching P0_TWILIO_NUMBER to the trunk: from now on, incoming calls to it go to the trunk.');
    const numbers = expectOk(ctx, 'Looking up P0_TWILIO_NUMBER', await twilio.incomingNumber(env.P0_TWILIO_NUMBER));
    const number = listOf(numbers.json, 'incoming_phone_numbers')[0];
    const attached = expectOk(
      ctx,
      "Reading the trunk's phone numbers",
      await twilio.get(`${trunkUrl(trunkSid)}/PhoneNumbers`),
    );
    if (number === undefined) {
      report.fail('Twilio number on the trunk', 'the account holds no number equal to P0_TWILIO_NUMBER');
    } else if (listOf(attached.json, 'phone_numbers').some((item) => str(item, 'sid') === str(number, 'sid'))) {
      report.pass('Twilio number on the trunk', 'attached already');
    } else {
      const res = await twilio.post(`${trunkUrl(trunkSid)}/PhoneNumbers`, {
        PhoneNumberSid: sidOf('The number', number),
      });
      if (res.ok)
        report.pass(
          'Twilio number on the trunk',
          'attached: incoming calls to it now go to the trunk (twilio-teardown detaches it)',
        );
      else report.fail('Twilio number on the trunk', problem(ctx, res));
    }
  }

  if (domain === undefined) {
    report.fail('Lines for .env.local', 'the trunk has no "domain_name"; read it in the Console');
    return;
  }
  // The trunk's SID and domain are not secrets, and the operator must copy them exactly.
  ctx.say('');
  ctx.say('Put these two lines in phase0/.env.local:');
  ctx.say(`P0_TRUNK_SID=${trunkSid}`);
  ctx.say(`P0_TRUNK_DOMAIN=${domain}`);
  report.note(
    'Lines for .env.local',
    'P0_TRUNK_SID and P0_TRUNK_DOMAIN were printed above; copy them into phase0/.env.local',
  );
}

/** Deletes each item of a list under the trunk and reports how many went. */
async function removeEach(ctx: CheckContext, item: string, url: string, key: string): Promise<void> {
  const res = await ctx.twilio.get(url);
  if (!res.ok) {
    ctx.report.fail(item, `could not be listed: ${problem(ctx, res)}`);
    return;
  }
  let removed = 0;
  const refused: string[] = [];
  for (const entry of listOf(res.json, key)) {
    const sid = str(entry, 'sid');
    if (sid === undefined) continue;
    const gone = await ctx.twilio.delete(`${url}/${sid}`);
    if (gone.ok || gone.status === 404) removed += 1;
    else refused.push(problem(ctx, gone));
  }
  if (refused.length > 0) ctx.report.fail(item, `${removed} removed, ${refused.length} refused: ${refused.join('; ')}`);
  else ctx.report.pass(item, removed === 0 ? 'none to remove' : `${removed} removed`);
}

async function teardown(ctx: CheckContext): Promise<void> {
  const { report, twilio } = ctx;
  const trunk = await findTrunk(ctx);
  if (trunk === undefined) {
    report.pass('Test trunk', `no trunk named "${TEST_NAME}"; nothing to remove`);
  } else {
    const base = trunkUrl(sidOf('The trunk', trunk));
    await removeEach(ctx, 'Origination URLs', `${base}/OriginationUrls`, 'origination_urls');
    await removeEach(ctx, 'Credential list on the trunk', `${base}/CredentialLists`, 'credential_lists');
    await removeEach(ctx, 'Twilio number on the trunk', `${base}/PhoneNumbers`, 'phone_numbers');
    const gone = await twilio.delete(base);
    if (gone.ok) report.pass('Test trunk', 'removed');
    else report.fail('Test trunk', `could not be removed: ${problem(ctx, gone)}`);
  }
  const list = await findCredentialList(ctx);
  if (list === undefined) {
    report.pass('Credential list', `no credential list named "${TEST_NAME}"; nothing to remove`);
  } else {
    const gone = await twilio.delete(`${credentialListsUrl(ctx)}/${sidOf('The credential list', list)}.json`);
    if (gone.ok) report.pass('Credential list', 'removed');
    else report.fail('Credential list', `could not be removed: ${problem(ctx, gone)}`);
  }
  report.note('Lines for .env.local', 'P0_TRUNK_SID and P0_TRUNK_DOMAIN no longer name a trunk; clear them');
  report.note(
    'Webhook signing objects',
    'if `twilio-signature --create` was run, the shared key, setting and rule it made are NOT removed here: run `twilio-signature --remove=<the IDs it printed>`. While the rule exists, Twilio signs callbacks to the recorder with the shared key',
  );
}

const TWILIO_KEYS = ['TWILIO_ACCOUNT_SID', 'TWILIO_API_KEY_SID', 'TWILIO_API_KEY_SECRET'] as const;

export const twilioSetup: Check = {
  name: 'twilio-setup',
  row: 'The test trunk',
  proves:
    "Creates the test trunk and its termination credential; with --attach-number, sends the Twilio number's incoming calls to it.",
  operator: '',
  needs: [...TWILIO_KEYS, 'P0_TRUNK_USERNAME', 'P0_TRUNK_PASSWORD', 'P0_TWILIO_NUMBER'],
  places_call: false,
  run: reporting('Test trunk', setup),
};

export const twilioTeardown: Check = {
  name: 'twilio-teardown',
  row: 'The test trunk',
  proves:
    'Removes what twilio-setup made: origination URLs, the number and credential list associations, the trunk and the credential list.',
  operator: '',
  needs: [...TWILIO_KEYS],
  places_call: false,
  run: reporting('Test trunk', teardown),
};
