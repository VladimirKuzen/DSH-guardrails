import assert from 'node:assert/strict';
import test from 'node:test';

import {
  NOTIFY_BODY,
  NOTIFY_TITLE,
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
  const spawn = (command, args) => {
    calls.push([command, args]);
    return { unref() {}, on() {} };
  };
  return { spawn, calls };
}

function logger() {
  const warnings = [];
  return { warnings, warn: (message) => warnings.push(message) };
}

const soundCommand = '[System.Media.SystemSounds]::Exclamation.Play()';

test('does nothing when notifications are not enabled', () => {
  const { spawn, calls } = fakeSpawn();
  const { timer } = fakeTimer();
  const notifier = createNotifier({ readConfig: () => ({ enabled: false, sound: true }), spawn, timer });
  assert.equal(notifier.schedule('approval-1'), false);
  assert.equal(calls.length, 0);
  assert.equal(notifier.pendingCount(), 0);
});

test('a zero delay notifies immediately', () => {
  const { spawn, calls } = fakeSpawn();
  const { timer } = fakeTimer();
  const notifier = createNotifier({
    readConfig: () => ({ enabled: true, delaySeconds: 0, sound: true }),
    spawn,
    timer,
  });
  assert.equal(notifier.schedule('approval-1'), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'powershell.exe');
  assert.equal(calls[0][1].includes(soundCommand), true);
});

test('one request is never notified twice', () => {
  const { spawn, calls } = fakeSpawn();
  const { timer } = fakeTimer();
  const notifier = createNotifier({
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
  const notifier = createNotifier({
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
  const notifier = createNotifier({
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
  const notifier = createNotifier({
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
  const notifier = createNotifier({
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

test('settings fall back to 15 seconds when the delay is unusable', () => {
  assert.deepEqual(notificationSettings({ enabled: true, delaySeconds: 2.5 }), { delaySeconds: 15, sound: true, webhook: '' });
  assert.deepEqual(notificationSettings({ enabled: true, delaySeconds: 9999 }), { delaySeconds: 15, sound: true, webhook: '' });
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
