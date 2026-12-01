/**
 * Workspace quiet (P1.7, reshaped in 1.5.3): decide whether a destructive hit is
 * the routine "clean up a temp file" case that should not raise a card.
 *
 * The rule is deliberately narrow — a false negative costs one card, a false
 * positive silently deletes something the user did not mean to approve.
 * / 工作区静默：只把"清理工作区临时产物"这一种情形降为静默放行。
 * 判定刻意收窄——漏判只多一张卡，误判则会静默删掉用户没打算批准的东西。
 *
 * Shape since 1.5.3 (design/v1.5.3-policy-scope.md §7.1):
 *   quiet = {
 *     enabled, defaults { paths, alwaysAsk },
 *     workspaces: [{ root, paths?, alwaysAsk?, enabled? }]
 *   }
 * A legacy `roots`/`paths`/`alwaysAsk` triplet is translated at read time so a
 * pre-1.5.3 file keeps working; `rules.destructive.workspaceQuiet` is rejected
 * by the validator instead.
 *
 * Every condition must hold:
 *   1. shell tool, exactly one statement, no -Recurse, no wildcard;
 *   2. a single-target delete or move (the command itself names one operand);
 *   3. the session cwd is known and sits inside one configured workspace;
 *   4. the target sits below that cwd, under one of the quiet paths;
 *   5. no path segment is in `alwaysAsk`, and the target is not the quiet
 *      directory itself.
 * `-Force` is allowed when the call is otherwise single-target and
 * non-recursive: in PowerShell almost every delete carries it.
 */

import { isUnder } from './kit.js';
import { isUnresolved, splitStatements } from '../facts.js';

