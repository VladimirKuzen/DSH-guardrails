/**
 * System notification for a waiting approval card.
 *
 * The card itself lives in DSH. This module only says "something is waiting":
 * the payload names the plugin and nothing else, so no command text, path or
 * secret can reach a notification and redaction is never needed.
 *
 * Nothing here may disturb the tool chain: every backend runs behind try/catch,
 * timers are unref'd, and failures only reach the logger.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { showToast, toastAvailable } from './toast.js';

/** Line 1 of every notification; the sender is the plugin, not the session. */
export const NOTIFY_TITLE = 'DSH';

/** Line 2 keeps the card's contents in DSH; the user opens it to see details. */
export const NOTIFY_BODY = 'guardrails intercepted an operation; approve it in DSH';

export const DEFAULT_DELAY_SECONDS = 15;
export const MAX_DELAY_SECONDS = 3600;

/** Logs beyond this size are restarted, so a long-lived session cannot grow one forever. */
const MAX_LOG_BYTES = 64 * 1024;

/**
 * A short system sound needs no package identity, unlike a Windows toast.
 *
 * `Start-Sleep` is part of the trick: `Play()` returns as soon as playback is
 * queued, and a process that exits at once can take the queued sound with it.
 *
 * The process must NOT be spawned detached: a detached PowerShell with no
 * console was measured to exit after ~100 ms, before `Start-Sleep` runs.
 */
export const SOUND_COMMAND = '[System.Media.SystemSounds]::Exclamation.Play(); Start-Sleep -Milliseconds 900';

/** The whole payload, in the order a person reads it. */
export function notificationText() {
  return `${NOTIFY_TITLE}: ${NOTIFY_BODY}`;
}

/**
 * Normalize `rules.notify` into what the notifier needs.
 * @param {unknown} config the policy block as written, not merged.
 * @returns {{delaySeconds: number, sound: boolean, toast: boolean, webhook: string}|null}
 *   null when the block is missing, malformed, or `enabled` is not true.
 */
export function notificationSettings(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return null;
  if (config.enabled !== true) return null;
  const delay = Number.isInteger(config.delaySeconds)
    && config.delaySeconds >= 0
    && config.delaySeconds <= MAX_DELAY_SECONDS
    ? config.delaySeconds
    : DEFAULT_DELAY_SECONDS;
  const webhook = typeof config.webhook === 'string' && config.webhook !== '' ? config.webhook : '';
  return { delaySeconds: delay, sound: config.sound !== false, toast: config.toast !== false, webhook };
}

/**
 * One notifier per process: `schedule`/`cancel` key off the approval request id.
 *
 * All effects are injected so tests never play a sound or touch the network.
 * @param {object} [deps]
 * @param {() => unknown} [deps.readConfig] re-read per event, so a hot policy edit applies
 * @param {{warn?: (message: string) => void}} [deps.logger]
 * @param {string} [deps.logPath] append-only diagnostics file (empty disables it)
 * @param {Function} [deps.spawn]
 * @param {Function} [deps.fetchImpl]
 * @param {string} [deps.platform]
 * @param {{set: Function, clear: Function}} [deps.timer]
 * @param {() => boolean} [deps.toastReady] whether a toast can be attempted
 * @param {Function} [deps.showToast] the toast backend, injectable for tests
 */
