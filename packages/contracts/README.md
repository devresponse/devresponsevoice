# packages/contracts

`@devresponse/voice-contracts`: the interfaces, types, catalogs and constants every Voice package builds against, plus a fake and a contract suite for each interface. Owned by F3; after F3 merges it changes only by contract change request (design 20.3.3). Every other package reads it and never copies or redefines a type (AGENTS.md rule 2).

| Import | Holds | Use it in |
| --- | --- | --- |
| `@devresponse/voice-contracts` | Interfaces, types, Zod schemas, catalogs (tools, events, permissions, document states), constants, the token specs | Product code and tests |
| `@devresponse/voice-contracts/fakes` | An in-memory fake of every interface | Tests only (AGENTS.md rule 3) |
| `@devresponse/voice-contracts/suites` | One contract suite per interface | The tests of the adapter or service that implements it |
| `@devresponse/voice-contracts/spec/kit-token.json` | The token contract between DevResponse Kit and Voice, as JSON | The kit's own tests (W1-KIT), from a copy the kit keeps: its repository can't import this package (QUESTIONS.md Q175) |

`/suites` loads the shared test API, a dev dependency the image doesn't install, so only tests import it; `test/boundaries.test.ts` checks that nothing else in this package loads it or a suite.

## What to read

Not the whole package: it is large, and most of it is other interfaces' fakes and suites.

- **To implement an interface** (an adapter or a domain service): its file in `src/vendors/` or `src/domains/`, the files it imports, its suite in `src/suites/` with `src/suites/instance.ts`, the fakes of the interfaces it calls, and the QUESTIONS.md section for its area. The interface's JSDoc states every rule its suite tests.
- **To call an interface**: its file and its fake.
- **For tools, events, permissions, tokens, numbers or opening hours**: `src/tools.ts`, `src/events.ts`, `src/permissions.ts`, `src/tokens.ts`, `src/constants.ts` or `src/hours.ts`.
- Other interfaces' fakes, suites and tests need not be read.

## What's where

| Path | Design |
| --- | --- |
| `src/vendors/` | One file per vendor interface: `VoiceEngine`, `Carrier`, `OutboundRoute`, `Embedder`, `TextModel`, `ChatModel` (21.1), `Mailer`, `BlobStore`, `SearchIndex`, `DocumentExtractor` (10.6), `BillingProvider` (14.2), `KeyWrapper` (7.5), and the parser's `GreetingConverter` (7.7, 10.9); credentials and `credentialFor` (7.5); dependencies, bindings, `adapterFor` and `withFailover` (7.2, 7.3); `VendorError`; the webhook types `RawRequest`, `VerifiedHook` and `WebhookResponse` (`http.ts`; 10.1) |
| `src/domains/` | One file per domain service the tool server and other domains call (20.1 row 7), the `ToolDispatcher` every tool call goes through (10.3), `DialerProgress`, where the legs the dialer placed report their progress (9.2), `UploadService` (W1-UPL), through which W1-KNOW and W1-API attach and release uploads by `upload_id` and W1-KNOW's drift job reads the live staging keys and folders, with the upload key helpers (10.9 "Signed uploads"; 7.7 "Orphans"), `PeopleDirectory` (W1-API), through which W1-CRED, W1-LIM and W1-APPT find the people to email (6.4 "People details"; QUESTIONS.md Q243), `TerminationSecrets` (W1-CRED), where `drv ops prepare` and the rotation job store a trunk's termination password and the dialer reads it (7.3; QUESTIONS.md Q244), `DeletionLog` (the integrator, in apps/server), through which W1-KNOW and W1-API log every change of a deletion outside the database (7.7 "Restores"; QUESTIONS.md Q254), `KnowledgePurge` (W1-KNOW), through which W1-API's organization purge drops the organization's spaces in external search indexes and has the vector indexes looked after once the rows are gone (7.7 "Organization purge"; QUESTIONS.md Q257), and `CallHandoff` (W1-RUN), through which call setup hands an accepted call, and the call events an engine sends by webhook, to the runners in its own transaction (9.1 step 5, 4b; QUESTIONS.md Q258, Q260), and `EmailService` (W2-EMAIL), through which another module, such as the inbox, writes a contact a mail in its own transaction (modules/email/service; `FakeEmailService` in the fakes) |
| `src/tools.ts` | The 14 tools: input and output schemas, and when each is offered (10.3) |
| `src/events.ts` | The event catalog: every name, its payload, its scope, stream and webhook (10.5, 10.9, 14.6) |
| `src/hours.ts` | Opening hours: whether an organization is open at an instant, when it next opens, and the wall-clock helpers they rest on, the one reading getOrgHours, mayCall's window, call setup and the dialer apply (6.2, 10.3, 11.2; QUESTIONS.md Q153, Q263) |
| `src/documents.ts` | Knowledge document statuses, stages and error codes (7.7); the upload kinds and statuses (8 `uploads`; 10.9 "Signed uploads"); the deletion record `GET /v1/deletions/{id}` returns (8 `deletions`; 7.7 "Deletion"), and the deletion log's key and body (7.7 "Restores"; QUESTIONS.md Q245) |
| `src/permissions.ts` | The `voice.*` permissions and the scope each route group needs (10.4, 10.9, 14.6) |
| `src/tokens.ts` | The kit token and the call token (10.4, 10.9, 6.3) |
| `src/constants.ts` | Every number from the design that code uses, each citing its section (20.1 row 8); its header names the few kept elsewhere |
| `src/common.ts` | Shared primitives (rule 4 below) |
| `src/fakes/`, `src/suites/` | A fake and a contract suite for every interface (below) |
| `spec/kit-token.json` | `src/tokens.ts`'s kit token contract as JSON, for the kit (20.1 row 9). Everything but its prose comes from `src/`: after changing `src/tokens.ts`, `src/permissions.ts` or `KIT_TOKEN_LIMITS`, run `bun run spec:kit-token` in this package. When anything but `$comment`, `title`, `description` and `design` changes, the hand-written `issuer` and `rules` included, first raise `version` by one in the JSON, so the kit's copy names the spec it holds (QUESTIONS.md Q175), and add the new version's fingerprint as a new line of `KIT_TOKEN_SPEC_VERSIONS` in `test/tokens-kit-spec.test.ts`, never in place of an earlier line. `test/tokens.test.ts` fails while the JSON and `src/` disagree, and `test/tokens-kit-spec.test.ts` while the version and its fingerprint do |

