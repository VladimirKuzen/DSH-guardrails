import test from 'node:test';
import assert from 'node:assert/strict';

import { collectFacts, commandTarget, clipPath, displayPath, pathOperandCount, pathOperands } from '../lib/facts.js';

const env = {
  USERPROFILE: 'C:\\Users\\Tester',
  HOME: 'C:\\Users\\Tester',
  DSH_HOME: 'C:\\Users\\Tester\\.dsh',
  AGENTS_HOME: 'C:\\Users\\Tester\\.agents',
};

const FILES = new Set(['C:\\work\\a.txt']);
const DIRS = new Map([['C:\\work\\dist', 42]]);

const io = {
  statSync(path) {
    if (DIRS.has(path)) return { isDirectory: () => true };
    if (FILES.has(path)) return { isDirectory: () => false };
    const error = new Error('ENOENT');
    error.code = 'ENOENT';
    throw error;
  },
  readdirSync(path) {
    const size = DIRS.get(path);
    if (size === undefined) throw new Error('ENOENT');
    return Array.from({ length: size }, (_, index) => `f${index}`);
  },
};

const factsOf = (call, verdict = { rule: 'R2', mode: 'ask' }, options = {}) =>
  collectFacts(call, verdict, env, { io, roots: ['~/.dsh'], ...options });

test('facts: writing an existing file reports overwrite', () => {
  const facts = factsOf({ name: 'write', arguments: { file_path: 'C:\\work\\a.txt' } });
  assert.equal(facts.kind, 'overwrite');
  assert.equal(facts.exists, true);
  assert.equal(facts.count, 1);
  assert.equal(facts.reversible, 'no');
  assert.equal(facts.protectedHit, false);
});

test('facts: writing a new file reports create', () => {
  const facts = factsOf({ name: 'write', arguments: { file_path: 'C:\\work\\new.txt' } });
  assert.equal(facts.kind, 'create');  assert.equal(facts.exists, undefined);
  assert.equal(facts.count, undefined);
  assert.equal(facts.reversible, 'yes');
});

test('facts: recursive delete of a directory counts its entries', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'Remove-Item -LiteralPath "C:\\work\\dist" -Recurse -Force' },
  });
  assert.equal(facts.kind, 'delete');
  assert.equal(facts.target, 'C:\\work\\dist');
  assert.equal(facts.recursive, true);
  assert.equal(facts.count, 42);
  assert.equal(facts.reversible, 'no');
});

test('facts: move is reported as reversible', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'Move-Item "C:\\work\\a.txt" "C:\\work\\b.txt"' },
  });
  assert.equal(facts.kind, 'move');
  assert.equal(facts.reversible, 'yes');
});

test('facts: plugin_manager is classified as a plugin change', () => {
  const facts = factsOf({ name: 'plugin_manager', arguments: { action: 'list_plugins' } });
  assert.equal(facts.kind, 'plugin');
});

test('facts: an unrecognized command stays unknown', () => {
  const facts = factsOf({ name: 'pwsh', arguments: { command: 'Get-ChildItem C:\\work' } });
  assert.equal(facts.kind, 'unknown');
  assert.equal(facts.reversible, 'unknown');
});

test('facts: R3 carries the label and never the value', () => {
  const facts = factsOf(
    { name: 'pwsh', arguments: { command: 'echo sk-abcdefghijklmnopqrstuvwxyz' } },
    { rule: 'R3', mode: 'ask', label: 'ark' },
  );
  assert.equal(facts.kind, 'secret');
  assert.equal(facts.secretLabel, 'ark');
  assert.ok(!JSON.stringify(facts).includes('sk-abcdefghijklmnopqrstuvwxyz'));
});

test('facts: a target under a protected root is flagged', () => {
  const facts = factsOf(
    { name: 'write', arguments: { file_path: 'C:\\Users\\Tester\\.dsh\\AGENTS.md' } },
    { rule: 'R1', mode: 'ask' },
  );
  assert.equal(facts.protectedHit, true);
  assert.equal(facts.kind, 'create');
});

