# Runbook: safety net

## What callers hear

See README.md, "What the Function does". The texts are in `function/safety-net.js` (`TEXTS`), in English and French, with no organization name.

## The safety net took calls

Twilio sends a call to the safety net only when every origination address of the trunk failed (Voice or every engine is down), or when call setup passed it on because the organization is out of minutes or suspended (IN-7). Check Voice's own health first (W1-OPS's probes).

## Checking the Function by hand

In the Twilio console of the account, under Functions and Assets, the service holds one protected Function, `/safety-net`. Its environment names the Sync service, the map (`numbers`) and the list (`events`). In Sync, the map has one item per number of the account, keyed by its E.164: `{ "mode", "backup", "language" }`. A number missing from it still gets the bilingual message and a voicemail.

## The monthly drill (design 16, "Safety net")

On staging, stop every engine origination and the edge, then:

1. Call a number whose organization has `forward` and a backup number: the backup number rings and shows the caller's number.
2. Call a number whose organization has no backup number: leave a voicemail. Once Voice is back, it appears as a message (`source` `voicemail`) and the readers get its email.
3. Call a number of an organization that is out of minutes, with Voice running: it goes to the safety net too.