## How contracts are written

These rules hold for F3 and for every later change request.

1. **One file per vendor interface or domain service**, in `src/vendors/` or `src/domains/`, with the helper interfaces and in-process types it uses, and a comment citing the design section. A field whose meaning isn't obvious gets its own comment.
2. **Behaviour is an `interface`.** Data that crosses a process or HTTP boundary, or is stored as JSON, gets a Zod schema named `<Name>Schema`, and its type is `z.infer<typeof <Name>Schema>`; other in-process data may be an `interface` or a type alias.
3. **Two styles of data.** JSON that leaves Voice (tools, the event catalog, API payloads, the billing catalog, the kit token spec) uses snake_case and ISO 8601 strings (`TimestampSchema`), as the API does (10.4). In-process interfaces use camelCase and `Date`, and so does JSON that never leaves Voice: a private endpoint's, such as the parser's (`ExtractionSchema`, `GreetingConversionSchema`), or rows Voice reads back itself (`VoiceEventSchema`, `BillingEventSchema`) (QUESTIONS.md Q12, Q15, Q16).
4. **Shared primitives** come from `src/common.ts`: opaque string IDs with aliases (`OrgId`, `CallId`…), E.164 numbers, money in integer minor units (`Money` in process, `MoneyJson` in JSON), `LocalDate`, `LocalTime`, `TimeZone`, the call a tool works for (`CallContext`) and the organization's transaction (`OrgTransaction`).
5. **Domain services** take the organization's transaction first, then the `CallContext` when a tool calls them: `(tx, ctx, input)`, or `(tx, input)`. The organization is `tx.orgId`. A `CallContext` naming another organization is the caller's bug: the service throws an error that is not a `DomainError`, before writing anything (Q24). A method that backs a tool takes that tool's input type and returns its output type from `src/tools.ts` (`TakeMessageInput` and `TakeMessageOutput`), so the tool server needs no mapping: it checks the token, and the `ToolDispatcher` (`src/domains/tool-dispatcher.ts`) applies the catalog's gates and calls the service (`toolHandlers`). Another domain is reached through its interface, passed in, never imported from its package.
6. **Failures.** A vendor call that fails throws a `VendorError` with its `kind`, which the failover mechanism counts (7.3). A domain service refuses a request its caller can act on with a `DomainError` (`src/domains/errors.ts`), whose codes are the tool error codes: the tool server returns it to the model, and the API as problem+json. Outcomes that are part of the flow are returned, not thrown: `AnswerResult`, `PlaceResult`, `Extraction`, `GreetingConversion`, `RecordingState`, `ChangeAppointmentOutput`.
7. **Numbers** live in `constants.ts`, each with its section, except the few its header names: prices, allowances and overage rates (`billing/catalog.json`), a plan's call limit (`PLAN_CALL_LIMIT_SECONDS`, in `constants.ts`, until plans get their own; QUESTIONS.md Q196) and `DOC_PROGRESS_EVENT_MIN_INTERVAL_MS` (`documents.ts`). Fakes and suites use the constants, never their values as literals.
8. **No `any`**, no runtime dependency except `zod`, and no import of another Voice package except the test API, in the suites.

