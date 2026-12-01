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
 *   2. a delete or move whose operands the text layer can fully enumerate:
 *      one target, or an explicit `-LiteralPath` list of at most the
 *      workspace's `maxTargets` (default 5, ceiling 20);
 *   3. every target stats as a regular file (a directory always asks);
 *   4. the session cwd is known and sits inside one configured workspace;
 *   5. every target sits below that cwd, under one of the quiet paths;
 *   6. no path segment is in `alwaysAsk`, and no target is the quiet
 *      directory itself.
 * `-Force` is allowed when the call is otherwise single-target and
 * non-recursive: in PowerShell almost every delete carries it.
 */

import { isUnder } from './kit.js';
import { isUnresolved, splitStatements } from '../facts.js';

const WILDCARD = /[*?[]/;
const RECURSIVE = /-recurse\b|\b(?:rd|rmdir|del|erase)\s+\/s\b/i;
const KINDS = new Set(['delete', 'move']);
/** A multi-target list must be literal and free of indirection. */
const LITERAL_PATH = /(?<![\w-])-literalpath\b/i;
const SUSPECT_OPERAND = /[$()]/;
/** Upper bound on one silent batch; beyond this a card is cheaper than a guess. */
const MAX_TARGETS = 20;
/** Default batch size when the policy does not say (1.5.3 behaviour). */
const DEFAULT_MAX_TARGETS = 5;

/**
 * `maxTargets` is a per-workspace number: a scratch directory may allow more
 * than a build directory. Out-of-range values make the config invalid rather
 * than being clamped, because a silent clamp would hide the mistake.
 */
function normalizeMaxTargets(value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TARGETS) return null;
  return value;
}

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

  // Legacy top-level `maxTargets` is the fallback for the roots shape; the
  // documented home is `defaults.maxTargets`.
  const defaultsLimit = normalizeMaxTargets(
    config.defaults?.maxTargets === undefined ? (config.maxTargets ?? DEFAULT_MAX_TARGETS) : config.defaults.maxTargets,
  );
  if (defaultsLimit === null) return null;

  const workspaces = [];
  const push = (root, paths, alwaysAsk, enabled, maxTargets) => {
    const normalized = normalizeRoot(root);
    if (normalized === null) return false;
    const resolvedPaths = paths === undefined ? defaultsPaths : normalizePaths(paths);
    const resolvedAlwaysAsk = alwaysAsk === undefined ? defaultsAlwaysAsk : normalizeAlwaysAsk(alwaysAsk);
    const resolvedLimit = maxTargets === undefined ? defaultsLimit : normalizeMaxTargets(maxTargets);
    if (resolvedPaths === null || resolvedAlwaysAsk === null || resolvedLimit === null) return false;
    workspaces.push({
      root: normalized,
      paths: resolvedPaths,
      alwaysAsk: resolvedAlwaysAsk,
      maxTargets: resolvedLimit,
      enabled: enabled !== false,
    });
    return true;
  };

  if (Array.isArray(config.workspaces)) {
    if (config.workspaces.length === 0) return null;
    for (const workspace of config.workspaces) {
      if (workspace === null || typeof workspace !== 'object' || Array.isArray(workspace)) return null;
      if (!push(workspace.root, workspace.paths, workspace.alwaysAsk, workspace.enabled, workspace.maxTargets)) return null;
    }
    return { defaults: { paths: defaultsPaths, alwaysAsk: defaultsAlwaysAsk }, workspaces };
  }

  // Legacy shape: `roots` is the list, `paths`/`alwaysAsk`/`maxTargets` are shared.
  if (Array.isArray(config.roots)) {
    if (config.roots.length === 0) return null;
    if (!Array.isArray(config.paths)) return null;
    const paths = normalizePaths(config.paths);
    const alwaysAsk = config.alwaysAsk === undefined ? defaultsAlwaysAsk : normalizeAlwaysAsk(config.alwaysAsk);
    if (paths === null || alwaysAsk === null || paths.length === 0) return null;
    for (const root of config.roots) {
      if (!push(root, paths, alwaysAsk, true, defaultsLimit)) return null;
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

  // The command text proves how many operands it names. `targetCount` comes
  // from the text; `count` (stat-derived) is the fallback for shapes the
  // counter cannot parse, so an unknown count never widens the rule.
  const named = facts?.targetCount ?? (facts?.count === 1 ? 1 : undefined);
  if (named === undefined || !Number.isInteger(named) || named < 1) return { quiet: false, reason: 'no-target' };
  // The hard ceiling is checked before the workspace is resolved; the policy's
  // own number is checked below, once the workspace is known.
  if (named > MAX_TARGETS) return { quiet: false, reason: 'too-many-targets' };

  let candidates;
  if (named === 1) {
    // One operand is not the same as one file: the text layer cannot tell a
    // directory from a file or an absent path from a present one, so the stat
    // layer still has to prove an existing regular file (`count` is 1 only then).
    if (facts?.count !== 1) {
      return { quiet: false, reason: facts?.isDir === true ? 'target-is-directory' : 'no-target' };
    }
    candidates = [target];
  } else {
    // Multi-target is the conservative relaxation: only a `-LiteralPath` list whose
    // every operand was parsed, stat'd as a regular file, and verified below.
    // Anything the text layer cannot see (variables, subexpressions) keeps the
    // card, because an unseen operand could point outside the quiet paths.
    if (!LITERAL_PATH.test(command)) return { quiet: false, reason: 'multi-target-flag' };
    if (SUSPECT_OPERAND.test(command)) return { quiet: false, reason: 'unsafe-operand' };
    const listed = Array.isArray(facts?.targets) ? facts.targets : [];
    if (listed.length !== named) return { quiet: false, reason: 'unverifiable-targets' };
    if (listed.some((entry) => typeof entry?.path !== 'string' || entry.path === '')) {
      return { quiet: false, reason: 'unresolved' };
    }
    if (listed.some((entry) => entry.exists !== true)) return { quiet: false, reason: 'no-target' };
    if (listed.some((entry) => entry.isDir === true)) return { quiet: false, reason: 'target-is-directory' };
    candidates = listed.map((entry) => entry.path);
  }

  const resolved = resolveConfig(config);
  if (resolved === null) return { quiet: false, reason: 'config-invalid' };

  if (typeof cwd !== 'string' || cwd.trim() === '') return { quiet: false, reason: 'cwd-unknown' };
  const here = normalize(cwd);
  const workspace = resolved.workspaces.find((candidate) => isUnder(here, [candidate.root]));
  if (workspace === undefined) return { quiet: false, reason: 'outside-roots' };
  if (workspace.enabled === false) return { quiet: false, reason: 'workspace-disabled' };
  if (named > workspace.maxTargets) return { quiet: false, reason: 'too-many-targets' };

  const quietPaths = new Set(workspace.paths);
  const askSegments = new Set(workspace.alwaysAsk);

  // Every candidate must sit below the session cwd, not merely below the same
  // root: this is what makes cross-workspace quiet impossible.
  for (const candidate of candidates) {
    const path = normalize(candidate);
    if (!isUnder(path, [here]) || path === here) return { quiet: false, reason: 'outside-cwd' };

    const relative = path.slice(here.length + 1);
    const segments = relative.split('\\');
    const first = segments[0];
    if (!quietPaths.has(first)) return { quiet: false, reason: 'outside-paths' };
    if (relative === first) return { quiet: false, reason: 'always-ask' }; // the quiet dir itself
    if (segments.some((segment) => askSegments.has(segment))) return { quiet: false, reason: 'always-ask' };
    if (segments.includes('..')) return { quiet: false, reason: 'always-ask' };
  }

  return { quiet: true, reason: 'eligible' };
}
