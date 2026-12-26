# Questions: W2-MCP (the connectors for Claude)

Questions the design doesn't answer, with the reading taken (AGENTS.md rule 9).

## Q1. Where does a person choose the organization?

The kit's approval page names none. Reading: per call. With one organization nothing is asked; with several, a tool answers their names and Claude asks. So one connection serves all of them, and a code or a kept token for one is never used for another.

## Q2. Can an operator act for an organization (`DR-Act-As`)?

Reading: no. The operator connector runs `/v1/ops` only. An operator who must change an organization's own data uses the Voice UI, where the acting-for banner is in sight, or is a member there.

## Q3. Who agrees to a change that can't be taken back?

An app's own "allow this tool?" can be switched to always. Reading: the preview and its code make it two calls, and the instructions tell Claude to ask in between. A model could still agree by itself; the permissions, the plan's limits and the outbound rules are what holds then. **For Yuri:** should some operations, such as releasing a number, be left to the Voice UI?

## Q4. How many people can use it at once?

Every exchange comes from the edge's address, and the kit allows 10 at once and one every two seconds for each address. A person needs one about every 14 minutes for each organization. Reading: enough for some hundreds of people at once. After that, the kit needs a limit of its own for the platform client.

## Q5. How old can a person's permissions be?

As old as the Voice token, up to 14 minutes. The Voice UI has the same delay.

## Q6. Are confirmation codes secret?

No. A code is a hash of the person, organization, tool, steps and time, so any edge copy can check it and nothing is stored. It proves that the preview of exactly these steps was asked for, not that a person read it (Q3).

## Q7. What do the tools do with endpoints that aren't built?

They leave the action out and name it as not built. It appears by itself once the endpoint ships. At first: campaigns, billing plans, the price catalog, drills, the test call and the national do-not-call list. Planning an outbound call is built but refused (`outbound_disabled`) until the dialer is.