test('facts: a directory larger than the cap reports 500+', () => {
  const bigIo = {
    statSync: () => ({ isDirectory: () => true }),
    readdirSync: () => Array.from({ length: 600 }, (_, index) => `f${index}`),
  };
  const facts = collectFacts(
    { name: 'pwsh', arguments: { command: 'Remove-Item "C:\\big" -Recurse' } },
    { rule: 'R2', mode: 'ask' },
    env,
    { io: bigIo },
  );
  assert.equal(facts.count, '500+');
});

test('commandTarget: flag, quoted and bare forms', () => {
  assert.equal(commandTarget('Remove-Item -LiteralPath "C:\\work\\dist" -Recurse'), 'C:\\work\\dist');
  assert.equal(commandTarget('Remove-Item -Path C:\\work\\dist -Force'), 'C:\\work\\dist');
  assert.equal(commandTarget('Remove-Item "D:\\tmp\\x"'), 'D:\\tmp\\x');
  assert.equal(commandTarget('Get-Date'), '');
});

test('commandTarget: -Path inside Join-Path is not a flag', () => {
  assert.equal(commandTarget('Join-Path $env:TEMP "x.mjs"'), '');
});

test('facts: a multi-statement script targets its action statement only', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: "Join-Path $env:TEMP 'x.mjs'\nRemove-Item $tmp -Force" },
  });
  assert.equal(facts.kind, 'delete');
  assert.equal(facts.target, '');
  assert.equal(facts.lines, 2);
});

test('facts: New-Item -ItemType Directory reports a directory', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'New-Item -ItemType Directory -Path C:\\work\\d | Out-Null' },
  });
  assert.equal(facts.kind, 'create-dir');
  assert.equal(facts.target, 'C:\\work\\d');
});

test('commandTarget: a registry key is the target, not its /v switch', () => {
  assert.equal(
    commandTarget('reg add HKCU\\Software\\DeepSeekP16Probe /v Probe /t REG_SZ /d ok /f'),
    'HKCU\\Software\\DeepSeekP16Probe',
  );
  assert.equal(commandTarget('/v'), '');
});

test('commandTarget: unix paths are only recognized for bash', () => {
  assert.equal(commandTarget('/etc/passwd'), '');
  assert.equal(commandTarget('/etc/passwd', { unix: true }), '/etc/passwd');
  assert.equal(commandTarget('rm -rf /etc/x', { unix: true }), '/etc/x');
});

test('facts: reg add names its key and cannot prove reversibility', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'reg add HKCU\\Software\\DeepSeekP16Probe /v Probe /t REG_SZ /d ok /f' },
  });
  assert.equal(facts.kind, 'registry');
  assert.equal(facts.registryAction, 'add');
  assert.equal(facts.target, 'HKCU\\Software\\DeepSeekP16Probe');
  assert.equal(facts.reversible, 'unknown');
});

test('facts: reg delete is irreversible', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'reg delete HKCU\\Software\\DeepSeekP16Probe /f' },
  });
  assert.equal(facts.kind, 'registry');
  assert.equal(facts.registryAction, 'delete');
  assert.equal(facts.target, 'HKCU\\Software\\DeepSeekP16Probe');
  assert.equal(facts.reversible, 'no');
});

test('facts: a PowerShell provider write is a registry add', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'Set-ItemProperty -Path HKCU:\\Software\\X -Name Y -Value 1' },
  });
  assert.equal(facts.kind, 'registry');
  assert.equal(facts.registryAction, 'add');
  assert.equal(facts.target, 'HKCU:\\Software\\X');
});

test('facts: reg import shows the file and stays out of the wildcard path', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'reg import C:\\work\\p16.reg' },
  });
  assert.equal(facts.kind, 'registry');
  assert.equal(facts.registryAction, 'import');
  assert.equal(facts.target, 'C:\\work\\p16.reg');
  assert.equal(facts.wildcard, undefined);
});

test('facts: a wildcard provider path is flagged as a pattern', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'Remove-Item -Path HKCU:\\Software\\DeepSeekP16* -Recurse -Force' },
  });
  assert.equal(facts.kind, 'registry');
  assert.equal(facts.registryAction, 'delete');
  assert.equal(facts.wildcard, true);
});

