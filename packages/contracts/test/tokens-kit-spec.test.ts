// The kit's obligations in spec/kit-token.json: its hand-written rules, and the version that names
// them. W1-KIT builds from these rules, so each one the review added is checked here by what it must
// say, and the whole versioned content is pinned by a fingerprint for each version.

import { describe, expect, it } from '@devresponse/voice-testing';
import spec from '../spec/kit-token.json' with { type: 'json' };
import { KIT_TOKEN_LIMITS } from '../src/constants.ts';
import { OPERATOR_PERMISSIONS } from '../src/permissions.ts';
import { CONNECTOR_PATHS, CONNECTOR_SCOPES, KIT_PLATFORM_LOOKUP_SCOPE } from '../src/tokens.ts';
import { KIT_TOKEN_SPEC_UNVERSIONED_KEYS, kitTokenSpecFingerprint } from './kit-token-json.ts';

/**
 * The fingerprint of every version of the spec, oldest first (`kitTokenSpecFingerprint`). To change
 * anything but `$comment`, `title`, `description` and `design`: raise `version` by one in the JSON,
 * run `bun run spec:kit-token`, and add a line here with the fingerprint the failing test prints.
 * Never edit or remove an earlier line: the kit's copy names its version, and the line says what
 * that version was.
 */
const KIT_TOKEN_SPEC_VERSIONS: ReadonlyArray<{ version: number; fingerprint: string }> = [
  { version: 1, fingerprint: 'f37b8217bcc99712646491d512df0d8c713b7a7301b61d1a0c6476a8c9c9c37d' },
  { version: 2, fingerprint: '428cf264c025ea8149520cfec99a157a9b7abd1999e15ea6f3a6590f7297cfba' },
  { version: 3, fingerprint: '150ee00aa510091a7d293d84a24785d0cc356049c292dd174130caabce58bef9' },
  { version: 4, fingerprint: '6f98f9db782ab26a9bc67eb39efab844d524b8771e5fe84656090129e78f2446' },
  { version: 5, fingerprint: '2a6826043d9a01aa3f66cd9a21bed7973a6a6ae4ef516808457f6622e6f7851d' },
];

/** The one rule that matches, so a test names a missing or doubled rule plainly. */
function ruleAbout(pattern: RegExp): string {
  const found = spec.rules.filter((rule) => pattern.test(rule));
  if (found.length !== 1) throw new Error(`expected one rule matching ${String(pattern)}, found ${found.length}`);
  return found[0] ?? '';
}

describe('spec/kit-token.json: a change to the rules raises the version (QUESTIONS.md Q175)', () => {
  it('has the fingerprint recorded for its version', () => {
    const latest = KIT_TOKEN_SPEC_VERSIONS.at(-1);
    const fingerprint = kitTokenSpecFingerprint(spec);
    if (latest === undefined || latest.fingerprint !== fingerprint || latest.version !== spec.version) {
      throw new Error(
        `spec/kit-token.json changed. Raise its version to ${(latest?.version ?? 0) + 1} and add ` +
          `{ version: ${(latest?.version ?? 0) + 1}, fingerprint: '${fingerprint}' } to KIT_TOKEN_SPEC_VERSIONS. ` +
          `The file is at version ${spec.version}.`,
      );
    }
    expect(spec.version).toBe(latest.version);
  });

  it('numbers the versions from 1 without a gap, each with its own fingerprint', () => {
    expect(KIT_TOKEN_SPEC_VERSIONS.map((entry) => entry.version)).toEqual(
      KIT_TOKEN_SPEC_VERSIONS.map((_, index) => index + 1),
    );
    const fingerprints = KIT_TOKEN_SPEC_VERSIONS.map((entry) => entry.fingerprint);
    expect(new Set(fingerprints).size).toBe(fingerprints.length);
    for (const fingerprint of fingerprints) expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes the fingerprint when a rule is reworded, dropped or added, or the issuer changes', () => {
    const before = kitTokenSpecFingerprint(spec);
    const reworded = spec.rules.map((rule, index) => (index === 0 ? `${rule} ` : rule));
    expect(kitTokenSpecFingerprint({ ...spec, rules: reworded })).not.toBe(before);
    expect(kitTokenSpecFingerprint({ ...spec, rules: spec.rules.slice(1) })).not.toBe(before);
    expect(kitTokenSpecFingerprint({ ...spec, rules: [...spec.rules, 'One more rule.'] })).not.toBe(before);
    expect(kitTokenSpecFingerprint({ ...spec, issuer: `${spec.issuer} ` })).not.toBe(before);
    expect(kitTokenSpecFingerprint({ ...spec, max_lifetime_seconds: spec.max_lifetime_seconds + 1 })).not.toBe(before);
  });

  it('leaves the version and the unversioned prose out of the fingerprint', () => {
    const before = kitTokenSpecFingerprint(spec);
    expect(kitTokenSpecFingerprint({ ...spec, version: spec.version + 1 })).toBe(before);
    expect([...KIT_TOKEN_SPEC_UNVERSIONED_KEYS].sort()).toEqual(['$comment', 'description', 'design', 'title']);
    for (const key of KIT_TOKEN_SPEC_UNVERSIONED_KEYS) {
      expect(kitTokenSpecFingerprint({ ...spec, [key]: 'changed' })).toBe(before);
    }
  });

  it('states each rule once, as a sentence', () => {
    expect(new Set(spec.rules).size).toBe(spec.rules.length);
    for (const rule of spec.rules) expect(rule).toMatch(/^[A-Za-z].{20,}\.$/);
  });
});