export function createNotifier({
  readConfig,
  logger,
  logPath = '',
  spawn = nodeSpawn,
  fetchImpl = globalThis.fetch,
  platform = process.platform,
  timer = { set: setTimeout, clear: clearTimeout },
  toastReady = () => toastAvailable(),
  showToast: showToastImpl = showToast,
} = {}) {
  const waiting = new Map();
  const warn = (message) => {
    try {
      logger?.warn?.(`guardrails: notify ${message}`);
    } catch {
      // Logging must never break the caller
    }
  };

  // Notifications can fail silently by nature (no audio device, blocked child),
  // so the feature keeps its own small trace next to the audit log.
  const record = (line) => {
    if (typeof logPath !== 'string' || logPath === '') return;
    try {
      try {
        if (statSync(logPath).size > MAX_LOG_BYTES) writeFileSync(logPath, '');
      } catch {
        // Missing file: the append below creates it
      }
      appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // Diagnostics must never break the caller
    }
  };

  const playSound = () => {
    if (platform !== 'win32') return;
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SOUND_COMMAND], {
        windowsHide: true,
        stdio: 'ignore',
      });
      record(`sound spawned pid=${child?.pid ?? '?'}`);
      if (typeof child?.on === 'function') {
        child.on('error', (error) => {
          record(`sound failed: ${error?.message ?? error}`);
          warn(`sound failed: ${error?.message ?? error}`);
        });
        child.on('exit', (code, signal) => record(`sound exit code=${code ?? 'null'} signal=${signal ?? 'null'}`));
      }
      if (typeof child?.unref === 'function') child.unref();
    } catch (error) {
      record(`sound failed: ${error?.message ?? error}`);
      warn(`sound failed: ${error?.message ?? error}`);
    }
  };

  const post = (webhook) => {
    if (typeof fetchImpl !== 'function') {
      warn('webhook skipped: no fetch available');
      return;
    }
    try {
      const request = fetchImpl(webhook, {
        method: 'POST',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: notificationText(),
        signal: typeof AbortSignal === 'undefined' ? undefined : AbortSignal.timeout(5_000),
      });
      if (typeof request?.catch === 'function') {
        request.catch((error) => {
          record(`webhook failed: ${error?.message ?? error}`);
          warn(`webhook failed: ${error?.message ?? error}`);
        });
      }
    } catch (error) {
      record(`webhook failed: ${error?.message ?? error}`);
      warn(`webhook failed: ${error?.message ?? error}`);
    }
  };

  const fire = (settings) => {
    // A toast carries Windows' own sound, so ours is only the fallback: one of
    // the two plays, never both.
    let attemptToast = false;
    if (settings.toast) {
      try {
        attemptToast = toastReady() === true;
      } catch {
        attemptToast = false;
      }
    }
    record(`fired toast=${attemptToast} sound=${settings.sound} webhook=${settings.webhook !== ''}`);
    if (attemptToast) {
      try {
        showToastImpl({
          record,
          onFailure: () => {
            if (settings.sound) playSound();
          },
        });
      } catch (error) {
        record(`toast failed: ${error?.message ?? error}`);
        if (settings.sound) playSound();
      }
    } else if (settings.sound) {
      playSound();
    }
    if (settings.webhook !== '') post(settings.webhook);
  };

  return {
    /**
     * Arrange one notification for an approval request.
     * @param {string} requestId approval request id, stable across asked/decided
     * @returns {boolean} false when notifications are off
     */
    schedule(requestId) {
      const settings = notificationSettings(typeof readConfig === 'function' ? readConfig() : readConfig);
      if (settings === null) return false;
      if (typeof requestId !== 'string' || requestId === '') return false;
      if (waiting.has(requestId)) return true;
      record(`scheduled request=${requestId} delay=${settings.delaySeconds} toast=${settings.toast} sound=${settings.sound}`);
      if (settings.delaySeconds === 0) {
        // Remember the id so a second `asked` for the same request stays silent.
        waiting.set(requestId, null);
        fire(settings);
        return true;
      }
      const handle = timer.set(() => {
        waiting.delete(requestId);
        fire(settings);
      }, settings.delaySeconds * 1_000);
      if (typeof handle?.unref === 'function') handle.unref();
      waiting.set(requestId, handle);
      return true;
    },

    /**
     * Drop a pending notification because the card was answered in time.
     * @param {string} requestId
     * @returns {boolean} true when something was actually cancelled
     */
    cancel(requestId) {
      const handle = waiting.get(requestId);
      if (!waiting.has(requestId)) return false;
      if (handle !== null) timer.clear(handle);
      waiting.delete(requestId);
      record(`cancelled request=${requestId}`);
      return true;
    },

    /** How many timed reminders are still armed; used by tests and diagnostics. */
    pendingCount() {
      let count = 0;
      for (const handle of waiting.values()) if (handle !== null) count += 1;
      return count;
    },
  };
}
