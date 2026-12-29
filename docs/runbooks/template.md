# Runbook: <what happened, in the words of the page or the person who noticed>

**Page:** `<the page's subject, or "none: found by a person">` (rule `<rule>`, `<file>`). Design <section>.

Copy this file for a new runbook, keep the headings, and add a row for it to [the index](README.md). A package's own `runbook.md` may hold several situations, each under a `##` heading with these parts as bold lines or `###` headings.

## What fired

What the alert reads and the condition that fired it, in a few lines: what it means is broken, and what it doesn't prove. When the page resolves.

## What callers notice

What a caller, or an organization's staff, hears or sees now. "Nothing yet" is an answer: say what they notice if it goes on.

## First checks

Numbered, cheapest first, each with the exact route, command or query (as the platform: `withPlatform` and `inModule`, or `psql` as the owning module's `voice_<module>_platform`) and what each answer means. Never paste a caller's number, name or words, or a key, into an incident note.

## The fix

One bullet per cause the checks can find, each with the action and who can take it. Point to the owning package's runbook rather than copy it.

## How to confirm

What shows it's fixed: the route or query, and the page resolving.

## Who to tell

Organizations affected (the status page, H1, then support), the owning package's people, or nobody, and when.
