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

/** Line 1 of every notification; the sender is the plugin, not the session. */
export const NOTIFY_TITLE = 'DSH';

/** Line 2 keeps the card's contents in DSH; the user opens it to see details. */
export const NOTIFY_BODY = 'guardrails intercepted an operation; approve it in DSH';

export const DEFAULT_DELAY_SECONDS = 15;
export const MAX_DELAY_SECONDS = 3600;

/** A short system sound needs no package identity, unlike a Windows toast. */
const SOUND_COMMAND = '[System.Media.SystemSounds]::Exclamation.Play()';

/** The whole payload, in the order a person reads it. */
export function notificationText() {
  return `${NOTIFY_TITLE}: ${NOTIFY_BODY}`;
}

/**
 * Normalize `rules.notify` into what the notifier needs.
 * @param {unknown} config the policy block as written, not merged.
 * @returns {{delaySeconds: number, sound: boolean, webhook: string}|null}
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
  return { delaySeconds: delay, sound: config.sound !== false, webhook };
}

/**
 * One notifier per process: `schedule`/`cancel` key off the approval request id.
 *
 * All effects are injected so tests never play a sound or touch the network.
 * @param {object} [deps]
 * @param {() => unknown} [deps.readConfig] re-read per event, so a hot policy edit applies
 * @param {{warn?: (message: string) => void}} [deps.logger]
 * @param {Function} [deps.spawn]
 * @param {Function} [deps.fetchImpl]
 * @param {string} [deps.platform]
 * @param {{set: Function, clear: Function}} [deps.timer]
 */
export function createNotifier({
  readConfig,
  logger,
  spawn = nodeSpawn,
  fetchImpl = globalThis.fetch,
  platform = process.platform,
  timer = { set: setTimeout, clear: clearTimeout },
} = {}) {
  const waiting = new Map();
  const warn = (message) => {
    try {
      logger?.warn?.(`guardrails: notify ${message}`);
    } catch {
      // Logging must never break the caller
    }
  };

  const playSound = () => {
    if (platform !== 'win32') return;
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SOUND_COMMAND], {
        windowsHide: true,
        stdio: 'ignore',
        detached: true,
      });
      if (typeof child?.on === 'function') {
        child.on('error', (error) => warn(`sound failed: ${error?.message ?? error}`));
      }
      if (typeof child?.unref === 'function') child.unref();
    } catch (error) {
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
        request.catch((error) => warn(`webhook failed: ${error?.message ?? error}`));
      }
    } catch (error) {
      warn(`webhook failed: ${error?.message ?? error}`);
    }
  };

  const fire = (settings) => {
    if (settings.sound) playSound();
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
