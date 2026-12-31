# Loading millions of test conversations

`bun run load` fills a database of its own with made-up organizations and text conversations, to see how Postgres and Voice behave at size. By default it writes 1,000,000 organizations, 6,250,000 text conversations and 50,000,000 inbox records, each with its own message: 100 million rows in the two largest sets of tables together.

It runs on Bun or Node 24 from the root of this repository, after `bun install`. The records are made inside Postgres, so nothing large crosses the network.

## Steps

1. Start the local Postgres. With AlloPages' `compose.yaml` running, the tool finds it at `localhost:5418` by itself. For another one, set `LOAD_SERVER_URL` to the address of a superuser, such as `postgres://postgres:<password>@localhost:5432/postgres`.
2. See what a load would write, and whether the disk has room. This writes nothing:

   ```sh
   bun run load plan
   ```

3. Try a small one first. It takes under a minute:

   ```sh
   bun run load run --database voice_load_small --orgs 10000 --items 500000
   ```

4. Load the real one:

   ```sh
   bun run load run
   ```

5. Look at the result:

   ```sh
   bun run load status     # the loads, and the size of every table
   bun run load measure    # how fast the inbox answers for a very busy, a large and a small organization
   ```

6. Delete it when you are done. The disk space comes back at once:

   ```sh
   bun run load drop
   ```

## Running it again

- **It was stopped** (Ctrl+C, a restart, a full disk): start the same command again. It goes on after the last whole batch, with the size it began with.
- **It was finished:** the same command adds another load beside the first, with its own organizations. Any size works, up to 99 loads in one database.
- **From nothing:** `bun run load drop`, then `bun run load run`.
- **After new migrations:** every `run` applies the pending files of `db/migrations` first. When a migration changes a table the load writes to, `infra/test/load.test.ts` fails in CI until `infra/src/load/statements.ts` follows it.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `--orgs` | `1000000` | Organizations |
| `--items` | `50000000` | Inbox records. Rounded to a multiple of 64 |
| `--workers` | `4` | Batches written at once. More helps only with processor cores to spare |
| `--database` | `voice_load` | `voice_load`, or `voice_load_` and a word. No other name is accepted |
| `--copy-of` | none | A new database starts as a copy of this one, so the load lies beside its organizations. Nobody may be connected to it meanwhile |
| `--server` | AlloPages' local Postgres | Instead of `LOAD_SERVER_URL` |
| `--force` | off | Loads although the disk looks too small |
| `--allow-remote` | off | Accepts a server that is not this computer |

## What it writes

A load needs about 2.3 KB of disk for each inbox record, so the default needs about 120 GB. `plan` shows the estimate beside what is free, and `run` refuses when it doesn't fit. On Windows, Docker's disk file grows with the load and does not shrink by itself after `drop`.

The records are what Voice would have written for the same conversations:

- Every organization has an agent, a phone number and a chat window.
- About 60% of the conversations are texts from the last 12 months, and 40% are website chats from the last 80 days. They have 2 to 19 messages each, more of them recent than old.
- Every message is an inbox record too. A conversation's status, preview, count and whether it needs an answer agree with its records.
- Organizations are uneven, as in real use. With the default size, the busiest 100 have about 48,000 records each, 9,900 have about 770, 190,000 have about 116 and the rest about 19.

The ID of an organization is a UUID made from its number in the load (`voice_load.org_id` in `infra/src/load/statements.ts`). AlloPages makes the same organizations in AUTH by the same rule, so keep the two alike.

Phone numbers start with +999, a country code nobody has, so no record can reach a person.

## Why it has a database of its own

Voice's jobs work through every organization. The organization sync, for one, asks AUTH about each of them every 5 minutes. Among real organizations, a million made-up ones would keep those jobs and AUTH busy with nothing. So the tool never writes to Voice's own database, and refuses any database it did not make.

To see Voice itself on this data, start a second copy of the edge with `DATABASE_URL` naming `voice_load`, and no runner beside it.
