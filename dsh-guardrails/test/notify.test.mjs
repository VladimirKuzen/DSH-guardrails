import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  NOTIFY_BODY,
  NOTIFY_TITLE,
  SOUND_COMMAND,
  createNotifier,
  notificationSettings,
  notificationText,
} from '../lib/notify.js';
import { validatePolicy } from '../lib/policy/validate.js';

/** A timer that records instead of waiting, so a delay is observable. */
function fakeTimer() {
  const tasks = new Map();
  let sequence = 0;
  return {
    timer: {
      set(fn, ms) {
        const id = ++sequence;
        tasks.set(id, { fn, ms });
        return { id, unref() {} };
      },
      clear(handle) {
        tasks.delete(handle.id);
      },
    },
    /** Fire every task that is still pending, as if the delay had elapsed. */
    run() {
      for (const [id, task] of [...tasks]) {
        tasks.delete(id);
        task.fn();
      }
    },
    size: () => tasks.size,
  };
}

/** A spawn that records its arguments and never starts a process. */
function fakeSpawn() {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push([command, args, options]);
    return { unref() {}, on() {} };
  };
  return { spawn, calls };
}

/** A unique diagnostics file per test; the module appends to it. */
function logFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'notify.log');
}

function logger() {
  const warnings = [];
  return { warnings, warn: (message) => warnings.push(message) };
}

const soundCommand = SOUND_COMMAND;

/**
 * Most tests exercise the sound path, so no toast is ever attempted there;
 * the toast path has its own tests below, with a fake backend.
 */
function testNotifier(options) {
  return createNotifier({ toastReady: () => false, ...options });
}

test('does nothing when notifications are not enabled', () => {
  const { spawn, calls } = fakeSpawn();
  const { timer } = fakeTimer();
  const notifier = testNotifier({ readConfig: () => ({ enabled: false, sound: true }), spawn, timer });
  assert.equal(notifier.schedule('approval-1'), false);
  assert.equal(calls.length, 0);
  assert.equal(notifier.pendingCount(), 0);
});

test('a zero delay notifies immediately', () => {
  const { spawn, calls } = fakeSpawn();
  const { timer } = fakeTimer();
  const notifier = testNotifier({
    readConfig: () => ({ enabled: true, delaySeconds: 0, sound: true }),
    spawn,
    timer,
  });
  assert.equal(notifier.schedule('approval-1'), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'powershell.exe');
  assert.equal(calls[0][1].includes(soundCommand), true);
  // Detached PowerShell without a console exits before `Start-Sleep` runs.
  assert.notEqual(calls[0][2]?.detached, true);
});

test('the diagnostics file records what happened', (t) => {
  const path = logFile(t);
  const { spawn } = fakeSpawn();
  const { timer } = fakeTimer();
  const notifier = testNotifier({
    readConfig: () => ({ enabled: true, delaySeconds: 0, sound: true }),
    spawn,
    timer,
    logPath: path,
  });
  notifier.schedule('approval-7');
  notifier.cancel('approval-7');
  const text = readFileSync(path, 'utf8');
  assert.match(text, /scheduled request=approval-7 delay=0 toast=true sound=true/);
  assert.match(text, /fired toast=false sound=true webhook=false/);
  assert.match(text, /cancelled request=approval-7/);
});

test('one request is never notified twice', () => {
  const { spawn, calls } = fakeSpawn();
  const { timer } = fakeTimer();
  const notifier = testNotifier({
    readConfig: () => ({ enabled: true, delaySeconds: 0, sound: true }),
    spawn,
    timer,
  });
  notifier.schedule('approval-1');
  notifier.schedule('approval-1');
  assert.equal(calls.length, 1);
});

test('a card answered before the delay cancels the reminder', () => {
  const { spawn, calls } = fakeSpawn();
  const { timer, run, size } = fakeTimer();
  const notifier = testNotifier({
    readConfig: () => ({ enabled: true, delaySeconds: 15, sound: true }),
    spawn,
    timer,
  });
  notifier.schedule('approval-1');
  assert.equal(size(), 1);
  assert.equal(notifier.cancel('approval-1'), true);
  assert.equal(size(), 0);
  run();
  assert.equal(calls.length, 0);
  assert.equal(notifier.cancel('approval-1'), false);
});

test('the delay is honoured before anything fires', () => {
  const { spawn, calls } = fakeSpawn();
  const { timer, run } = fakeTimer();
  const notifier = testNotifier({
    readConfig: () => ({ enabled: true, delaySeconds: 15, sound: true }),
    spawn,
    timer,
  });
  notifier.schedule('approval-1');
  assert.equal(calls.length, 0);
  run();
  assert.equal(calls.length, 1);
});

