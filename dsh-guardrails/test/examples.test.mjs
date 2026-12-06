import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

import { validatePolicy } from '../lib/policy/validate.js';

const here = dirname(fileURLToPath(import.meta.url));
const examples = join(here, '..', 'examples', 'policy');
const names = readdirSync(examples).filter((name) => name.endsWith('.json')).sort();

const load = (name) => JSON.parse(readFileSync(join(examples, name), 'utf8'));

test('examples: every template parses and passes the policy validator', () => {
  assert.deepEqual(names, ['full.json', 'minimal.json']);
  for (const name of names) {
    const policy = load(name);
    const result = validatePolicy(policy);
    assert.equal(result.ok, true, `${name}: ${result.errors.map((e) => `${e.code} at ${e.path}`).join(', ')}`);
  }
});

test('examples: the editor hint points at a file that exists', () => {
  for (const name of names) {
    const { $schema: pointer } = load(name);
    assert.equal(typeof pointer, 'string', `${name} has no $schema`);
    const target = resolve(examples, pointer);
    assert.equal(existsSync(target), true, `${name} points at ${target}`);
    assert.equal(target, resolve(here, '..', 'policy.schema.json'));
  }
});

test('examples: the smallest file is version 2 and carries no entries', () => {
  const minimal = load('minimal.json');
  assert.equal(minimal.version, 2);
  assert.equal(minimal.entries, undefined);
  assert.equal(minimal.rules.quiet, undefined);
});

test('examples: the full file shows both 1.5.3 quiet and 1.5.4 notify', () => {
  const full = load('full.json');
  assert.equal(full.rules.quiet.enabled, true);
  assert.ok(full.rules.quiet.workspaces.length >= 2, 'the full template shows more than one workspace');
  assert.equal(typeof full.rules.notify.enabled, 'boolean');
  assert.equal(typeof full.rules.notify.delaySeconds, 'number');
});

test('examples: the full file keeps an observe entry and a deny over a relaxed band', () => {
  const full = load('full.json');
  assert.ok(full.entries.some((entry) => entry.mode === 'observe'), 'one entry observes something first');
  assert.ok(full.entries.some((entry) => entry.mode === 'deny'), 'the whitelist inversion keeps a dangerous command denied');
});
