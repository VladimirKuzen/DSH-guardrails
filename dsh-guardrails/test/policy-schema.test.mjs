import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SCHEMA,
  SUPPORTED_VERSION,
  describeErrors,
  errorSignature,
  validatePolicy,
} from '../lib/policy/validate.js';

/** The policy on disk today, minus the keys a user is free to leave out. */
const TODAY = {
  version: 1,
  enabled: true,
  auditDir: '~/.dsh/guardrails/audit',
  rules: {
    protectDshHome: { mode: 'ask', roots: ['~/.dsh', '~/.agents'] },
    destructive: {
      mode: 'ask',
      patterns: [],
    },
    quiet: {
      enabled: true,
      roots: ['D:\\work\\guardrails'],
      paths: ['_scratch', 'build'],
      alwaysAsk: ['.git'],
    },
    secrets: { mode: 'ask', patterns: [] },
  },
};

/** Every default the merge can produce, before a user touches anything. */
const DEFAULTS_SHAPED = {
  enabled: true,
  audit: { format: 'v2', maxPayloadBytes: 64 * 1024 },
  rules: {
    protectDshHome: { mode: 'ask', roots: ['~/.dsh', '~/.agents'], alwaysAskTools: ['plugin_manager'] },
    critical: { mode: 'deny', patterns: [], failClosed: true },
    destructive: { mode: 'ask', patterns: [] },
    secrets: { mode: 'ask', patterns: [] },
    selfProtect: { mode: 'ask', paths: [] },
  },
};

const entry = () => ({
  id: 'a1',
  tool: ['pwsh'],
  mode: 'observe',
  when: { commandMatches: '^rm ' },
});

test('schema: the document itself keeps the strict shape', () => {
  assert.equal(SCHEMA.additionalProperties, false);
  assert.equal(SUPPORTED_VERSION, 2);
});

test('schema: a version 2 policy with entries, allow and observe passes', () => {
  const report = validatePolicy({
    version: 2,
    enabled: true,
    rules: {
      protectDshHome: { mode: 'observe' },
      critical: { mode: 'deny', failClosed: true },
      destructive: { mode: 'allow' },
      secrets: { mode: 'observe' },
      selfProtect: { mode: 'ask', paths: [] },
    },
    entries: [
      { id: 'no-prod-delete', tool: ['pwsh'], mode: 'deny', when: { cwdUnder: ['D:\\work\\prod'] } },
      { id: 'allow-build', tool: ['pwsh'], mode: 'allow', when: { commandMatches: '^\\s*npm run build\\b' } },
    ],
  });
  assert.equal(report.ok, true, describeErrors(report.errors));
});

test('schema: empty, minimal, todays and defaults-shaped policies pass', () => {
  for (const policy of [{}, { version: 1 }, TODAY, DEFAULTS_SHAPED]) {
    const report = validatePolicy(policy);
    assert.equal(report.ok, true, `expected valid: ${JSON.stringify(policy)} -> ${describeErrors(report.errors)}`);
  }
});

test('schema: a full policy with quiet and self-protect passes', () => {
  const report = validatePolicy({
    ...TODAY,
    audit: { format: 'v2', maxPayloadBytes: 4096 },
    rules: {
      ...TODAY.rules,
      critical: { mode: 'ask', patterns: [], failClosed: false },
      selfProtect: { mode: 'deny', paths: ['D:\\work\\vendor\\dsh-guardrails'] },
    },
  });
  assert.equal(report.ok, true, describeErrors(report.errors));
});

test('schema: self-protect may observe during development, under version 2 only', () => {
  const observing = { version: 2, enabled: true, rules: { selfProtect: { mode: 'observe', paths: [] } } };
  assert.equal(validatePolicy(observing).ok, true, describeErrors(validatePolicy(observing).errors));
  const v1 = validatePolicy({ version: 1, rules: { selfProtect: { mode: 'observe', paths: [] } } });
  assert.equal(v1.ok, false);
  assert.ok(v1.errors.some((error) => error.code === 'observe-requires-v2'), describeErrors(v1.errors));
});

test('schema: quiet moved out of the destructive block is accepted', () => {
  const moved = {
    version: 2,
    enabled: true,
    rules: {
      destructive: { mode: 'ask' },
      quiet: {
        enabled: true,
        roots: ['D:\\work\\guardrails'],
        paths: ['_scratch', 'build'],
        alwaysAsk: ['.git'],
      },
    },
  };
  const report = validatePolicy(moved);
  assert.equal(report.ok, true, describeErrors(report.errors));
});

test('schema: quiet with per-workspace paths is accepted', () => {
  const report = validatePolicy({
    version: 2,
    enabled: true,
    rules: {
      destructive: { mode: 'ask' },
      quiet: {
        enabled: true,
        defaults: { paths: ['_scratch'], alwaysAsk: ['.git', '.', '..'] },
        workspaces: [
          { root: 'D:\\work\\guardrails', paths: ['_scratch', 'build'] },
          { root: 'D:\\work\\price', enabled: false },
        ],
      },
    },
  });
  assert.equal(report.ok, true, describeErrors(report.errors));
});

