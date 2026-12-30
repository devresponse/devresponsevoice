// docs/deployment/railway-prototype.md, the guide to deploying a new prototype: it names every
// variable each service gets, every line of the two files `init` writes and every secret `up` keeps,
// and each heading the deploy command and the notes point to exists, so a change to the definition or
// to the command that the guide doesn't follow fails here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import { createRailwayContext, type ProjectDefinition, type ServiceNode } from 'railway/iac';
import program from '../railway/prototype.ts';
import { EDGE_HELD, HANDOFF_SECRET, PROTOTYPE_SECRETS } from '../src/prototype.ts';
import { SECRETS_TEMPLATE, SETTINGS_TEMPLATE } from '../src/prototype-deploy.ts';

const ROOT = new URL('../..', import.meta.url).pathname;
const GUIDE = 'docs/deployment/railway-prototype.md';
const guide = (): string => readFileSync(join(ROOT, GUIDE), 'utf8');

const OPTIONS = [
  'PROTOTYPE_TEMPLATE',
  'PROTOTYPE_SOURCES',
  'PROTOTYPE_EMAIL',
  'PROTOTYPE_AUTH_HOST',
  'PROTOTYPE_UI_HOST',
  'PROTOTYPE_STORAGE_ORIGINS',
] as const;
const savedEnv = Object.fromEntries(OPTIONS.map((name) => [name, process.env[name]]));
afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const SITE = { PROTOTYPE_AUTH_HOST: 'dev-auth.devresponse.com', PROTOTYPE_UI_HOST: 'dev-voice.devresponse.com' };
const STORAGE = { PROTOTYPE_STORAGE_ORIGINS: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com' };
/** The definition with nothing optional, with everything (each email provider), and as a template. */
const VARIANTS: Partial<Record<(typeof OPTIONS)[number], string>>[] = [
  {},
  {
    PROTOTYPE_EMAIL: JSON.stringify({ provider: 'resend', from: 'DevResponse <no-reply@devresponse.com>' }),
    ...SITE,
    ...STORAGE,
  },
  {
    PROTOTYPE_EMAIL: JSON.stringify({
      provider: 'mailgun',
      from: 'DevResponse <no-reply@mg.devresponse.com>',
      mailgunDomain: 'mg.devresponse.com',
      mailgunBaseUrl: 'https://api.eu.mailgun.net',
    }),
    ...SITE,
    ...STORAGE,
  },
  { PROTOTYPE_TEMPLATE: '1' },
];

async function services(variant: (typeof VARIANTS)[number]): Promise<ServiceNode[]> {
  for (const name of OPTIONS) {
    const value = variant[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const def: ProjectDefinition = await program(
    createRailwayContext({ environmentName: 'production', projectName: 'voice-demo' }),
    (name, d) => ({ name, ...d }),
  );
  return ((def.resources ?? []).flat() as { type: string }[]).filter((n): n is ServiceNode => n.type === 'service');
}

/** The section under a heading (any level), up to the next heading of the same level or above. */
function section(text: string, heading: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^#{2,4} /.test(line) && line.replace(/^#+ /, '') === heading);
  if (start < 0) throw new Error(`${GUIDE} has no heading "${heading}"`);
  const level = (lines[start] ?? '').indexOf(' ');
  const end = lines.findIndex((line, i) => i > start && /^#+ /.test(line) && line.indexOf(' ') <= level);
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}

/** The variables named in the first cell of each table row, such as "| `R2_BUCKET`, `R2_ACCOUNT_ID` | ...". */
function rowNames(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .flatMap((line) => [...(line.split('|')[1] ?? '').matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((match) => match[1] ?? ''));
}

const headings = (text: string): string[] =>
  text
    .split('\n')
    .filter((line) => /^#{1,4} /.test(line))
    .map((line) => line.replace(/^#+ /, ''));

/** GitHub's anchor for a heading: lower case, punctuation dropped, spaces as hyphens. */
const anchor = (heading: string): string =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');

const differences = (heading: string, named: string[], expected: Set<string>) => ({
  heading,
  missing: [...expected].filter((name) => !named.includes(name)).sort(),
  extra: [...new Set(named.filter((name) => !expected.has(name)))].sort(),
  twice: [...new Set(named.filter((name, i) => named.indexOf(name) !== i))].sort(),
});

const BY_SERVICE = 'Every variable, by service';

describe('the guide to a new prototype (docs/deployment/railway-prototype.md)', () => {
  it('has a table for each service that names every variable it gets, and no other', async () => {
    // Every variable a service gets, in any variant. The edge and the runner also keep, untouched, each
    // variable Voice reads that the prototype doesn't set (infra/runbook.md lists those): the guide
    // names what the prototype sets and what `up` sets on the edge, which the runner reads from it.
    const expected = new Map<string, Set<string>>();
    for (const variant of VARIANTS) {
      for (const node of await services(variant)) {
        const voice = node.name === 'edge' || node.name === 'runner';
        const heading = voice ? '`edge` and `runner`' : `\`${node.name}\``;
        const names = expected.get(heading) ?? new Set<string>();
        for (const [name, value] of Object.entries(node.variables ?? {})) {
          if (!voice || value.type !== 'preserve') names.add(name);
        }
        if (node.name === 'edge') for (const name of EDGE_HELD) names.add(name);
        expected.set(heading, names);
      }
    }
    const text = section(guide(), BY_SERVICE);
    expect(headings(text)).toEqual([...expected.keys()]);
    for (const [heading, names] of expected) {
      expect(differences(heading, rowNames(section(text, heading)), names)).toEqual({
        heading,
        missing: [],
        extra: [],
        twice: [],
      });
    }
  });

  it('lists every line of the settings file, in its order', () => {
    const lines = [...SETTINGS_TEMPLATE('demo').matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]);
    expect(rowNames(section(guide(), '2. The settings'))).toEqual(lines);
  });

  it('lists every key the operator gives in the secrets file, and every secret `up` keeps there', () => {
    const given = [...SECRETS_TEMPLATE.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1] ?? '');
    const kept = [
      ...PROTOTYPE_SECRETS.map((secret) => secret.name),
      HANDOFF_SECRET.name,
      'KIT_PLATFORM_CLIENT_ID',
      'KIT_PLATFORM_CLIENT_SECRET',
      'KIT_PLANS_CLIENT_ID',
      'KIT_PLANS_CLIENT_SECRET',
    ];
    const named = rowNames(section(guide(), '3. The secrets'));
    expect(differences('3. The secrets', named, new Set([...given, ...kept]))).toEqual({
      heading: '3. The secrets',
      missing: [],
      extra: [],
      twice: [],
    });
    expect(named.filter((name) => given.includes(name))).toEqual(given);
  });

  it('has each heading that the deploy command, the definition and the notes point to', () => {
    const titles = new Set(headings(guide()));
    const sources = [
      'infra/src/prototype.ts',
      'infra/src/prototype-deploy.ts',
      'infra/src/cli.ts',
      'infra/railway/prototype.ts',
      'infra/QUESTIONS.md',
      'infra/runbook.md',
      'STATUS.md',
    ];
    // Such as `(the guide, "The Voice UI")` or `railway-prototype.md, "Moving the kit"`, which may run on
    // to the next line of a comment or of the settings file's template.
    const pointers = sources.flatMap((path) =>
      [
        ...readFileSync(join(ROOT, path), 'utf8').matchAll(
          /(?:the guide|railway-prototype\.md`?\)?),? "([^"]{1,80})"/g,
        ),
      ].map((match) => ({ path, heading: (match[1] ?? '').replace(/\s*\n\s*(?:\/\/|\*|#)?\s*/g, ' ') })),
    );
    expect(pointers.length).toBeGreaterThan(5);
    expect(pointers.filter((pointer) => !titles.has(pointer.heading))).toEqual([]);
  });

  it('links only to headings it has', () => {
    const text = guide();
    const anchors = new Set(headings(text).map(anchor));
    const links = [...text.matchAll(/\]\(#([^)]+)\)/g)].map((match) => match[1] ?? '');
    expect(links.length).toBeGreaterThan(5);
    expect(links.filter((link) => !anchors.has(link))).toEqual([]);
  });

  it('never mentions Vercel (Yuri, 13 December 2026)', () => {
    expect(guide()).not.toMatch(/vercel/i);
  });
});
