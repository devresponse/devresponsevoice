// The spec drift check (src/spec/drift.ts) on made-up columns: no database needed.

import { describe, expect, it } from '@devresponse/voice-testing';
import { compareSchema, type DatabaseColumn } from '../src/spec/drift.ts';
import { col, type TableSpec } from '../src/spec/types.ts';

const spec: TableSpec[] = [
  {
    name: 'widgets',
    owner: 'W9-TEST',
    package: 'packages/widgets',
    design: 'none',
    access: 'org',
    note: '',
    columns: [
      col('id', 'text', ''),
      col('size', 'int?', ''),
      col('tags', 'jsonb', '', { default: "'[]'" }),
      col('created_at', 'timestamptz', '', { default: 'now()' }),
    ],
    keys: [],
  },
  {
    name: 'gadgets',
    owner: 'W9-LATER',
    package: 'packages/gadgets',
    design: 'none',
    access: 'org',
    note: '',
    columns: [col('id', 'text', '')],
    keys: [],
  },
];

function column(name: string, type: string, nullable = false, fallback: string | null = null): DatabaseColumn {
  return { table: 'widgets', column: name, type, nullable, default: fallback };
}

const matching: DatabaseColumn[] = [
  column('id', 'text'),
  column('size', 'integer', true),
  column('tags', 'jsonb', false, "'[]'::jsonb"),
  column('created_at', 'timestamp with time zone', false, 'now()'),
];

describe('compareSchema', () => {
  it('finds nothing when the columns agree, reading casts off defaults and skipping tables not built yet', () => {
    expect(compareSchema(matching, spec)).toEqual([]);
  });

  it('names a table the spec lacks', () => {
    const extra: DatabaseColumn = { table: 'sprockets', column: 'id', type: 'text', nullable: false, default: null };
    expect(compareSchema([...matching, extra], spec)).toEqual(['sprockets: not in the spec (id text)']);
  });

  it('names a column the spec lacks, one it has that the database lacks, and a changed one', () => {
    const changed = [
      column('id', 'text'),
      column('size', 'integer'),
      column('created_at', 'timestamp with time zone', false, 'now()'),
      column('colour', 'text', true),
    ];
    expect(compareSchema(changed, spec)).toEqual([
      'widgets: the database has size integer',
      'widgets: the database has colour text null',
      'widgets: the spec has size integer null',
      "widgets: the spec has tags jsonb default '[]'",
    ]);
  });

  it('names a changed default', () => {
    const changed = [...matching];
    changed[2] = column('tags', 'jsonb', false, "'{}'::jsonb");
    expect(compareSchema(changed, spec)).toEqual([
      "widgets: the database has tags jsonb default '{}'",
      "widgets: the spec has tags jsonb default '[]'",
    ]);
  });

  it('names columns in another order', () => {
    const reordered = [matching[1], matching[0], matching[2], matching[3]].filter((c) => c !== undefined);
    expect(compareSchema(reordered, spec)).toEqual([
      'widgets: the database orders its columns size, id, tags, created_at',
    ]);
  });
});
