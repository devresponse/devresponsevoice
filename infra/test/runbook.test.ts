// infra/runbook.md, "The app services' variables": a row for every variable an app service reads, so
// whoever sets up an environment meets each one, and no row for a variable that nothing reads any more.
import { readFileSync } from 'node:fs';
import { discoverEnv } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { APP_SERVICES, PLATFORM_VARIABLES } from '../src/topology.ts';

const HEADING = "## The app services' variables";

function section(): string {
  const runbook = readFileSync(new URL('../runbook.md', import.meta.url), 'utf8');
  const start = runbook.indexOf(`\n${HEADING}\n`);
  if (start < 0) throw new Error(`infra/runbook.md has no "${HEADING}" section`);
  const rest = runbook.slice(start + HEADING.length + 2);
  const end = rest.search(/\n## /);
  return end < 0 ? rest : rest.slice(0, end);
}

/** The variables named in the first cell of each table row, such as "| `R2_BUCKET`, `R2_ACCOUNT_ID` | ...". */
function rowNames(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .flatMap((line) => [...(line.split('|')[1] ?? '').matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((match) => match[1] ?? ''));
}

async function appVariables(): Promise<Set<string>> {
  const roles = new Set<string>(APP_SERVICES.map((service) => service.role));
  const declared = (await discoverEnv())
    .filter((d) => d.declaration.roles.some((role) => roles.has(role)))
    .flatMap((d) => Object.keys(d.declaration.vars));
  return new Set([...declared, ...PLATFORM_VARIABLES]);
}

describe("the runbook's variables (infra/runbook.md)", () => {
  it('has a row for every variable an app service reads', async () => {
    const rows = new Set(rowNames(section()));
    expect([...(await appVariables())].filter((name) => !rows.has(name)).sort()).toEqual([]);
  });

  it('names each variable in one row only, and none that no app service reads', async () => {
    const names = rowNames(section());
    const declared = await appVariables();
    expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
    expect(names.filter((name) => !declared.has(name))).toEqual([]);
  });
});