const WILDCARD = /[*?[]/;
const RECURSIVE = /-recurse\b|\b(?:rd|rmdir|del|erase)\s+\/s\b/i;
const KINDS = new Set(['delete', 'move']);

/** Lowercase, backslash-normalized, no trailing separator. */
function normalize(value) {
  const text = String(value).trim().replace(/\//g, '\\');
  return text.replace(/\\+$/, '').toLowerCase();
}

/** One workspace root: a drive or UNC path with at least two segments. */
function normalizeRoot(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const normalized = normalize(value);
  if (!/^[a-z]:\\/i.test(normalized) && !/^\\\\[^\\]+\\[^\\]+/i.test(normalized)) return null;
  if (/^[a-z]:\\?$/i.test(normalized)) return null; // drive root
  if (normalized.split('\\').includes('..')) return null;
  return normalized;
}

function normalizePaths(paths) {
  if (!Array.isArray(paths)) return null;
  const out = [];
  for (const raw of paths) {
    if (typeof raw !== 'string') return null;
    const value = normalize(raw);
    if (value === '' || value === '.' || value === '..' || value === '**') return null;
    if (/[\\/:*?"<>|]/.test(value)) return null; // single segment only
    out.push(value);
  }
  return out;
}

/** `alwaysAsk` entries are compared literally; "." and ".." are harmless no-ops. */
function normalizeAlwaysAsk(entries) {
  if (!Array.isArray(entries)) return null;
  return entries.map((entry) => (typeof entry === 'string' ? normalize(entry) : ''));
}

/**
 * Read the three accepted shapes into one list of workspaces.
 * @returns {{defaults: {paths: string[], alwaysAsk: string[]}, workspaces: Array<{root: string, paths: string[], alwaysAsk: string[], enabled: boolean}>} | null}
 */
function resolveConfig(config) {
  const defaultsPaths = config.defaults?.paths === undefined ? [] : normalizePaths(config.defaults.paths);
  const defaultsAlwaysAsk = config.defaults?.alwaysAsk === undefined ? [] : normalizeAlwaysAsk(config.defaults.alwaysAsk);
  if (defaultsPaths === null || defaultsAlwaysAsk === null) return null;

  const workspaces = [];
  const push = (root, paths, alwaysAsk, enabled) => {
    const normalized = normalizeRoot(root);
    if (normalized === null) return false;
    const resolvedPaths = paths === undefined ? defaultsPaths : normalizePaths(paths);
    const resolvedAlwaysAsk = alwaysAsk === undefined ? defaultsAlwaysAsk : normalizeAlwaysAsk(alwaysAsk);
    if (resolvedPaths === null || resolvedAlwaysAsk === null) return false;
    workspaces.push({ root: normalized, paths: resolvedPaths, alwaysAsk: resolvedAlwaysAsk, enabled: enabled !== false });
    return true;
  };

  if (Array.isArray(config.workspaces)) {
    if (config.workspaces.length === 0) return null;
    for (const workspace of config.workspaces) {
      if (workspace === null || typeof workspace !== 'object' || Array.isArray(workspace)) return null;
      if (!push(workspace.root, workspace.paths, workspace.alwaysAsk, workspace.enabled)) return null;
    }
    return { defaults: { paths: defaultsPaths, alwaysAsk: defaultsAlwaysAsk }, workspaces };
  }

  // Legacy shape: `roots` is the list, `paths`/`alwaysAsk` are shared by all.
  if (Array.isArray(config.roots)) {
    if (config.roots.length === 0) return null;
    if (!Array.isArray(config.paths)) return null;
    const paths = normalizePaths(config.paths);
    const alwaysAsk = config.alwaysAsk === undefined ? defaultsAlwaysAsk : normalizeAlwaysAsk(config.alwaysAsk);
    if (paths === null || alwaysAsk === null || paths.length === 0) return null;
    for (const root of config.roots) {
      if (!push(root, paths, alwaysAsk, true)) return null;
    }
    return { defaults: { paths: defaultsPaths, alwaysAsk: defaultsAlwaysAsk }, workspaces };
  }

  return null;
}

/**
 * @returns {{quiet: boolean, reason: string}}
 *   `quiet: true` only when every condition holds. `reason` is for tests and
 *   for a debug log; it is not written to the audit record.
 */
export function decideQuiet({ tool, command, facts, config, cwd } = {}) {
  if (config === null || config === undefined || config.enabled !== true) {
    return { quiet: false, reason: 'disabled' };
  }
  if (tool !== 'pwsh' && tool !== 'bash') return { quiet: false, reason: 'tool' };
  if (typeof command !== 'string' || command.trim() === '') return { quiet: false, reason: 'no-command' };
  if (splitStatements(command).filter((statement) => statement.trim() !== '').length !== 1) {
    return { quiet: false, reason: 'multi-statement' };
  }
  if (RECURSIVE.test(command)) return { quiet: false, reason: 'recursive' };
  if (WILDCARD.test(command)) return { quiet: false, reason: 'wildcard' };

  const target = facts?.target;
  if (typeof target !== 'string' || target === '') return { quiet: false, reason: 'no-target' };
  if (isUnresolved(target)) return { quiet: false, reason: 'unresolved' };
  if (!KINDS.has(facts?.kind)) return { quiet: false, reason: 'kind' };

  // The command itself must name exactly one operand. `targetCount` comes from
  // the command text; `count` (stat-derived) is the fallback for shapes the
  // counter cannot parse, so an unknown count never widens the rule.
  const named = facts?.targetCount ?? (facts?.count === 1 ? 1 : undefined);
  if (named !== 1) return { quiet: false, reason: 'multi-target' };

  const resolved = resolveConfig(config);
  if (resolved === null) return { quiet: false, reason: 'config-invalid' };

  if (typeof cwd !== 'string' || cwd.trim() === '') return { quiet: false, reason: 'cwd-unknown' };
  const here = normalize(cwd);
  const workspace = resolved.workspaces.find((candidate) => isUnder(here, [candidate.root]));
  if (workspace === undefined) return { quiet: false, reason: 'outside-roots' };
  if (workspace.enabled === false) return { quiet: false, reason: 'workspace-disabled' };

  // Target must sit below the session cwd, not merely below the same root: this
  // is what makes cross-workspace quiet impossible.
  const path = normalize(target);
  if (!isUnder(path, [here]) || path === here) return { quiet: false, reason: 'outside-cwd' };

  const relative = path.slice(here.length + 1);
  const segments = relative.split('\\');
  const first = segments[0];
  if (!workspace.paths.includes(first)) return { quiet: false, reason: 'outside-paths' };
  if (relative === first) return { quiet: false, reason: 'always-ask' }; // the quiet dir itself
  if (segments.some((segment) => workspace.alwaysAsk.includes(segment))) return { quiet: false, reason: 'always-ask' };
  if (segments.includes('..')) return { quiet: false, reason: 'always-ask' };

  return { quiet: true, reason: 'eligible' };
}
