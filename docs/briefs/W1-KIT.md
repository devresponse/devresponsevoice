# W1-KIT: Kit changes

Wave 1. Ready: Wave 0 is merged and Check 0 passed. Card: design section 20.5. This package is built in another repository, `devresponse/devresponsekit`, under that repository's own rules (AGENTS.md, "Other repositories"). Give the agent write access to the kit and read access to this repository.

```text
You are building work package W1-KIT "Kit changes" for DevResponse Voice.
Repository: devresponse/devresponsekit, under its own rules (its AGENTS.md and CONTRIBUTING.md).
Branches: feat/voice-<slug>, from main, one per pull request.
Read first: in devresponse/devresponsevoice, AGENTS.md ("Other repositories") and
docs/briefs/W1-KIT.md; in its packages/contracts only the files and QUESTIONS.md entries listed
under "The contracts W1-KIT reads" in that brief; and design sections 10.9 ("Kit changes the Voice
UI needs"), 6.4 and 12 ("Operator access") in docs/design/devresponse-voice-design.md. Read
nothing else of the design unless a question forces you to.
You own: the kit changes below, in devresponse/devresponsekit. Write nothing in
devresponse/devresponsevoice. Need a change to the token spec? Open a contract change request.
Build: a Voice resource on the token endpoint (resource=<voice>/v1 gives the audience
devresponse-voice); a session grant that refuses impersonated sessions; the ten voice.* permissions
with translations, the two voice.ops.* keys given only by a super admin; GET
/api/v1/organizations/{id} with owners, billing managers and call readers, for one platform OAuth
client; and every rule of the token spec, version 3, which adds to the card: scope worked out from
the person's current permissions on every grant, the platform client's single scope, and a record
of deleted organizations.
Done when: the kit's tokens and lookups match the F3 token spec, checked by the kit's own tests
against its copy of spec/kit-token.json; the kit's own tests and quality gates pass
(CONTRIBUTING.md, "Quality gates").
Test against the copy of the spec; Voice itself is not needed to run your tests.
Record anything the design doesn't answer in your pull request, choose the most conservative
reading, and record each decision where the kit records its own (docs/architecture.md,
"Access-control design decisions").
```

## The contracts W1-KIT reads

Paths are in `packages/contracts/` of `devresponse/devresponsevoice`. Don't read the rest of the package: it is about 59,000 lines.

| Read | For |
| --- | --- |
| `README.md` | Where the spec is, and why the kit keeps a copy of it (its first table) |
| `spec/kit-token.json` | The contract, version 3: the endpoints, the ten permissions with their English descriptions, the two operator keys, rules 0 to 12, and the JSON schemas of every request and response. Copy it into the kit (notes below) |
| `src/tokens.ts`, only where a rule is unclear | The same contract as Zod, and `kitCallerFromClaims`, which is how Voice reads a token's claims |
| `QUESTIONS.md` entries Q48, Q54 to Q61, Q175, Q204 to Q210, Q241 and Q242 | The readings behind the spec: the tenth key `voice.calls.manage` (Q48), the descriptions (Q54, Q210), `sub` and `cid` (Q55), user IDs (Q56), the scope claim (Q57, Q206), required claims (Q58), the token requests (Q59, Q205), the organizations lookup (Q60, Q207, Q208, Q209), issuer and keys (Q61), the copy of the spec (Q175), the operator keys (Q204), and who reads calls (Q241, Q242) |

## Notes for the kit as it is today

The kit's `main` is at `118d6b7`, the commit design 10.9 was read from. Paths below are in the kit.

