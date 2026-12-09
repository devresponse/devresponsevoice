# Runbook: facts and knowledge

## `knowledge.fact_unreadable`

Error line with `fact_id` and `kind`: a row in `org_facts` no longer passes the check the tools apply (it was written by hand, or by an older version). It is left out of getOrgHours, getServices and the facts endpoints, so callers never hear it. Fix or delete the row as the organization (`withOrg`); nothing else depends on it.

## searchKnowledge answers `unavailable`

Until the knowledge base is built (docs/briefs/W1-KNOW.md), every search answers `unavailable` and the agent offers to take a message.