describe("spec/kit-token.json: the kit's obligations", () => {
  it('keeps the rules a token is checked by: membership, audience, lifetime, scope format and source', () => {
    expect(ruleAbout(/^Mint a Voice token only for an active member of an active organization/)).toBeTruthy();
    expect(ruleAbout(/^aud is the single string in audience, never an array/)).toBeTruthy();
    expect(ruleAbout(/^exp minus iat is at most max_lifetime_seconds/)).toMatch(/never past the key's own expiry/);
    expect(ruleAbout(/^scope lists exact keys from permissions/)).toMatch(/expand wildcards/);
    expect(ruleAbout(/^cid is <source>:<id>/)).toMatch(/session.*api_key or oauth_client/);
    expect(ruleAbout(/^Every request names resource/)).toMatch(/invalid_target/);
    expect(spec.max_lifetime_seconds).toBe(KIT_TOKEN_LIMITS.MAX_LIFETIME_SECONDS);
  });

  it("makes scope the person's permissions at mint time, for every grant, stored scopes included", () => {
    const rule = ruleAbout(/work out scope when the token is minted/);
    expect(rule).toMatch(/^For every grant/);
    expect(rule).toMatch(/the user in sub holds in org at that moment/);
    expect(rule).toMatch(/narrowed by the scopes stored on the API key or OAuth client/);
    expect(rule).toMatch(/Never copy a credential's stored scopes into a Voice token without that check/);
    expect(rule).toMatch(/stops working in Voice within max_lifetime_seconds/);
  });

  it("limits the operator keys to the operator's own organization, granted only by a super admin, one named person at a time (review item 52)", () => {
    const rule = ruleAbout(/operator_permissions/);
    expect(rule).toMatch(/only when org is the operator's own organization/);
    expect(rule).toMatch(/a kit super admin or a person a super admin named in that organization/);
    expect(rule).toMatch(/Only a super admin can give a person either key, one person at a time/);
    expect(rule).toMatch(/a role in that organization that only a super admin can assign/);
    expect(rule).toMatch(/no role receives them automatically/);
    expect(rule).toMatch(/Platform Administrator/);
    expect(rule).toMatch(/Voice refuses every token that carries either key for another organization/);
    expect(spec.operator_permissions).toEqual([...OPERATOR_PERMISSIONS]);
    expect(spec.rules.filter((each) => /super admins hold voice\.ops/.test(each))).toEqual([]);
  });

  it('refuses a Voice token for an impersonated session, with the other session refusals', () => {
    const rule = ruleAbout(/^The session grant takes/);
    expect(rule).toMatch(/refuses with 400 invalid_grant/);
    for (const refused of [
      /an expired or unknown session/,
      /a session a kit admin opened by impersonating the user \(impersonatedBy is set\)/,
      /a user who is not an active member of organization_id/,
      /an organization that is not active/,
    ]) {
      expect(rule).toMatch(refused);
    }
    expect(rule).toMatch(/never from a Cookie header/);
    expect(rule).toMatch(/DR-Act-As/);
  });

  it("exchanges an approved app's token only for the connector, as the platform client, while the approval stands", () => {
    const rule = ruleAbout(/^The token exchange turns/);
    expect(rule).toMatch(/for Voice's connectors only/);
    expect(rule).toMatch(
      /authenticates with client_id and client_secret as the client that reads endpoints\.organization/,
    );
    expect(rule).toMatch(/any other client is 401 invalid_client/);
    expect(rule).toMatch(/an aud that is one of connectors\.paths on Voice's public origin/);
    expect(rule).toMatch(/The approval it came from must still stand/);
    expect(rule).toMatch(/Every other refusal is 400 invalid_grant/);
    const organization = ruleAbout(/^An exchange for connectors\.paths\.operator/);
    expect(organization).toMatch(/the operator's own organization only/);
    expect(organization).toMatch(/connectors\.paths\.organization never puts an operator key into scope/);
    expect(organization).toMatch(/400 organization_required and lists them/);
    expect(spec.connectors.paths).toEqual({ ...CONNECTOR_PATHS });
    expect(spec.connectors.scopes).toEqual(Object.values(CONNECTOR_SCOPES));
  });

  it('confines the platform client to two lookups by ID, under a scope of its own', () => {
    const rule = ruleAbout(/platform OAuth client/);
    expect(rule).toMatch(/endpoints\.organization and endpoints\.user/);
    expect(rule).toMatch(/only a super admin can create/);
    expect(rule).toMatch(/holds their kit_scope and no other scope/);
    expect(rule).toMatch(/exactly these two lookups, by ID, for any organization, with no listing/);
    expect(rule).toMatch(/refuses it on every other route/);
    expect(rule).toMatch(/never counts it as an admin\.\* permission/);
    expect(rule).toMatch(/records every use/);
    expect(rule).toMatch(
      /the one exception to the kit's rule that a machine credential reaches only its own organization/,
    );
    const scopes = [spec.endpoints.organization.kit_scope, spec.endpoints.user.kit_scope];
    expect(scopes).toEqual([KIT_PLATFORM_LOOKUP_SCOPE, KIT_PLATFORM_LOOKUP_SCOPE]);
    for (const scope of scopes) expect(scope).not.toMatch(/^(?:admin|voice)\./);
  });

  it('has the kit keep a record of a deleted organization, so the lookup can answer deleted', () => {
    const rule = ruleAbout(/^organization\.status maps/);
    expect(rule).toMatch(/an organization the kit deleted is deleted, answered with 200/);
    expect(rule).toMatch(/keeps a record of each deleted organization's ID and last name/);
    expect(rule).toMatch(/written in the same transaction as the deletion/);
    expect(rule).toMatch(/never gives the ID to another organization/);
    expect(rule).toMatch(/404 is only for an ID the kit never had/);
    expect(rule).toMatch(/never as a deletion/);
  });

  it('defines owners, billing managers and call readers by permission, and says any list may be empty', () => {
    const rule = ruleAbout(/^organization\.owners lists/);
    expect(rule).toMatch(/active members who hold voice\.credentials\.manage in it or administer its users in the kit/);
    expect(rule).toMatch(/organization\.billing_managers lists its active members who hold voice\.billing\.manage/);
    expect(rule).toMatch(
      /organization\.call_readers lists its active members who hold voice\.calls\.read or voice\.calls\.manage in it/,
    );
    expect(rule).toMatch(/The kit has no owner flag/);
    expect(rule).toMatch(/Any list may be empty, and Voice then alerts the operator/);
    const organization = spec.schemas.organization_response.properties.organization;
    expect(organization.required).toContain('owners');
    expect(organization.required).toContain('billing_managers');
    expect(organization.required).toContain('call_readers');
    expect(ruleAbout(/^sub, owners\[\]\.user_id/)).toMatch(/billing_managers\[\]\.user_id, call_readers\[\]\.user_id/);
  });

  it('lists the tenth permission, voice.calls.manage, for the kit to add (review item 54)', () => {
    expect(spec.permissions.map((permission) => permission.key)).toContain('voice.calls.manage');
    expect(spec.permissions).toHaveLength(11);
  });

  it("keeps the enrolment permission for a product's own server (QUESTIONS.md Q285)", () => {
    const rule = ruleAbout(/voice\.enrolments\.manage/);
    expect(rule).toMatch(/no role the kit gives by itself/);
    expect(rule).toMatch(/Voice also takes it only from the organizations it is configured to trust/);
  });
});
