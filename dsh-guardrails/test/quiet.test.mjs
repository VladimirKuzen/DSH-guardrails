import test from 'node:test';
import assert from 'node:assert/strict';

import { decideQuiet } from '../lib/rules/quiet.js';

const CWD = 'D:\\work\\proj';
const CONFIG = {
  enabled: true,
  defaults: { paths: ['_scratch', 'build'], alwaysAsk: ['.git', '.', '..'] },
  workspaces: [{ root: CWD }],
};

const facts = (overrides = {}) => ({
  kind: 'delete',
  target: `${CWD}\\_scratch\\a.txt`,
  count: 1,
  ...overrides,
});

const decide = (overrides = {}) => decideQuiet({
  tool: 'pwsh',
  command: `Remove-Item '${CWD}\\_scratch\\a.txt' -Force`,
  facts: facts(),
  config: CONFIG,
  cwd: CWD,
  ...overrides,
});

test('a single temp file delete is quiet', () => {
  assert.deepEqual(decide(), { quiet: true, reason: 'eligible' });
});

test('-Force is allowed when there is one target and no recursion', () => {
  assert.equal(decide({ command: `Remove-Item '${CWD}\\_scratch\\a.txt' -Force` }).quiet, true);
});

test('-Recurse always asks', () => {
  const result = decide({ command: `Remove-Item '${CWD}\\_scratch\\a.txt' -Recurse` });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'recursive');
});

test('a wildcard target asks', () => {
  const result = decide({
    command: `Remove-Item '${CWD}\\_scratch\\*.txt'`,
    facts: facts({ target: `${CWD}\\_scratch\\*.txt` }),
  });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'wildcard');
});

test('an unresolved variable asks instead of guessing', () => {
  const result = decide({
    command: 'Remove-Item "$env:TEMP\\a.txt"',
    facts: facts({ target: '$env:TEMP\\a.txt' }),
  });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'unresolved');
});

test('a path under .git asks', () => {
  const result = decide({ facts: facts({ target: `${CWD}\\_scratch\\.git\\config` }) });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'always-ask');
});

test('the whitelisted directory itself asks', () => {
  const result = decide({ facts: facts({ target: `${CWD}\\_scratch` }) });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'always-ask');
});

test('a target outside the workspace asks', () => {
  const result = decide({ facts: facts({ target: 'D:\\other\\_scratch\\a.txt' }) });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'outside-cwd');
});

test('a path outside the quiet paths asks', () => {
  const result = decide({ facts: facts({ target: `${CWD}\\src\\a.txt` }) });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'outside-paths');
});

test('a nested path inside a quiet directory is still quiet', () => {
  assert.equal(decide({ facts: facts({ target: `${CWD}\\_scratch\\a\\b.txt` }) }).quiet, true);
});

test('a drive root as a workspace is a config error', () => {
  const result = decide({ config: { ...CONFIG, workspaces: [{ root: 'D:\\' }] } });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'config-invalid');
});

test('a path entry with ".." is a config error', () => {
  const result = decide({ config: { ...CONFIG, defaults: { paths: ['..'], alwaysAsk: [] } } });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'config-invalid');
});

test('a workspace with no quiet paths never matches', () => {
  const result = decide({ config: { enabled: true, workspaces: [{ root: CWD }] } });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'outside-paths');
});

test('a cwd outside every workspace asks', () => {
  const result = decide({ cwd: 'D:\\elsewhere' });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'outside-roots');
});

test('an unknown cwd asks (it can never be proven inside a workspace)', () => {
  for (const cwd of [null, undefined, '', '   ']) {
    const result = decide({ cwd });
    assert.equal(result.quiet, false, `cwd=${String(cwd)}`);
    assert.equal(result.reason, 'cwd-unknown');
  }
});

test('a target at the cwd itself asks', () => {
  const result = decide({ facts: facts({ target: CWD }) });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'outside-cwd');
});

test('a target in a sibling workspace asks even when that workspace is configured', () => {
  const config = {
    enabled: true,
    defaults: { paths: ['_scratch'], alwaysAsk: [] },
    workspaces: [{ root: CWD }, { root: 'D:\\work\\other' }],
  };
  const result = decide({ config, facts: facts({ target: 'D:\\work\\other\\_scratch\\a.txt' }) });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'outside-cwd');
});

test('a disabled workspace never goes quiet', () => {
  const config = {
    enabled: true,
    defaults: { paths: ['_scratch'], alwaysAsk: [] },
    workspaces: [{ root: CWD, enabled: false }],
  };
  assert.equal(decide({ config }).quiet, false);
  assert.equal(decide({ config }).reason, 'workspace-disabled');
});

test('per-workspace paths replace the defaults', () => {
  const config = {
    enabled: true,
    defaults: { paths: ['_scratch'], alwaysAsk: [] },
    workspaces: [{ root: CWD, paths: ['tmp'] }],
  };
  assert.equal(decide({ config }).reason, 'outside-paths');
  assert.equal(
    decide({ config, facts: facts({ target: `${CWD}\\tmp\\a.txt` }) }).quiet,
    true,
  );
});

test('per-workspace alwaysAsk replaces the defaults', () => {
  const config = {
    enabled: true,
    defaults: { paths: ['_scratch'], alwaysAsk: ['.git'] },
    workspaces: [{ root: CWD, alwaysAsk: [] }],
  };
  assert.equal(decide({ config, facts: facts({ target: `${CWD}\\_scratch\\.git\\config` }) }).quiet, true);
});

test('the legacy roots shape still decides', () => {
  const config = { enabled: true, roots: [CWD], paths: ['_scratch'], alwaysAsk: [] };
  assert.equal(decide({ config }).quiet, true);
  assert.equal(decide({ config, facts: facts({ target: `${CWD}\\src\\a.txt` }) }).reason, 'outside-paths');
});

test('a case difference in the configured root does not matter', () => {
  const config = { ...CONFIG, workspaces: [{ root: 'd:\\WORK\\proj' }] };
  assert.equal(decide({ config }).quiet, true);
});

test('a move counts as a single-target delete', () => {
  assert.equal(decide({ facts: facts({ kind: 'move' }) }).quiet, true);
});

test('more than one named target asks', () => {
  const result = decide({ facts: facts({ targetCount: 2 }) });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'multi-target');
});

test('an unknown target count asks', () => {
  const result = decide({ facts: facts({ count: undefined }) });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'multi-target');
});

test('multi-statement commands ask', () => {
  const result = decide({ command: `Remove-Item '${CWD}\\_scratch\\a.txt'; Get-Date` });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'multi-statement');
});

test('a non-shell tool is never quiet', () => {
  const result = decide({ tool: 'write' });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'tool');
});

test('quiet disabled means no change', () => {
  const result = decide({ config: { ...CONFIG, enabled: false } });
  assert.equal(result.quiet, false);
  assert.equal(result.reason, 'disabled');
});