test('the webhook carries only the two generic lines', async () => {
  const { spawn, calls } = fakeSpawn();
  const { timer } = fakeTimer();
  const posts = [];
  const notifier = testNotifier({
    readConfig: () => ({ enabled: true, delaySeconds: 0, sound: false, webhook: 'https://ntfy.example/topic' }),
    spawn,
    fetchImpl: (url, options) => {
      posts.push({ url, options });
      return Promise.resolve({ ok: true });
    },
    timer,
  });
  notifier.schedule('approval-1');
  assert.equal(calls.length, 0);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, 'https://ntfy.example/topic');
  assert.equal(posts[0].options.method, 'POST');
  assert.equal(posts[0].options.body, `${NOTIFY_TITLE}: ${NOTIFY_BODY}`);
});

test('a failing backend only warns', () => {
  const { timer } = fakeTimer();
  const messages = logger();
  const notifier = testNotifier({
    readConfig: () => ({ enabled: true, delaySeconds: 0, sound: true }),
    spawn: () => {
      throw new Error('spawn refused');
    },
    logger: messages,
    timer,
  });
  assert.doesNotThrow(() => notifier.schedule('approval-1'));
  assert.equal(messages.warnings.length, 1);
  assert.match(messages.warnings[0], /sound failed: spawn refused/);
});

test('a toast replaces the sound when the identity is registered', () => {
  const { spawn, calls } = fakeSpawn();
  const { timer } = fakeTimer();
  const toasts = [];
  const notifier = createNotifier({
    readConfig: () => ({ enabled: true, delaySeconds: 0, sound: true, toast: true }),
    toastReady: () => true,
    showToast: (options) => {
      toasts.push(options);
      return true;
    },
    spawn,
    timer,
  });
  notifier.schedule('approval-1');
  assert.equal(toasts.length, 1);
  // The toast brings its own sound; playing ours too would double it.
  assert.equal(calls.length, 0);
});

test('a failed toast falls back to the sound once', () => {
  const { spawn, calls } = fakeSpawn();
  const { timer } = fakeTimer();
  const notifier = createNotifier({
    readConfig: () => ({ enabled: true, delaySeconds: 0, sound: true, toast: true }),
    toastReady: () => true,
    showToast: (options) => {
      options.onFailure();
      return true;
    },
    spawn,
    timer,
  });
  notifier.schedule('approval-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].includes(soundCommand), true);
});

test('toast:false keeps the sound even when the identity exists', () => {
  const { spawn, calls } = fakeSpawn();
  const { timer } = fakeTimer();
  const toasts = [];
  const notifier = createNotifier({
    readConfig: () => ({ enabled: true, delaySeconds: 0, sound: true, toast: false }),
    toastReady: () => true,
    showToast: (options) => {
      toasts.push(options);
      return true;
    },
    spawn,
    timer,
  });
  notifier.schedule('approval-1');
  assert.equal(toasts.length, 0);
  assert.equal(calls.length, 1);
});

test('settings fall back to 15 seconds when the delay is unusable', () => {
  assert.deepEqual(notificationSettings({ enabled: true, delaySeconds: 2.5 }), { delaySeconds: 15, sound: true, toast: true, webhook: '' });
  assert.deepEqual(notificationSettings({ enabled: true, delaySeconds: 9999 }), { delaySeconds: 15, sound: true, toast: true, webhook: '' });
  assert.deepEqual(notificationSettings({ enabled: true, toast: false }), { delaySeconds: 15, sound: true, toast: false, webhook: '' });
  assert.equal(notificationSettings({ enabled: 'yes' }), null);
  assert.equal(notificationSettings(undefined), null);
});

test('the validator rejects a bad notify block', () => {
  const badDelay = validatePolicy({ version: 2, rules: { notify: { enabled: true, delaySeconds: -1 } } });
  assert.equal(badDelay.ok, false);
  assert.equal(badDelay.errors.some((error) => error.code === 'notify-shape'), true);

  const plainHttp = validatePolicy({ version: 2, rules: { notify: { enabled: true, webhook: 'http://ntfy.example/x' } } });
  assert.equal(plainHttp.ok, false);
  assert.equal(plainHttp.errors.some((error) => error.code === 'notify-shape'), true);

  const good = validatePolicy({ version: 2, rules: { notify: { enabled: true, delaySeconds: 10, webhook: 'https://ntfy.example/x' } } });
  assert.equal(good.ok, true, JSON.stringify(good.errors));
});

test('notificationText is exactly the two lines', () => {
  assert.equal(notificationText(), 'DSH: guardrails intercepted an operation; approve it in DSH');
});
