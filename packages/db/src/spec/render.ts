// Renders the schema spec (tables.ts) as packages/db/SCHEMA.md, the document the integrator reviews
// and owner packages build their migrations from. `bun run spec:schema` in packages/db writes it;
// test/spec.test.ts fails while the file and the spec disagree.

import { DESIGN_TABLES, TABLES } from './tables.ts';
import { isNullable, type TableAccess, type TableSpec } from './types.ts';

const ACCESS: Readonly<Record<TableAccess, string>> = {
  org: 'Organization: `org_id` not null, forced row-level security (`voice_org_table`)',
  'org-or-platform': "Organization, or the operator's when `org_id` is null (`voice_org_table`)",
  platform: 'Platform only (`voice_platform_table`)',
  library: "The library's own schema",
};

function cell(text: string): string {
  return text.replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function table(spec: TableSpec): string {
  const lines = [
    `### \`${spec.name}\``,
    '',
    `Owner: **${spec.owner}** (\`${spec.package}\`). Design: ${spec.design}. Access: ${ACCESS[spec.access]}${spec.appendOnly ? ', append-only for `voice_app`' : ''}.`,
    '',
    spec.note,
  ];
  if (spec.columns.length > 0) {
    lines.push('', '| Column | Type | Null | Default | Note |', '| --- | --- | --- | --- | --- |');
    for (const column of spec.columns) {
      const type = isNullable(column) ? column.type.slice(0, -1) : column.type;
      lines.push(
        `| \`${column.name}\` | \`${type}\` | ${isNullable(column) ? 'yes' : 'no'} | ${column.default === undefined ? '' : `\`${cell(column.default)}\``} | ${cell(column.note)} |`,
      );
    }
  }
  if (spec.keys.length > 0) {
    lines.push('', 'Keys and constraints:', '', ...spec.keys.map((key) => `- \`${key}\``));
  }
  return lines.join('\n');
}

export function renderSchema(): string {
  const owners = [...new Set(TABLES.map((t) => t.owner))];
  const summary = TABLES.map(
    (t) => `| [\`${t.name}\`](#${t.name.replaceAll(/[^a-z0-9_]/g, '')}) | ${t.owner} | ${t.access} |`,
  );
  return [
    '# Schema spec',
    '',
    '<!-- Generated from packages/db/src/spec/tables.ts by `bun run spec:schema` in packages/db. Edit that file, not this one. -->',
    '',
    `Every table of design sections 8 and 14.7 (${DESIGN_TABLES.length} entries), the tables the merged contracts add, the tables owner packages added of their own (each note names the question that records why), and the migration runner's own table: its owner, who may read it, and every column (design 20.5 F2). F2 creates the shared tables in \`packages/db/migrations\`; every other table is created by its owner package, in its own \`migrations/\` folder, as written here. Column names the design doesn't give are proposals (\`packages/db/QUESTIONS.md\`), which the owner may settle with the integrator.`,
    '',
    'Conventions: IDs are text, made by `newId` in `@devresponse/voice-core` (`con_…`), and organizations keep the kit\'s IDs. Times are `timestamptz`. Money is integer minor units with its currency. Codes are text with a `CHECK`. A child references its parent on `(org_id, parent_id)`, so a row never points into another organization. Organization tables call `voice_org_table` in their migration, platform tables `voice_platform_table` (`packages/db/README.md`, "Row-level security").',
    '',
    `Owners: ${owners.join(', ')}.`,
    '',
    '| Table | Owner | Access |',
    '| --- | --- | --- |',
    ...summary,
    '',
    '## Tables',
    '',
    TABLES.map(table).join('\n\n'),
    '',
  ].join('\n');
}
