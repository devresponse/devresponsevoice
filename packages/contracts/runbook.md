# Runbook: packages/contracts

## An adapter or service fails its contract suite

1. Run the suite against the fake first: `bun test packages/contracts`. If the fake passes, the implementation is wrong, or the suite asks for something the design doesn't.
2. Read the failing test's name: each one states one rule of the interface, with its design section.
3. If the rule itself is wrong, open a contract change request (design 20.3.3). Don't skip or weaken the test in the adapter.

## Phase 0's recordings disagree with a vendor fake

The vendor fakes are provisional (design 20.1 row 1). P0-2 replaces the fake's behaviour with the recorded traffic, in a contract change request. Adapters keep passing the same suites; if a suite has to change, list the affected adapters in the request.

## A test passes on Bun and fails on Node 24

See the `toolchain/testing` runbook. Fakes use no timers or runtime-specific APIs, so a difference there is a bug in the fake.

## "has already exported a member named …" in `src/index.ts`

Two modules export the same name. Rename one of them; never export a duplicate type under a second name.