test('schema: per-workspace maxTargets is accepted', () => {
  const report = validatePolicy({
    version: 2,
    enabled: true,
    rules: {
      quiet: {
        enabled: true,
        defaults: { paths: ['_scratch'], maxTargets: 5 },
        workspaces: [
          { root: 'D:\\work\\guardrails', maxTargets: 12 },
          { root: 'D:\\work\\price', maxTargets: 1 },
        ],
      },
    },
  });
  assert.equal(report.ok, true, describeErrors(report.errors));
});

test('schema: a maxTargets of zero or above the ceiling is rejected', () => {
  for (const [value, path] of [
    [0, 'rules.quiet.workspaces[0].maxTargets'],
    [21, 'rules.quiet.workspaces[0].maxTargets'],
    [0, 'rules.quiet.defaults.maxTargets'],
  ]) {
    const policy = value === 0 && path.includes('defaults')
      ? { version: 2, rules: { quiet: { enabled: true, defaults: { paths: ['_scratch'], maxTargets: value }, workspaces: [{ root: 'D:\\work\\a' }] } } }
      : { version: 2, rules: { quiet: { enabled: true, workspaces: [{ root: 'D:\\work\\a', maxTargets: value }] } } };
    const report = validatePolicy(policy);
    assert.equal(report.ok, false, `maxTargets=${value} should fail`);
    assert.ok(report.errors.some((error) => error.path === path), describeErrors(report.errors));
  }
});