## Fakes

- `Fake<Interface>` in `src/fakes/<name>.ts`.
- In memory and deterministic: IDs from counters, no `Math.random`, no network, and no timers of their own. A fake that needs time takes a clock (`now: () => Date`); built without one, it stands still at 2026-01-01T00:00:00Z (`FakeAppointmentBook`'s at Monday 5 January 2026, 09:00 in Toronto) and never reads the system clock, so a test that needs time to pass gives it a clock it can move.
- Controls for tests are public methods of the fake, documented, and never part of the interface: inject a failure, script an engine event, read what was sent. `FakeCarrier` refuses a text or a caller ID from a number its account doesn't hold, as carriers do, so a test that needs a sender first calls its `holdNumber` control (QUESTIONS.md Q199).
- Vendor fakes are **provisional** (20.1 row 1): they follow the message tables in 10.2, and phase 0's recorded traffic replaces them (P0-2). The fakes change first; where a recording shows a suite asks for something the vendor doesn't do, the suite changes in the same change request, which lists the adapters it affects (runbook; P0-2: adapters that pass the updated suites are done, and those that fail get a fix task).

## Contract suites

- `<name>Contract(subject, options)` in `src/suites/<name>.ts`, for example `voiceEngineContract('gpt-live', { create })`.
- `options.create()` returns a fresh `SuiteInstance` for each test (`src/suites/instance.ts`): `{ subject, driver, dispose? }`. The driver, bound to that subject, does what the interface can't express: seed a service's data, inject a vendor failure, sign a webhook, read what was sent.
- **Optional features.** A driver method that some implementations can't give (a sandbox that can't inject a failure, a live bucket whose clock can't be moved) belongs to a feature the suite names, such as `BlobStoreFeature`. An implementation lists the features it can't support in `options.skip`, and their tests are registered with `it.skip`, so the report shows them as skipped. A test that needs several features is skipped when any of them is listed. A test whose driver method is missing while its feature isn't listed fails and names the method (`driverMethod`, `testOrSkip`), so no test passes without running.
- Domain service suites run every call in a transaction the driver opens as the organization (`TransactionDriver`): a real one against the service's test database, `fakeOrgTransaction(orgId)` against a fake. Calls a test makes at the same time run in transactions of their own, at the same time, each on its own connection; the driver never queues them. A test of calls made at once (two reservations of the last minutes, two bookings of one slot) first calls `expectConcurrentTransactions(driver, orgId)`, so a driver that queues them fails the test instead of letting a service with no lock pass.
- A suite uses only the interface and its driver, so every implementation runs the same tests. Each fake runs its own suite in `test/`.

```ts
// packages/adapters/storage-r2/test/r2.test.ts
import { blobStoreContract } from '@devresponse/voice-contracts/suites';
blobStoreContract('r2', {
  create: () => ({ subject: createR2Store(testConfig), driver: r2SandboxDriver }),
  skip: ['clock'], // the sandbox can't move time, so signed URL expiry is skipped and reported as skipped
});
```

## Changing a contract

Open a pull request that touches only `packages/contracts/`, with the reason (20.3.3). Additive changes, such as a new optional field or a new event, are accepted by default. A breaking change needs the integrator's sign-off and a list of the packages it affects.
