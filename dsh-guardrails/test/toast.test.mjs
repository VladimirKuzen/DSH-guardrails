import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  TOAST_AUMID,
  TOAST_BODY,
  TOAST_TITLE,
  showToast,
  toastArgs,
  toastAvailable,
  toastScript,
  toastShortcutPath,
  toastXml,
} from '../lib/toast.js';

/** A spawn that returns a child an emitter-style caller can drive. */
function fakeSpawn() {
  const calls = [];
  const handlers = new Map();
  const spawn = (command, args, options) => {
    calls.push([command, args, options]);
    return {
      pid: 4242,
      unref() {},
      on(event, handler) {
        handlers.set(event, handler);
      },
    };
  };
  return { spawn, calls, handlers };
}

test('the toast XML carries only the two generic lines', () => {
  const xml = toastXml('A & B', 'x < y');
  assert.match(xml, /<text>A &amp; B<\/text>/);
  assert.match(xml, /<text>x &lt; y<\/text>/);
  assert.match(xml, /ms-winsoundevent:Notification.Default/);
});

test('the script names the registered AppUserModelID', () => {
  assert.match(toastScript(toastXml(), TOAST_AUMID), new RegExp(`CreateToastNotifier\\('${TOAST_AUMID}'\\)`));
  assert.match(toastScript(), new RegExp(TOAST_TITLE));
});

test('the script travels as an encoded command, not a quoted argument', () => {
  const script = toastScript();
  const args = toastArgs(script);
  assert.equal(args.includes('-EncodedCommand'), true);
  assert.equal(args.includes('-Command'), false);
  const encoded = args[args.indexOf('-EncodedCommand') + 1];
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), script);
});

test('a successful toast does not fall back to the sound', () => {
  const { spawn, calls, handlers } = fakeSpawn();
  const failures = [];
  const record = [];
  const started = showToast({ spawn, onFailure: () => failures.push('sound'), record: (line) => record.push(line) });
  assert.equal(started, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'powershell.exe');
  handlers.get('exit')(0);
  assert.deepEqual(failures, []);
  assert.match(record.join('\n'), /toast exit code=0/);
});

test('a toast that exits non-zero runs the fallback once', () => {
  const { spawn, handlers } = fakeSpawn();
  const failures = [];
  showToast({ spawn, onFailure: () => failures.push('sound') });
  handlers.get('exit')(1);
  assert.deepEqual(failures, ['sound']);
});

test('a blocked spawn runs the fallback and reports false', () => {
  const failures = [];
  const started = showToast({
    spawn: () => {
      throw new Error('spawn refused');
    },
    onFailure: () => failures.push('sound'),
  });
  assert.equal(started, false);
  assert.deepEqual(failures, ['sound']);
});

test('the shortcut path is the Start Menu of the current user', () => {
  const path = toastShortcutPath({ APPDATA: 'C:\\Users\\x\\AppData\\Roaming' });
  assert.equal(path, join('C:\\Users\\x\\AppData\\Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'DSH Guardrails.lnk'));
});

test('availability follows the shortcut file', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-toast-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { APPDATA: root };
  assert.equal(toastAvailable({ env, platform: 'win32' }), false);
  assert.equal(toastAvailable({ env, platform: 'linux' }), false);
  mkdirSync(join(root, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), { recursive: true });
  writeFileSync(toastShortcutPath(env), 'stub');
  assert.equal(toastAvailable({ env, platform: 'win32' }), true);
});