test('facts: R1 shell reports the protected path, not the -Path flag', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'Set-Content -Path "$env:USERPROFILE\\.dsh\\AGENTS.md" -Value x' },
  }, { rule: 'R1', mode: 'ask' });
  assert.equal(facts.kind, 'protected');
  assert.equal(facts.target, 'C:\\Users\\Tester\\.dsh\\AGENTS.md');
  assert.equal(facts.protectedHit, true);
});

test('facts: a program under the protected root is not reported as the target', () => {
  // 2026-11-17: `& '…\.dsh\…\node.exe' x.mjs; Set-Content out.txt` was described as a write to
  // node.exe. A path in program position is executed, never written. The same holds when the path
  // reaches the call through a variable.
  const verdict = { rule: 'R1', mode: 'ask' };
  for (const command of [
    '& "$env:USERPROFILE\\.dsh\\dsh-runtimes\\node.exe" "C:\\work\\x.mjs"; Set-Content -LiteralPath "C:\\work\\out.txt" -Value x',
    '$node = "$env:USERPROFILE\\.dsh\\dsh-runtimes\\node.exe"\n& $node "C:\\work\\x.mjs"\nSet-Content -LiteralPath "C:\\work\\out.txt" -Value x',
  ]) {
    const facts = factsOf({ name: 'pwsh', arguments: { command } }, verdict);
    assert.notEqual(facts.kind, 'protected', command);
    assert.notEqual(facts.target, 'C:\\Users\\Tester\\.dsh\\dsh-runtimes\\node.exe', command);
  }
});

test('facts: the card describes the worst action, not the first one', () => {
  // A setup step that creates a directory must not hide the delete that follows.
  const facts = factsOf({
    name: 'pwsh',
    arguments: {
      command:
        'New-Item -ItemType Directory -Force -Path "C:\\work\\out" | Out-Null; Remove-Item -LiteralPath "C:\\work\\a.txt" -Force',
    },
  });
  assert.equal(facts.kind, 'delete');
  assert.equal(facts.target, 'C:\\work\\a.txt');
  assert.equal(facts.reversible, 'no');
});

test('facts: a variable target stays unnamed and says so', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'Remove-Item -LiteralPath "C:\\work\\$name" -Force' },
  });
  assert.equal(facts.kind, 'delete');
  assert.equal(facts.target, '');
  assert.equal(facts.dynamic, true);
});

test('facts: a resolved target is not marked dynamic', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'Remove-Item -LiteralPath "C:\\work\\a.txt" -Force' },
  });
  assert.equal(facts.target, 'C:\\work\\a.txt');
  assert.equal(facts.dynamic, undefined);
});

test('facts: a literal assigned to a variable earlier in the command is the target', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: "$target = 'C:\\work\\a.txt'\nRemove-Item -LiteralPath $target -Force" },
  });
  assert.equal(facts.kind, 'delete');
  assert.equal(facts.target, 'C:\\work\\a.txt');
  assert.equal(facts.dynamic, undefined);
});

test('facts: braced names and Join-Path assignments are followed', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: {
      command: "$p = Join-Path $env:USERPROFILE '.dsh\\x.txt'\nRemove-Item -LiteralPath ${p} -Force",
    },
  });
  assert.equal(facts.target, 'C:\\Users\\Tester\\.dsh\\x.txt');
  assert.equal(facts.dynamic, undefined);
  assert.equal(facts.protectedHit, true);
});

test('facts: an environment variable is not resolved from the command', () => {
  // `$env:TEMP` is not written in the command, so it stays unknown even though
  // the process has a TEMP value. Guessing here would let quiet cover a path the
  // card never showed.
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'Remove-Item -LiteralPath "$env:TEMP\\a.txt" -Force' },
  });
  assert.equal(facts.target, '');
  assert.equal(facts.dynamic, true);
});

test('displayPath and clipPath keep the value readable', () => {
  assert.equal(displayPath('$env:USERPROFILE\\.dsh\\x', env), 'C:\\Users\\Tester\\.dsh\\x');
  assert.equal(displayPath('~/.dsh/y', env), 'C:\\Users\\Tester\\.dsh\\y');
  // A variable the environment does not know stays visible instead of vanishing.
  assert.equal(displayPath('$env:UNKNOWN_VAR\\x', env), '$env:UNKNOWN_VAR\\x');
  assert.equal(displayPath('%UNKNOWN_VAR%\\x', env), '%UNKNOWN_VAR%\\x');
  // A known variable is expanded when present.
  assert.equal(displayPath('$env:TEMP\\x', { ...env, TEMP: 'C:\\Temp' }), 'C:\\Temp\\x');
  const long = 'C:\\' + 'a'.repeat(120);
  const clipped = clipPath(long);
  assert.ok(clipped.length <= 72);
  assert.ok(clipped.includes('…'));
});

