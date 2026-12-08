import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import { median, Report } from '../src/report.ts';

describe('Report', () => {
  it('prints one line per finding as it is added, and keeps them in order', () => {
    const lines: string[] = [];
    const report = new Report('out-a', 'GPT-Live outbound', (line) => lines.push(line));
    report.pass('caller ID', 'the callee saw it');
    report.measured('codec', 'PCMU');
    report.note('ringing', 'not billed');
    report.manual('display', 'look at the phone');
    expect(report.failed).toBe(false);
    report.fail('transport.failed codes', '502 from the vendor');
    expect(report.failed).toBe(true);
    // MANUAL is something only a person can check; it is not a failure.
    expect(report.findings.map((f) => f.verdict)).toEqual(['PASS', 'MEASURED', 'NOTE', 'MANUAL', 'FAIL']);
    expect(lines).toEqual([
      'PASS     caller ID: the callee saw it',
      'MEASURED codec: PCMU',
      'NOTE     ringing: not billed',
      'MANUAL   display: look at the phone',
      'FAIL     transport.failed codes: 502 from the vendor',
    ]);
  });

  it('saves the findings as JSON, through the redaction it is given', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phase0-report-'));
    const report = new Report('doctor', 'row', () => {});
    report.pass('item "quoted"', 'saw the-secret-value\non two lines');
    report.save(dir, (text) => text.split('the-secret-value').join('<gone>'));
    const raw = readFileSync(join(dir, 'result.json'), 'utf8');
    expect(raw).not.toContain('the-secret-value');
    expect(raw.endsWith('\n')).toBe(true);
    expect(JSON.parse(raw)).toEqual({
      check: 'doctor',
      row: 'row',
      findings: [{ verdict: 'PASS', item: 'item "quoted"', detail: 'saw <gone>\non two lines' }],
    });
  });

  it('redacts each text before it becomes JSON, so a secret with a quote or a backslash is still found', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phase0-report-'));
    const secret = 'Tr"unk\\Passw0rd12';
    const report = new Report('out-a', 'row', () => {});
    // A vendor error that quotes the password as JSON: escaped once here, and again by result.json.
    report.fail(`item ${secret}`, `vendor said ${JSON.stringify({ password: secret })}`);
    const escaped = JSON.stringify(secret).slice(1, -1);
    report.save(dir, (text) => text.split(escaped).join('<gone>').split(secret).join('<gone>'));
    const raw = readFileSync(join(dir, 'result.json'), 'utf8');
    expect(raw).not.toContain('Passw0rd12');
    expect(JSON.parse(raw).findings).toEqual([
      { verdict: 'FAIL', item: 'item <gone>', detail: 'vendor said {"password":"<gone>"}' },
    ]);
  });

  it('saves a report with no findings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phase0-report-'));
    new Report('empty', 'row', () => {}).save(dir);
    expect(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')).findings).toEqual([]);
  });
});

describe('median', () => {
  it('is null for nothing, the middle of an odd count, the mean of the middle two of an even count', () => {
    expect(median([])).toBeNull();
    expect(median([5])).toBe(5);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([10, 9, 100, 1])).toBe(9.5);
  });

  it('sorts numbers as numbers and leaves its input alone', () => {
    const values = [100, 9, 20];
    expect(median(values)).toBe(20);
    expect(values).toEqual([100, 9, 20]);
    expect(median([-1, -10, -5])).toBe(-5);
  });
});
