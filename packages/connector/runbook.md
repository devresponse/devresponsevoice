# Runbook: the connectors for Claude

## Turn them on

The edge serves both when it has `VOICE_PUBLIC_ORIGIN`, `KIT_PLATFORM_CLIENT_ID` and `KIT_PLATFORM_CLIENT_SECRET`; otherwise its log says `the connectors for Claude are off`. Nobody can connect until the kit offers them:

1. Set the kit's OAuth provider and its two services as in the kit's `docs/configuration.md`, "Connecting Voice", step 6.
2. Open `<VOICE_PUBLIC_ORIGIN>/.well-known/oauth-protected-resource/mcp/voice`. Its `authorization_servers` must be `<KIT_URL>/api/auth`.
3. In Claude, add a custom connector with the address `<VOICE_PUBLIC_ORIGIN>/mcp/voice`, and approve it on the kit's page. Operators add `<VOICE_PUBLIC_ORIGIN>/mcp/operator` as a second one.
4. Ask Claude for an overview.

`VOICE_UI_ORIGIN` gives the links to the Voice UI's pages for secrets.

## Turn them off

Take the two services out of the kit's `OAUTH_PROVIDER_RESOURCES`. No new token is issued, and those already issued stop within 15 minutes. One person's: **Account → Connected apps → Disconnect** in the kit, within 15 minutes too.

## Claude can't connect, or asks to connect again and again

- The app answers 401 and the log has nothing: the token is for another address. `VOICE_PUBLIC_ORIGIN` must be the origin people type, and the kit's service must be exactly that connector's address.
- `connector: the kit keys for approved apps could not be read`: the edge can't reach `<KIT_URL>/api/auth/jwks`.
- `connector: the kit refused an exchange` with `status` 401: the platform client's secret is wrong. With 429: the kit's limit on token requests, 10 at once and one every two seconds for each address, here the edge's (QUESTIONS.md Q4). With 400 and `invalid_target`: the kit's `VOICE_PUBLIC_ORIGIN` differs from Voice's.

## Claude says something isn't allowed

- `read_only`: the person approved reading only. They disconnect the app, and connect it with changes.
- `not_allowed`, or a tool is missing: their role in the kit lacks the permission. A new role reaches Claude within 14 minutes.
- `no_organization`: no organization gives them a Voice permission; for the operator connector, a `voice.ops.*` one.

## Who did what

The audit log (`GET /v1/audit`, `GET /v1/ops/audit`) has every change, with the person and `connected_app:<approval>` as the source. The edge's log has `connector: tool called` with the tool, whether it failed and how long it took, never what was said.
