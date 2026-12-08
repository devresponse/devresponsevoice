// What a check prints: one line per finding, each a pass, a fail, a measurement or a note, and the
// same lines as JSON in the run's folder.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Verdict = 'PASS' | 'FAIL' | 'MEASURED' | 'NOTE' | 'MANUAL';
export interface Finding {
  verdict: Verdict;
  /** What was checked, in the words of design section 19. */
  item: string;
  detail: string;
}

export class Report {
  readonly check: string;
  readonly row: string;
  readonly findings: Finding[] = [];
  readonly #print: (line: string) => void;

  constructor(check: string, row: string, print: (line: string) => void = console.log) {
    this.check = check;
    this.row = row;
    this.#print = print;
  }

  add(verdict: Verdict, item: string, detail: string): void {
    this.findings.push({ verdict, item, detail });
    this.#print(`${verdict.padEnd(8)} ${item}: ${detail}`);
  }
  pass(item: string, detail: string): void {
    this.add('PASS', item, detail);
  }
  fail(item: string, detail: string): void {
    this.add('FAIL', item, detail);
  }
  measured(item: string, detail: string): void {
    this.add('MEASURED', item, detail);
  }
  note(item: string, detail: string): void {
    this.add('NOTE', item, detail);
  }
  /** Something only a person can see, such as what the phone displayed. */
  manual(item: string, detail: string): void {
    this.add('MANUAL', item, detail);
  }

  get failed(): boolean {
    return this.findings.some((f) => f.verdict === 'FAIL');
  }

  /**
   * Writes result.json. Each text is redacted before it becomes JSON: redacting the JSON afterwards
   * would miss a secret that holds a quote or a backslash, because JSON escapes those a second time.
   */
  save(dir: string, redact: (text: string) => string = (t) => t): void {
    const body = {
      check: redact(this.check),
      row: redact(this.row),
      findings: this.findings.map((f) => ({ verdict: f.verdict, item: redact(f.item), detail: redact(f.detail) })),
    };
    writeFileSync(join(dir, 'result.json'), `${JSON.stringify(body, null, 2)}\n`);
  }
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] as number;
  return sorted.length % 2 === 1 ? hi : ((sorted[mid - 1] as number) + hi) / 2;
}