test('schema: known-bad samples are rejected at the offending path', () => {
  const samples = [
    ['unknown top-level key', { extra: true }, 'extra', 'unknown-key'],
    ['typo inside rules', { rules: { destructiv: { mode: 'ask' } } }, 'rules.destructiv', 'unknown-key'],
    [
      'typo inside workspaceQuiet',
      { rules: { destructive: { workspaceQuiet: { enabled: true, alwaysAskk: [] } } } },
      'rules.destructive.workspaceQuiet.alwaysAskk',
      'unknown-key',
    ],
    [
      'typo inside rules.quiet',
      { version: 2, rules: { quiet: { enabled: true, alwaysAskk: [] } } },
      'rules.quiet.alwaysAskk',
      'unknown-key',
    ],
    [
      'both quiet locations',
      {
        version: 2,
        rules: { quiet: { enabled: true }, destructive: { mode: 'ask', workspaceQuiet: { enabled: true } } },
      },
      'rules.destructive.workspaceQuiet',
      'quiet-legacy-key',
    ],
    [
      'quiet enabled without a workspace',
      { version: 2, rules: { quiet: { enabled: true } } },
      'rules.quiet',
      'quiet-workspace-shape',
    ],
    [
      'quiet enabled with an empty workspace list',
      { version: 2, rules: { quiet: { enabled: true, workspaces: [] } } },
      'rules.quiet',
      'quiet-workspace-shape',
    ],
    [
      'quiet workspaces and legacy roots together',
      {
        version: 2,
        rules: { quiet: { enabled: true, roots: ['D:\\work\\a'], workspaces: [{ root: 'D:\\work\\b' }] } },
      },
      'rules.quiet.workspaces',
      'quiet-roots-paths-conflict',
    ],
    [
      'quiet workspace root is a drive root',
      { version: 2, rules: { quiet: { enabled: true, workspaces: [{ root: 'D:\\' }] } } },
      'rules.quiet.workspaces[0].root',
      'quiet-workspace-shape',
    ],
    [
      'quiet workspace paths must be one segment',
      { version: 2, rules: { quiet: { enabled: true, workspaces: [{ root: 'D:\\work\\a', paths: ['_scratch/build'] }] } } },
      'rules.quiet.workspaces[0].paths[0]',
      'quiet-workspace-shape',
    ],
    [
      'quiet workspace roots must not repeat',
      {
        version: 2,
        rules: {
          quiet: {
            enabled: true,
            workspaces: [{ root: 'D:\\work\\a' }, { root: 'd:/WORK/a/' }],
          },
        },
      },
      'rules.quiet.workspaces[1].root',
      'quiet-workspace-shape',
    ],
    [
      'quiet legacy root must be a drive path',
      { version: 2, rules: { quiet: { enabled: true, roots: ['~/.dsh'] } } },
      'rules.quiet.roots[0]',
      'quiet-workspace-shape',
    ],
    [
      'quiet legacy roots must not be empty',
      { version: 2, rules: { quiet: { enabled: true, roots: [] } } },
      'rules.quiet.roots',
      'quiet-workspace-shape',
    ],
    ['allow under version 1', { version: 1, rules: { destructive: { mode: 'allow' } } }, 'rules.destructive.mode', 'allow-requires-v2'],    ['observe under version 1', { version: 1, rules: { destructive: { mode: 'observe' } } }, 'rules.destructive.mode', 'observe-requires-v2'],
    ['version 3', { version: 3 }, 'version', 'unsupported-version'],
    ['self-protect off', { rules: { selfProtect: { mode: 'off' } } }, 'rules.selfProtect.mode', 'enum'],
    ['self-protect allow', { rules: { selfProtect: { mode: 'allow' } } }, 'rules.selfProtect.mode', 'enum'],
    ['self-protect without mode', { rules: { selfProtect: { paths: [] } } }, 'rules.selfProtect.mode', 'required'],
    ['critical observe', { rules: { critical: { mode: 'observe' } } }, 'rules.critical.mode', 'critical-mode-invalid'],
    ['critical allow', { version: 2, rules: { critical: { mode: 'allow' } } }, 'rules.critical.mode', 'critical-mode-invalid'],
    ['patterns must be an array', { rules: { destructive: { patterns: 'rm' } } }, 'rules.destructive.patterns', 'type'],
    ['audit format unknown', { audit: { format: 'v3' } }, 'audit.format', 'enum'],
    ['maxPayloadBytes zero', { audit: { maxPayloadBytes: 0 } }, 'audit.maxPayloadBytes', 'minimum'],
    ['roots entry not a string', { rules: { protectDshHome: { roots: [42] } } }, 'rules.protectDshHome.roots[0]', 'type'],
    ['null rule slice', { rules: { protectDshHome: null } }, 'rules.protectDshHome', 'type'],
    ['entries require engine v2', { entries: [entry()] }, 'entries[0]', 'entries-require-v2'],
    [
      'allow entry without narrowing',
      { entries: [{ id: 'a1', tool: ['pwsh'], mode: 'allow' }] },
      'entries[0].when',
      'allow-needs-narrowing',
    ],
    [
      'entry with a relative path',
      { entries: [{ id: 'a1', tool: ['pwsh'], mode: 'ask', when: { cwdUnder: ['work'] } }] },
      'entries[0].when.cwdUnder[0]',
      'path-shape',
    ],
    [
      'entry with a dot-dot path',
      { entries: [{ id: 'a1', tool: ['pwsh'], mode: 'ask', when: { cwdUnder: ['D:\\work\\..\\other'] } }] },
      'entries[0].when.cwdUnder[0]',
      'path-shape',
    ],
    [
      'commandMatches unanchored',
      { entries: [{ id: 'a1', tool: ['pwsh'], mode: 'ask', when: { commandMatches: 'rm ' } }] },
      'entries[0].when.commandMatches',
      'command-matches-unanchored',
    ],
    [
      'commandMatches does not compile',
      { entries: [{ id: 'a1', tool: ['pwsh'], mode: 'ask', when: { commandMatches: '^a(' } }] },
      'entries[0].when.commandMatches',
      'command-matches-invalid',
    ],
    ['duplicate entry id', { entries: [entry(), entry()] }, 'entries[1].id', 'duplicate-id'],
    ['entry id shape', { entries: [{ id: 'A_1', tool: ['pwsh'], mode: 'ask' }] }, 'entries[0].id', 'pattern'],
    [
      'self-protect extra path relative',
      { rules: { selfProtect: { mode: 'ask', paths: ['vendor\\dsh-guardrails'] } } },
      'rules.selfProtect.paths[0]',
      'path-shape',
    ],
    [
      'self-protect extra path escapes',
      { rules: { selfProtect: { mode: 'ask', paths: ['D:\\work\\..\\vendor'] } } },
      'rules.selfProtect.paths[0]',
      'path-shape',
    ],
  ];

  for (const [label, sample, path, code] of samples) {
    const report = validatePolicy(sample);
    assert.equal(report.ok, false, `expected rejection: ${label}`);
    const hit = report.errors.find((error) => error.path === path && error.code === code);
    assert.ok(hit !== undefined, `${label}: no ${code} at ${path}, got ${describeErrors(report.errors)}`);
  }
});

test('schema: a rejected policy never produces an empty explanation', () => {
  const report = validatePolicy({ rules: { nope: {} } });
  assert.equal(report.ok, false);
  const text = describeErrors(report.errors);
  assert.match(text, /rules\.nope/);
  assert.match(text, /unknown key/);
});

test('schema: describeErrors caps the shown problems and counts the rest', () => {
  const errors = Array.from({ length: 5 }, (_, index) => ({
    path: `rules.x${index}`,
    code: 'unknown-key',
    message: 'unknown key "x"',
  }));
  const text = describeErrors(errors);
  assert.match(text, /rules\.x0/);
  assert.match(text, /\+2 more/);
  assert.doesNotMatch(text, /rules\.x4/);
});

test('schema: the dedupe signature is stable and problem-specific', () => {
  const a = validatePolicy({ extra: true }).errors;
  const b = validatePolicy({ more: true }).errors;
  assert.equal(errorSignature(a), errorSignature(a));
  assert.notEqual(errorSignature(a), errorSignature(b));
  assert.equal(errorSignature([]), '');
});
