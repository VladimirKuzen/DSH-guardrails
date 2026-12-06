/**
 * Windows toast for a waiting approval card.
 *
 * An unpackaged process has no notification identity, so Windows refuses
 * `CreateToastNotifier` until a Start Menu shortcut carries an AppUserModelID.
 * `tools/notify-setup.mjs` creates that one shortcut; this module only uses it,
 * and falls back to the plain sound when the shortcut is missing or the call
 * fails. The toast itself brings its own sound, so the two never play together.
 */

import { existsSync } from 'node:fs';
import { spawn as nodeSpawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Must match the AppUserModelID written by `tools/notify-setup.mjs`. */
export const TOAST_AUMID = 'Dsh.Guardrails.Notify';

export const TOAST_TITLE = 'DSH';

/** One line only: the card holds the command, the path and the rest. */
export const TOAST_BODY = 'guardrails intercepted an operation; approve it in DSH';

const SHORTCUT_NAME = 'DSH Guardrails.lnk';

/**
 * Where the registration lives. `%APPDATA%` is the only writer the current user
 * always has, and the Start Menu is the one folder the shell scans for AUMIDs.
 * @param {Record<string, string|undefined>} [env]
 * @returns {string} absolute path, even when the file is absent
 */
export function toastShortcutPath(env = process.env) {
  const appData = typeof env?.APPDATA === 'string' && env.APPDATA !== '' ? env.APPDATA : join(homedir(), 'AppData', 'Roaming');
  return join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', SHORTCUT_NAME);
}

/**
 * True when the shortcut exists, so a toast can be attempted.
 * @param {{env?: Record<string, string|undefined>, platform?: string}} [options]
 */
export function toastAvailable({ env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return false;
  try {
    return existsSync(toastShortcutPath(env));
  } catch {
    return false;
  }
}

/** XML for one toast, with the system notification sound. */
export function toastXml(title = TOAST_TITLE, body = TOAST_BODY) {
  const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  return '<toast><visual><binding template="ToastGeneric">'
    + `<text>${escape(title)}</text><text>${escape(body)}</text>`
    + '</binding></visual><audio src="ms-winsoundevent:Notification.Default"/></toast>';
}

/**
 * PowerShell that shows the toast under the registered identity.
 *
 * The script is passed with `-EncodedCommand` (UTF-16LE, base64): an inline
 * `-Command` string loses the XML's double quotes to the Windows command-line
 * parser, and the toast then fails on a malformed document.
 * @returns {string}
 */
export function toastScript(xml = toastXml(), aumid = TOAST_AUMID) {
  return '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]|Out-Null;'
    + '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime]|Out-Null;'
    + '$document=New-Object Windows.Data.Xml.Dom.XmlDocument;'
    + `$document.LoadXml('${xml}');`
    + '$toast=[Windows.UI.Notifications.ToastNotification]::new($document);'
    + `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${aumid}').Show($toast)`;
}

/**
 * PowerShell arguments for one encoded script.
 * @param {string} script
 * @returns {string[]}
 */
export function toastArgs(script = toastScript()) {
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

/**
 * Show one toast. Failures run `onFailure` exactly once, so the caller can fall
 * back to the sound; nothing here throws.
 * @param {object} [options]
 * @param {Function} [options.spawn]
 * @param {Function} [options.onFailure]
 * @param {(line: string) => void} [options.record]
 * @returns {boolean} true when a process was started
 */
export function showToast({ spawn = nodeSpawn, onFailure, record = () => {}, aumid = TOAST_AUMID } = {}) {
  const failed = (message) => {
    record(`toast failed: ${message}`);
    try {
      onFailure?.();
    } catch {
      // The fallback must never break the caller
    }
  };

  try {
    const child = spawn('powershell.exe', toastArgs(toastScript(toastXml(), aumid)), {
      windowsHide: true,
      stdio: 'ignore',
    });
    record(`toast spawned pid=${child?.pid ?? '?'}`);
    if (typeof child?.on === 'function') {
      child.on('error', (error) => failed(error?.message ?? String(error)));
      child.on('exit', (code) => {
        record(`toast exit code=${code ?? 'null'}`);
        if (code !== 0) failed(`powershell exited ${code}`);
      });
    }
    if (typeof child?.unref === 'function') child.unref();
    return true;
  } catch (error) {
    failed(error?.message ?? String(error));
    return false;
  }
}