// --- pathOperandCount: the command text proves how many paths it names ---------

test('pathOperandCount: a quoted comma list counts every element', () => {
  const text = 'Remove-Item -LiteralPath "D:\\My Documents\\a b\\q1.tmp","D:\\My Documents\\a b\\q2.tmp" -Force';
  assert.equal(pathOperandCount(text), 2);
});

test('pathOperandCount: one quoted path with spaces counts once', () => {
  assert.equal(pathOperandCount('Remove-Item -LiteralPath "D:\\My Documents\\a b\\q1.tmp" -Force'), 1);
});

test('pathOperandCount: positional quoted paths count without a flag', () => {
  assert.equal(pathOperandCount("Remove-Item 'C:\\work\\a.txt' -Force"), 1);
});

test('pathOperandCount: the next switch ends the operand list', () => {
  assert.equal(pathOperandCount("Move-Item -LiteralPath 'C:\\work\\a.txt' -Destination 'C:\\work\\dist'"), 1);
});

test('pathOperandCount: a bare comma list counts every element', () => {
  assert.equal(pathOperandCount('Remove-Item -Path a.txt,b.txt'), 2);
});

test('pathOperandCount: no path-like operand stays unknown', () => {
  assert.equal(pathOperandCount('Stop-Process -Name notepad'), 0);
});

test('facts: two named targets are reported even when the first exists', () => {
  const facts = factsOf({
    name: 'pwsh',
    arguments: { command: 'Remove-Item -LiteralPath "C:\\work\\a.txt","C:\\work\\missing.txt" -Force' },
  });
  assert.equal(facts.targetCount, 2);
  assert.equal(facts.count, 1);
});

// --- pathOperands: the list itself, not just its length ----------------------

test('pathOperands: a quoted comma list keeps every element whole', () => {
  const text = 'Remove-Item -LiteralPath "D:\\My Documents\\a b\\q1.tmp","D:\\My Documents\\a b\\q2.tmp" -Force';
  assert.deepEqual(pathOperands(text), ['D:\\My Documents\\a b\\q1.tmp', 'D:\\My Documents\\a b\\q2.tmp']);
});

test('pathOperands: a bare comma list keeps both items', () => {
  assert.deepEqual(pathOperands('Remove-Item -Path a.txt,b.txt'), ['a.txt', 'b.txt']);
});

test('pathOperands: a path with spaces stays one item', () => {
  assert.deepEqual(pathOperands('Remove-Item -LiteralPath "D:\\My Documents\\a b\\q1.tmp" -Force'), [
    'D:\\My Documents\\a b\\q1.tmp',
  ]);
});

test('facts: multi-target entries resolve relative operands against the cwd', () => {
  const facts = factsOf(
    { name: 'pwsh', arguments: { command: "Remove-Item -LiteralPath 'a.txt','C:\\work\\missing.txt' -Force" } },
    { rule: 'R2', mode: 'ask' },
    { cwd: 'C:\\work' },
  );
  assert.equal(facts.targetCount, 2);
  assert.deepEqual(facts.targets, [
    { path: 'C:\\work\\a.txt', exists: true, isDir: false },
    { path: 'C:\\work\\missing.txt', exists: undefined, isDir: undefined },
  ]);
});

test('facts: a single target carries no target list', () => {
  const facts = factsOf({ name: 'pwsh', arguments: { command: 'Remove-Item -LiteralPath "C:\\work\\a.txt" -Force' } });
  assert.equal(facts.targetCount, 1);
  assert.equal(facts.targets, undefined);
});

test('facts: a relative operand without a cwd cannot be resolved', () => {
  const facts = factsOf({ name: 'pwsh', arguments: { command: "Remove-Item -LiteralPath 'a.txt','b.txt' -Force" } });
  assert.equal(facts.targets[0].path, '');
  assert.equal(facts.targets[0].exists, undefined);
});
