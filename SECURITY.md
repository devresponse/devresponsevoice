# Security policy

DevResponse Voice is being built in this repository and has no release yet. This page says how to report a vulnerability, and what guards the repository.

## Reporting a vulnerability

Please don't open a public issue, pull request or discussion about it: that tells everybody before there is a fix.

Report it privately through GitHub instead: [Report a vulnerability](https://github.com/devresponse/devresponsevoice/security/advisories/new), also on the repository's **Security** tab. Only the maintainers see the report. If the button is missing, private reporting is not on yet: open an issue that asks for a private way to report, and give no details in it.

Include what you can:

- the commit you tested;
- what is affected (a file, a route, a job or the image) and what an attacker gains;
- how to reproduce it, ideally with the smallest example;
- a fix, if you have one.

Don't put real secrets, personal data, phone numbers or call recordings in a report. The maintainers answer in the advisory, agree a disclosure date with you, and credit you in the published advisory unless you'd rather not be named. There is no bounty.

## Supported versions

Only the `main` branch. There are no releases yet.

## Scope

In scope: the code in this repository and the image built from it. These matter most:

- one organization reading or changing another's data (every organization table has forced row-level security);
- getting past authentication: DevResponse Kit's tokens, the call token, or webhook signatures from the voice engines and carriers;
- an organization's stored credentials (its OpenAI and Twilio keys) leaving the service or reaching the wrong organization;
- a call placed outside the calling rules, the consent records or the do-not-call list;
- an uploaded file that escapes the parser's limits.

Out of scope: DevResponse Kit (`devresponse/devresponsekit`) and the Voice UI (`devresponse/devresponseapps`), which take reports the same way in their own repositories, and the vendors' own services, which you report to the vendor.

## What guards the repository

Every pull request and every change to `main` runs these checks, and they run again every Monday against an unchanged `main` ([.github/workflows/security.yml](.github/workflows/security.yml); [toolchain/ci/README.md](toolchain/ci/README.md), "Security checks"):

| Check | Fails when |
| --- | --- |
| Secret scan (gitleaks) | a secret is in the tree or in a pull request's commits; on Mondays, anywhere in the history |
| Dependency audit (`bun audit`) | a library has a high or critical advisory |
| Image scan (Trivy), for the Bun and the Node 24 image | the image has a fixable high or critical vulnerability |
| Code scan (CodeQL, security-extended) | never: its findings show on the pull request and in the Security tab |
| Dependabot alerts, on Mondays | GitHub knows an open high or critical advisory for a library |

A library version published less than 24 hours ago is never installed (`bunfig.toml`, `minimumReleaseAge`). The repository also relies on three of its settings: secret scanning with push protection, private vulnerability reporting, and Dependabot alerts ([toolchain/ci/README.md](toolchain/ci/README.md), "Repository settings the workflows rely on").

## Secrets and test data

Never commit a secret, an `.env` file, a real phone number or customer data ([AGENTS.md](AGENTS.md)). Tests use made-up values and fictional numbers (+1 NPA 555 01xx). Each exception in the secret scan's configuration, [.gitleaks.toml](.gitleaks.toml), names one rule, one file and one exact made-up value. Prefer changing a test over adding an exception, and never add one for a real value: rotate the secret instead ([toolchain/ci/runbook.md](toolchain/ci/runbook.md), "Secret scan fails").