- **The token endpoint** is `src/app/api/v1/auth/token/route.ts`, with the `client_credentials` and `api_key` grants. Resources are in `src/lib/api-auth/resources.ts` (two today, both from the kit's own origin; an unknown one is 400 `invalid_target`), scopes and wildcards in `src/lib/api-auth/scopes.ts`, and minting in `src/lib/api-auth/jwt.server.ts`. The Voice resource is Voice's public origin plus `/v1` (rule 8), so the kit needs Voice's origin as a setting, never taken from the request.
- **Lifetime.** `API_JWT_ACCESS_TTL_SECONDS` (`src/lib/env.ts`) allows up to 3,600 seconds. A Voice token never lives longer than the spec's `max_lifetime_seconds`, 900, whatever that setting says, and never past an API key's own expiry (rule 2).
- **Scope on every grant** (rule 4, Q206). Today the endpoint copies the credential's stored scopes, narrowed by the request. For a Voice token it works out `scope` when it mints: the `voice.*` keys the user in `sub` holds in `org` at that moment, narrowed by the credential's stored scopes and the request's `scope`. Wildcards are expanded and every other kit scope left out (rule 3); `*` and `voice.*` never add `platform.voice.lookup` (rule 9).
- **The operator keys** (rule 5, Q204). Two things in the kit would hand them out today. The role seed (`src/db/seeds/baseline-roles.ts`) gives the Platform Administrator role every key in `ADMIN_PERMISSION_CATALOG` (`src/lib/admin/permissions.ts`), so leave `voice.ops.read` and `voice.ops.manage` out of it. And the `superuser` marker makes the kit treat a super admin as holding every permission in every organization (ADR-0001 in `docs/architecture.md`), so the mint must still leave the two keys out of any token for an organization other than DevResponse's: Voice refuses the whole token otherwise. Voice is told DevResponse's kit organization ID in `VOICE_OPERATOR_ORG_ID` (`apps/server/src/env.ts` in the Voice repository); say in your pull request which value the operator sets.
- **Impersonation** (rule 7, Q205). The kit's cross-app sign-on already refuses an impersonated session (`src/app/api/sso/launch/route.ts`); the session grant refuses one the same way, with 400 `invalid_grant`.
- **User IDs** (rule 12, Q56). Tokens carry the Better Auth user ID in `sub` today, while `GET /api/v1/users/{id}` (`src/app/api/v1/users/[id]/route.ts`) takes `app_users.id`. Rule 12 needs one ID in `sub`, in the three lists and in `user.id`, the one the user lookup accepts. Choose how and record it.
- **The platform client** (rule 9, Q207). One OAuth client, which only a super admin can create, holding `platform.voice.lookup` and no other scope. The scope opens `GET /api/v1/organizations/{id}` and `GET /api/v1/users/{id}` by ID for any organization, with no listing, and nothing else; it is never an `admin.*` permission, and every use is audited. It is the one exception to ADR-0001's rule that a machine credential reaches only its own organization, so it needs a test for each limit and an entry beside ADR-0001.
- **The organizations endpoint** (rules 10 and 11, Q60, Q208, Q209, Q241). The kit deletes an organization's row today, so add a record of each deleted organization's ID and last name, written in the same transaction as the deletion; the lookup answers 200 `deleted` from it, and 404 only for an ID the kit never had. `owners`, `billing_managers` and `call_readers` are worked out from permissions when the kit answers, from active members only, and may be empty.
- **Permissions and translations** (Q48, Q54, Q210). Add the ten keys in the spec's order with its descriptions. Each description is at most 200 characters, so check that the kit's catalog screen shows them whole. Catalog descriptions are English only today, kept in `app_permissions`, while the kit's interface text is in `src/messages/` in eight languages; translate the ten descriptions in a way that fits the kit, and record it.
- **Database changes.** `0001` and `0002` are frozen, so a migration is `0003-…` or later, expand first, and a new table needs its entry in `TABLE_GRANTS` (`src/db/runtime-privileges.ts`) (CONTRIBUTING.md, "Database changes").
- **The copy of the spec** (Q175). Keep `spec/kit-token.json` in the kit with the Voice commit and the `version` it came from; where is your choice, and your pull request says where. The kit's tests check its tokens, token responses and both lookups against the copy's schemas, with a test for each rule. A spec change later reaches the kit as a contract change request that names W1-KIT, which the kit takes in its own pull request.
- **Not on the card.** The last row of 10.9's table, registering the Voice UI as an enterprise app and setting `COOKIE_DOMAIN`, is configuration. W1-UI's sign-in test needs it on staging, so write the steps in your pull request for the operator.
- **Merging.** Every push to the kit's `main` is built and promoted to production, with its migrations applied first (the kit's README, "Deployment"). So the integrator reviews your pull requests against the spec, checks a token from your branch with Voice's own verifier (`createKitTokenVerifier` in `packages/api-kit/src/kit-token.ts`), and Yuri decides when each one merges. A pull request that adds a migration says so in its first line.
