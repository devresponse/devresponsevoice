# Questions: W1-SAFE (safety net)

Questions the design, the brief and the contracts don't answer, with the reading this package took (AGENTS.md rule 9). Each is flagged in the pull request that adds it.

## Q1. What callers hear (for Yuri's approval)

The brief has W1-SAFE draft the texts, without the organization's name, for Yuri to approve with the other fixed texts (contracts open items; review item 104).

Reading, as drafts in `function/safety-net.js` (`TEXTS`):

| | English | French |
| --- | --- | --- |
| `voicemail` | Sorry, we can't take your call right now. Please leave a message after the tone, and we'll call you back. | Désolé, nous ne pouvons pas prendre votre appel pour le moment. Laissez un message après le signal sonore et nous vous rappellerons. |
| `message` | Sorry, we can't take your call right now. Please call again later. Goodbye. | Désolé, nous ne pouvons pas prendre votre appel pour le moment. Veuillez rappeler plus tard. Au revoir. |
| goodbye after a voicemail | Thank you. Goodbye. | Merci. Au revoir. |

A number the map doesn't give hears the English text, then the French one. **Yuri approves or rewords them.**

## Q2. Which voices

9.1 gives languages, not voices. Reading: Amazon Polly's standard voices through Twilio's `<Say>`: `Polly.Joanna` (`en-US`) and `Polly.Chantal` (`fr-CA`), which every Twilio account has without setup. Phase 0 or the drill confirms they sound right.

## Q3. What a call item holds

The brief's call item holds the dialled number, the time, the mode used and the outcome. Briefs Q27's warning line needs to match a call to a refused `calls` row "from the same caller", so the item also holds the caller's number (null when withheld) and the call's SID. It stays in the organization's own Twilio account, like the recording items, and is deleted once read. `outcome` is what the Function did first (`forward`, `voicemail`, `message`, `fallback` for the bilingual voicemail), `mode` what the map gave (null when it gave nothing), and `reason` why (`mapped`, `not_in_map`, `map_unreadable`, `forward_loop`). Call items expire at Twilio after 14 days if Voice never reads them; recording items never expire.

## Q4. How the recording's item knows the numbers

Twilio's recording status callback names the call and the recording, not the dialled or calling number. Reading: the Function puts both in the callback URL it gives `<Record>` (`to`, `from`), which Twilio's signature covers. A status callback whose item can't be written answers an error, so Twilio's debugger shows it; the recording itself stays in the account (runbook).

## Q5. A map entry the Function can't use

Reading: an entry with an unknown mode, or `forward` without a valid backup number, counts as missing (the bilingual voicemail). Voice's own map sync never writes one (`mapItemFor`).
