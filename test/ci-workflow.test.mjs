// Nativo cercato: GitHub Actions workflow syntax (continue-on-error, fail-fast) e vitest — manca: test del gate matrix macOS/Ubuntu/Windows.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const workflow = readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');

function testJob(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^  test:\s*$/.test(line));
  if (start < 0) return '';
  const end = lines.findIndex((line, index) => index > start && /^\S/.test(line));
  return lines.slice(start, end < 0 ? lines.length : end).join('\n');
}

function hasMacosOnlyGate(text) {
  const job = testJob(text);
  const gate = job.match(/^    continue-on-error:\s*(.+?)\s*$/m)?.[1] ?? '';
  return /^\$\{\{\s*matrix\.os\s*==\s*'macos-latest'\s*\}\}$/.test(gate)
    && /^      fail-fast:\s*false\s*$/m.test(job);
}

it('keeps Ubuntu/Windows blocking while the macOS runner jobs are non-blocking (CC #3583)', () => {
  expect(hasMacosOnlyGate(workflow)).toBe(true);
});

it('rejects a workflow that makes every matrix job non-blocking or gates Ubuntu', () => {
  expect(hasMacosOnlyGate('jobs:\n  test:\n    continue-on-error: true\n')).toBe(false);
  expect(hasMacosOnlyGate("jobs:\n  test:\n    continue-on-error: ${{ matrix.os == 'ubuntu-latest' }}\n")).toBe(false);
  expect(hasMacosOnlyGate("jobs:\n  test:\n    continue-on-error: ${{ matrix.os == 'macos-latest' }}\n")).toBe(false);
});
