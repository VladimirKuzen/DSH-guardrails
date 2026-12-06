/**
 * dsh-guardrails — turns the three red lines into a global environment.
 * dsh-guardrails —— 把三条红线做成"全局环境"。
 *
 * R1 keeps writes out of DSH's own home, R2 asks before destructive shell
 * operations, R3 keeps secrets out of the conversation.
 *   R1 不碰 DSH 自身目录     R2 破坏性操作先 dry-run     R3 密钥不进对话
 *
 * It listens on the `tools/pre-execute` waterfall and decides every tool call.
 * A hit returns `ask` (one-time approval) or `deny` (refused), and the audit log
 * records who/what/when — labels only, never the secret itself.
 * 实现方式：监听 `tools/pre-execute` 瀑布，对每次工具调用判定一次。
 * 命中红线时返回 `ask`（弹出审批，单次放行）或 `deny`（直接拒绝），
 * 并把"谁、哪条红线、什么时候"写进审计日志——只记标签，绝不记密钥原文。
 *
 * Since 1.3.0 the audit is an event stream (audit/v2): `requested` at the gate,
 * `delivered` when the approval service accepts the question, `outcome` when the
 * user or the guard decides, `executed` when an approved call really ran.
 * 自 1.3.0 起审计改为事件流（audit/v2）：闸门处写 `requested`，审批服务接手时写
 * `delivered`，用户或护栏作出决定时写 `outcome`，批准后真正执行完写 `executed`。
 *
 * Every internal error allows the call (fail-open): the guard must not break the
 * tool chain. The one exception is the critical tier — a shell call that still
 * matches a dangerous pattern is refused when evaluation itself throws
 * (fail-closed), see the catch branch below.
 * 任何内部异常都放行（fail-open）：护栏不能把工具链搞死。唯一的例外是
 * critical 层——判定本身抛异常时，仍然命中危险模式的 shell 调用会被拒绝
 * （fail-closed），见下面的 catch 分支。
 */

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { criticalFallback, evaluate } from './rules.js';
import { SHELL_TOOLS } from './lib/rules/kit.js';
import { assertSelfRoot } from './lib/rules/r1-self.js';
import { describeErrors, errorSignature, validatePolicy } from './lib/policy/validate.js';
import { applyWorkspaceQuiet, factRoots } from './lib/finalize.js';
import { dryRunMessage, dryRunRequirement, fingerprint } from './lib/dry-run.js';
import { collectFacts } from './lib/facts.js';
import { describe } from './lib/describe.js';
import { createNotifier } from './lib/notify.js';
import { AuditLog, escapeControl, truncateCodePoints } from './lib/audit/v2.js';

export const name = 'guardrails';
export const inject = ['tools'];

/** Single source of truth for the heartbeat version. */
const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

export const DEFAULTS = {
  enabled: true,
  audit: { format: 'v2', maxPayloadBytes: 64 * 1024 },
  rules: {
    protectDshHome: { mode: 'ask', roots: ['~/.dsh', '~/.agents'], alwaysAskTools: ['plugin_manager'] },
    critical: { mode: 'deny', patterns: [], failClosed: true },
    destructive: {
      mode: 'ask',
      patterns: [],
      dryRun: { enabled: false, minChars: 400, minStatements: 3, dynamicTarget: true },
    },
    secrets: { mode: 'ask', patterns: [] },
    selfProtect: { mode: 'ask', paths: [] },
  },
};

/**
 * Defaults, then the policy file, then the plugin-entry config — with the legacy
 * `workspaceQuiet` key moved to `rules.quiet`. Every reader sees one location.
 */
function buildPolicy(file) {
  return applyAliases(merge(DEFAULTS, file ?? {}));
}

/** How long an unanswered `requested` stays in the in-memory pending table. */
const PENDING_TTL_MS = 10 * 60 * 1000;
/** Command shapes remembered per session before the oldest is forgotten. */
const DRY_RUN_MEMORY = 50;
/** `target` is presentation text; 300 code points is plenty and stays readable. */
const MAX_TARGET = 300;

function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  return fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv.trim() : join(homedir(), '.dsh');
}

function envForRules() {
  return {
    USERPROFILE: process.env.USERPROFILE ?? homedir(),
    HOME: homedir(),
    DSH_HOME: dshHome(),
    AGENTS_HOME: process.env.DSH_AGENTS_HOME ?? join(homedir(), '.agents'),
  };
}

import { applyAliases, merge } from './lib/policy/merge.js';

function readPolicyFile(path) {
  try {
    // PowerShell's `Set-Content -Encoding UTF8` writes a BOM, and `JSON.parse`
    // dies on it. A policy edited that way must take effect, not silently fall
    // back to the defaults while the file looks correct in an editor.
    const text = readFileSync(path, 'utf8');
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** v1 writer, kept for `audit.format: "v1"`. Never writes the secret itself. */
function auditV1(dir, record) {
  try {
    mkdirSync(dir, { recursive: true });
    const at = new Date(record.ts);
    const day = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
    appendFileSync(join(dir, `audit-${day}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    // A failed audit write must not break the main flow
  }
}

function summarize(exec) {
  const args = exec?.arguments ?? {};
  if (typeof args.file_path === 'string') return args.file_path;
  if (typeof args.path === 'string') return args.path;
  const command = typeof args.command === 'string' ? args.command : '';
  return command === '' ? '' : command.length > 120 ? `${command.slice(0, 120)}…` : command;
}

/** Presentation target for the audit: code-point truncation, controls escaped. */
function auditTarget(exec, verdict) {
  // Engine v2 can let a stricter band win a call that still contained a secret:
  // secretHit keeps the R3 shape (path only) so the value never reaches the log.
  if (verdict.rule === 'R3' || verdict.secretHit === true) {
    const filePath = typeof exec?.arguments?.file_path === 'string' ? exec.arguments.file_path : '';
    if (filePath !== '') return truncateCodePoints(escapeControl(filePath), MAX_TARGET).text;
    return null;
  }
  const raw = summarize(exec);
  return raw === '' ? null : truncateCodePoints(escapeControl(raw), MAX_TARGET).text;
}

/**
 * Full text of the operation. A secret keeps the R3 track: never stored, never
 * hashed — except under observe, where the text is stored with the secret runs
 * replaced (`lib/redact.js`) so the call can still be reviewed later.
 */
function payloadOf(exec, verdict, policy) {
  const args = exec?.arguments ?? {};
  const text = typeof args.command === 'string' ? args.command : JSON.stringify(args, null, 2);
  return {
    payload: text,
    secret: verdict.rule === 'R3' || verdict.secretHit === true,
    // Only observe may spill a payload that contains a secret; deny and ask
    // paths must leave no text and no verifiable hash behind.
    spill: verdict.observed === true,
    // Policy patterns are redacted with the same list the detector used.
    patterns: policy?.rules?.secrets?.patterns ?? [],
  };
}

export function apply(ctx, config = {}) {
  const home = dshHome();
  const policyPath = config.policyPath
    ?? process.env.DSH_GUARDRAILS_POLICY
    ?? join(home, 'guardrails', 'policy.json');

  /**
   * The host surfaces this plugin stands on. Only the ones a plugin can see from
   * its own context are probed here; a missing `ctx.on` means nothing would ever
   * fire, so record that instead of looking mounted. Everything else (hook names,
   * decision shapes, session fields) cannot be probed from inside — see
   * `docs/DSH-API.md` for the list to re-check after a host upgrade.
   */
  const surfaceProblems = [];
  if (typeof ctx?.on !== 'function') surfaceProblems.push('ctx.on');

  /** Rewrite the liveness marker; called on mount and on every audited call. */
  const writeHeartbeat = (extra = {}) => {
    try {
      mkdirSync(join(home, 'guardrails'), { recursive: true });
      writeFileSync(join(home, 'guardrails', 'loaded.json'), `${JSON.stringify({
        at: new Date().toISOString(),
        version: VERSION,
        policyPath,
        pid: process.pid,
        surface: surfaceProblems.length === 0 ? 'ok' : 'degraded',
        ...(surfaceProblems.length === 0 ? {} : { surfaceProblems }),
        ...extra,
      }, null, 2)}\n`, 'utf8');
    } catch {
      // A failed heartbeat must not affect the gate.
    }
  };
  const heartbeat = () => writeHeartbeat();

  if (surfaceProblems.length > 0) {
    ctx?.logger?.error?.(`guardrails: host surface incomplete (${surfaceProblems.join(', ')}); the gate cannot attach`);
    writeHeartbeat();
    return;
  }

  let cache = { at: 0, mtime: -1, policy: buildPolicy(config.policy) };

  /** Policy problems already reported: one warning and one audit event per distinct problem. */
  const policyWarned = new Set();

  const reportPolicyProblem = (reason, detail) => {
    const signature = `${reason}|${detail}`;
    if (policyWarned.has(signature)) return;
    policyWarned.add(signature);
    ctx.logger?.warn?.(`guardrails: policy ${reason}: ${detail}`);
    // Read the audit format from the cached policy: calling usesV2() here would
    // re-enter loadPolicy.
    if (cache.policy?.audit?.format === 'v1') return;
    try {
      auditLog().append({
        id: randomUUID(),
        event: 'config-invalid',
        ts: new Date().toISOString(),
        tool: null,
        reason,
        detail,
      });
    } catch {
      // A failed audit write must not break the tool chain
    }
  };

  const loadPolicy = () => {
    const now = Date.now();
    if (now - cache.at < 2_000) return cache.policy;
    cache.at = now;
    let mtime = -1;
    try {
      mtime = statSync(policyPath).mtimeMs;
    } catch {
      cache = { at: now, mtime: -1, policy: buildPolicy(config.policy) };
      return cache.policy;
    }
    if (mtime === cache.mtime) return cache.policy;
    let file;
    try {
      file = readPolicyFile(policyPath);
    } catch (error) {
      // Unreadable or unparsable: keep the last good policy and stop re-reading
      // until the file changes again.
      cache.mtime = mtime;
      reportPolicyProblem('unreadable', `${policyPath}: ${error?.message ?? error}`);
      return cache.policy;
    }
    if (file === null) {
      cache = { at: now, mtime, policy: buildPolicy(config.policy) };
      return cache.policy;
    }
    const report = validatePolicy(file);
    if (!report.ok) {
      // A policy that fails validation is not merged at all: a mistyped key must
      // not silently disable a rule, so the previous good policy stays live.
      cache.mtime = mtime;
      reportPolicyProblem(
        'config-invalid',
        `${policyPath}: ${describeErrors(report.errors)} [${errorSignature(report.errors)}]`,
      );
      return cache.policy;
    }
    cache = { at: now, mtime, policy: buildPolicy(file) };
    return cache.policy;
  };

  const auditDir = () => {
    const policy = loadPolicy();
    const configured = typeof policy.auditDir === 'string' ? policy.auditDir : '';
    if (configured === '') return join(home, 'guardrails', 'audit');
    return configured
      .replace(/^~(?=$|[\\/])/, homedir())
      .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, key) => process.env[key] ?? '');
  };

  // N-1: a card left waiting gets one quiet reminder after `delaySeconds`.
  // The payload names only the plugin, so nothing from the command leaves DSH.
  const notifier = createNotifier({
    readConfig: () => loadPolicy().rules?.notify,
    logger: ctx.logger,
    logPath: join(dshHome(), 'guardrails', 'notify.log'),
  });

  /** True when the event stream is the configured audit format. */
  const usesV2 = () => loadPolicy().audit?.format !== 'v1';

  let log = null;
  const auditLog = () => {
    if (log === null) {
      const maxPayloadBytes = loadPolicy().audit?.maxPayloadBytes;
      log = new AuditLog({
        dir: join(auditDir(), 'v2'),
        ...(Number.isInteger(maxPayloadBytes) && maxPayloadBytes > 0 ? { maxPayloadBytes } : {}),
      });
    }
    return log;
  };

  /** Write one v2 record; a failed audit write must never change the verdict. */
  const emit = (input) => {
    if (!usesV2()) return;
    try {
      auditLog().append(input);
    } catch {
      // fail-open on audit I/O
    }
  };

  // callId -> pending operation, so approval/asked can be matched back to the gate.
  const pending = new Map();
  const byApproval = new Map();
  /** Reasons already reported as config-invalid; one warning per process. */
  const quietWarned = new Set();
  /** sessionId -> (command fingerprint -> time); a dry-run refusal is once per shape. */
  const dryRunSeen = new Map();

  const forget = (entry) => {
    pending.delete(entry.callId);
    if (entry.approvalRequestId !== undefined) byApproval.delete(entry.approvalRequestId);
  };

  const prunePending = () => {
    const now = Date.now();
    for (const entry of [...pending.values()]) {
      if (now - entry.at > PENDING_TTL_MS) forget(entry);
    }
  };

  /**
   * Where the call was aimed. A session without `cwd` is common, and the host
   * process directory is not the workspace — so fall back to the shell tool's
   * explicit `workdir` argument, and otherwise record nothing rather than a
   * value the reader would misread.
   */
  const resolveCwd = (exec) => {
    // The workspace is part of the session header (`header.cwd`); `meta.cwd` is
    // what a created agent passes in, and `session.cwd` is an older shape. Accept
    // all three so the record names the workspace whenever the host knows it.
    const session = exec?.agent?.session;
    const sessionCwd = session?.header?.cwd ?? session?.meta?.cwd ?? session?.cwd;
    if (typeof sessionCwd === 'string' && sessionCwd !== '') {
      return { cwd: sessionCwd, cwdSource: 'session' };
    }
    const workdir = exec?.arguments?.workdir;
    if (SHELL_TOOLS.has(exec?.name) && typeof workdir === 'string' && workdir.trim() !== '') {
      return { cwd: workdir, cwdSource: 'tool' };
    }
    return { cwd: null, cwdSource: null };
  };

  /**
   * A `when.cwdUnder` entry cannot match without a cwd, and silence is the worst
   * outcome for a rule the user believes is live — so say it once per process.
   */
  const warnIfCwdRequired = (policy, cwd) => {
    if (typeof cwd === 'string' && cwd !== '') return;
    if (!Array.isArray(policy?.entries)) return;
    const wants = policy.entries.some(
      (entry) => Array.isArray(entry?.when?.cwdUnder) && entry.when.cwdUnder.length > 0,
    );
    if (!wants) return;
    reportPolicyProblem(
      'cwd-unavailable',
      'entries with when.cwdUnder cannot match: this call carried no session cwd',
    );
  };

  const fieldsFor = (exec, verdict, facts, displayReason) => ({
    sessionId: exec?.agent?.session?.id ?? null,
    ...resolveCwd(exec),
    tool: exec?.name ?? '?',
    callId: exec?.callId ?? null,
    rule: verdict.rule,
    ...(verdict.sub === undefined ? {} : { sub: verdict.sub }),
    // v2 only: which user entry fired, and every band that matched.
    ...(verdict.entryId === undefined ? {} : { entryId: verdict.entryId }),
    ...(verdict.reasons === undefined ? {} : { reasons: verdict.reasons }),
    ...(verdict.reasonsTruncated === true ? { reasonsTruncated: true } : {}),
    mode: verdict.mode,
    ...(verdict.severity === undefined ? {} : { severity: verdict.severity }),
    target: auditTarget(exec, verdict),
    facts: facts ?? null,
    displayReason: displayReason ?? null,
    localeAtDecision: process.env.DSH_LOCALE ?? null,
  });

  /** `requested` + `outcome` for calls the guard refuses without a card. */
  const recordRefusal = (exec, verdict, fields, policy) => {
    const id = randomUUID();
    const payload = payloadOf(exec, verdict, policy);
    emit({ id, event: 'requested', ...fields, delivered: false, ...payload });
    emit({ id, event: 'outcome', ...fields, outcome: 'denied', source: 'guardrail' });
    return id;
  };

  ctx.on('tools/pre-execute', async (exec, next) => {
    let verdict;
    let policy;
    try {
      policy = loadPolicy();
      if (policy.enabled === false) return next();
      warnIfCwdRequired(policy, resolveCwd(exec).cwd);
      // CWD lets the path rules resolve relative targets: `write` with
      // "file_path": "lib/x.js" must not slip past a prefix check.
      verdict = evaluate(
        policy,
        { name: exec?.name, arguments: exec?.arguments },
        { ...envForRules(), CWD: resolveCwd(exec).cwd ?? '' },
      );
    } catch {
      // The critical tier fails closed: if evaluation itself broke, a shell call
      // that still matches the critical matcher is refused instead of executed.
      try {
        const fallback = criticalFallback(
          policy ?? { rules: { critical: { mode: 'deny' } } },
          { name: exec?.name, arguments: exec?.arguments },
          envForRules(),
        );
        if (fallback !== null) {
          const fallbackFields = {
            sessionId: exec?.agent?.session?.id ?? null,
            ...resolveCwd(exec),
            tool: exec?.name ?? '?',
            callId: exec?.callId ?? null,
            rule: fallback.rule,
            mode: fallback.mode,
            ...(fallback.severity === undefined ? {} : { severity: fallback.severity }),
            target: truncateCodePoints(escapeControl(summarize(exec)), MAX_TARGET).text,
            facts: null,
            displayReason: null,
            localeAtDecision: process.env.DSH_LOCALE ?? null,
          };
          try {
            auditV1(auditDir(), {
              ts: new Date().toISOString(),
              rule: fallback.rule,
              mode: fallback.mode,
              severity: fallback.severity,
              tool: exec?.name ?? '?',
              decision: 'denied',
              target: summarize(exec),
            });
          } catch {
            // A failed audit write must not cancel the refusal
          }
          recordRefusal(exec, fallback, fallbackFields, policy);
          heartbeat();
          return { kind: 'deny', reason: fallback.reason, info: { name: 'GuardrailsDenied', code: fallback.rule } };
        }
      } catch {
        // Fallback itself failed: keep the original fail-open behaviour.
      }
      return next();
    }
    if (verdict === null) return next();

    let facts = null;
    let displayReason;
    const quietCwd = resolveCwd(exec).cwd;
    try {
      const roots = factRoots(policy, envForRules());
      const factsEnv = { ...process.env, ...envForRules(), CWD: quietCwd ?? '' };
      facts = collectFacts(exec, verdict, factsEnv, { roots, cwd: quietCwd });
    } catch {
      facts = null;
    }

    // P1.7 workspace quiet: only turns an ordinary "clean up a temp file" ask
    // into an allow. The decision itself lives in `lib/finalize.js` so the CLI
    // and the contract runner cannot drift from the host.
    const quieted = applyWorkspaceQuiet({
      policy,
      call: exec,
      verdict,
      facts,
      cwd: quietCwd,
    });
    verdict = quieted.verdict;
    const quietDecision = quieted.decision;
    if (quietDecision !== null && !quietDecision.quiet && quietDecision.reason === 'config-invalid') {
      // Misconfiguration disables quiet globally; report it once per process.
      if (!quietWarned.has(quietDecision.reason) && usesV2()) {
        quietWarned.add(quietDecision.reason);
        try {
          auditLog().append({
            id: randomUUID(),
            event: 'config-invalid',
            ts: new Date().toISOString(),
            tool: exec?.name ?? null,
            reason: quietDecision.reason,
          });
        } catch {
          // A failed audit write must not break the tool chain
        }
      }
    }
    // An unknown cwd keeps quiet off by design, but it is a configuration
    // problem worth surfacing: the session lost its workspace, so no quiet
    // path can ever match. Report it once per process, without a card.
    if (quietDecision !== null && quietDecision.reason === 'cwd-unknown' && usesV2()) {
      if (!quietWarned.has('cwd-unknown')) {
        quietWarned.add('cwd-unknown');
        try {
          auditLog().append({
            id: randomUUID(),
            event: 'cwd-unknown',
            ts: new Date().toISOString(),
            tool: exec?.name ?? null,
          });
        } catch {
          // A failed audit write must not break the tool chain
        }
      }
    }

    // P1.8 dry run: a command the card cannot describe is refused once, with an
    // instruction to enumerate its targets first. The retry gets the ordinary
    // card, with the enumeration above it in the transcript. Memory is per
    // session and per command shape, and lives in this process only.
    if (verdict.mode === 'ask' && verdict.rule === 'R2' && verdict.severity === undefined) {
      const requirement = dryRunRequirement({
        tool: exec?.name,
        command: exec?.arguments?.command,
        facts,
        config: policy.rules?.destructive?.dryRun,
      });
      if (requirement !== null) {
        const key = exec?.agent?.session?.id ?? 'unknown-session';
        const id = fingerprint(exec?.name, exec?.arguments?.command);
        const seen = dryRunSeen.get(key);
        if (seen === undefined || !seen.has(id)) {
          if (seen === undefined) dryRunSeen.set(key, new Map());
          const bucket = dryRunSeen.get(key);
          bucket.delete(id);
          bucket.set(id, Date.now());
          while (bucket.size > DRY_RUN_MEMORY) bucket.delete(bucket.keys().next().value);
          facts = { ...(facts ?? {}), dryRun: 'required' };
          verdict = { ...verdict, mode: 'deny', dryRun: 'required', reason: dryRunMessage(requirement) };
        } else {
          facts = { ...(facts ?? {}), dryRun: 'retry' };
        }
      }
    }

    try {
      displayReason = describe(verdict, facts);
    } catch {
      displayReason = undefined;
    }

    const fields = fieldsFor(exec, verdict, facts, displayReason);

    // Engine v2 observe: record, then let the call through. No card, no refusal.
    // An observed secret is stored with every secret run replaced by
    // `<redacted:LABEL>`; the re-scan decides whether anything is stored at all.
    if (verdict.mode === 'observe') {
      if (usesV2()) {
        emit({ id: randomUUID(), event: 'observed', ...fields, ...payloadOf(exec, verdict, policy) });
      }
      heartbeat();
      return next();
    }

    if (verdict.mode === 'allow') {
      if (usesV2()) {
        emit({ id: randomUUID(), event: 'allowed', ...fields, quiet: verdict.quiet ?? null, ...payloadOf(exec, verdict, policy) });
      } else {
        try {
          auditV1(auditDir(), {
            ts: new Date().toISOString(),
            rule: verdict.rule,
            mode: verdict.mode,
            tool: exec?.name ?? '?',
            decision: 'allowed',
            quiet: verdict.quiet,
            target: summarize(exec),
          });
        } catch {
          // A failed audit write must not change the verdict
        }
      }
      return next();
    }

    if (usesV2()) {
      if (verdict.mode === 'deny') {
        recordRefusal(exec, verdict, fields, policy);
      } else {
        prunePending();
        const id = randomUUID();
        if (exec?.callId !== undefined) {
          pending.set(exec.callId, { id, at: Date.now(), callId: exec.callId, approvalRequestId: undefined, approvalOutcome: undefined, fields });
        }
        emit({ id, event: 'requested', ...fields, delivered: false, ...payloadOf(exec, verdict, policy) });
      }
    } else {
      try {
        auditV1(auditDir(), {
          ts: new Date().toISOString(),
          rule: verdict.rule,
          mode: verdict.mode,
          ...(verdict.severity === undefined ? {} : { severity: verdict.severity }),
          tool: exec?.name ?? '?',
          decision: verdict.mode === 'deny' ? 'denied' : 'asked',
          ...(verdict.label === undefined ? {} : { label: verdict.label }),
          // R3 logs the label only, never the value; R1/R2 log the target path or
          // command prefix so a hit can be traced later.
          ...(verdict.rule === 'R3' ? {} : { target: summarize(exec) }),
        });
      } catch {
        // A failed audit write must not change the verdict
      }
    }
    heartbeat();

    if (verdict.mode === 'deny') {
      return {
        kind: 'deny',
        reason: verdict.reason,
        info: { name: verdict.dryRun === 'required' ? 'GuardrailsDryRun' : 'GuardrailsDenied', code: verdict.rule },
      };
    }

    return {
      kind: 'ask',
      reason: verdict.reason,
      ...(displayReason === undefined ? {} : { displayReason }),
    };
  });

  // The approval service appends these two session events; `asked` carries the
  // callId, which is the only stable link back to the gate's pending entry.
  ctx.on('session/event', (session, event) => {
    try {
      const type = event?.type;
      const data = event?.data ?? {};
      if (type === 'approval/asked') {
        const entry = typeof data.callId === 'string' ? pending.get(data.callId) : undefined;
        if (entry === undefined) return;
        entry.approvalRequestId = data.id;
        byApproval.set(data.id, entry);
        emit({ id: entry.id, event: 'delivered', ...entry.fields, approvalRequestId: data.id, deliveredAt: new Date().toISOString() });
        notifier.schedule(data.id);
      } else if (type === 'approval/decided') {
        const entry = byApproval.get(data.id);
        if (entry === undefined) return;
        notifier.cancel(data.id);
        entry.approvalOutcome = data.outcome;
        emit({
          id: entry.id,
          event: 'outcome',
          ...entry.fields,
          outcome: data.outcome,
          source: 'user',
          approvalRequestId: entry.approvalRequestId,
        });
      }
    } catch {
      // Observers must never disturb the session append
    }
  });

  // A denial also reaches post-execute (as an error result), so only an
  // `allowed-once` outcome followed by this hook proves the body really ran.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    try {
      const entry = exec?.callId !== undefined ? pending.get(exec.callId) : undefined;
      if (entry !== undefined) {
        if (entry.approvalOutcome === 'allowed-once') {
          emit({
            id: entry.id,
            event: 'executed',
            ...entry.fields,
            isError: Boolean(result?.isError),
            errorCode: result?.error?.info?.code ?? result?.error?.code ?? null,
          });
        }
        forget(entry);
      }
    } catch {
      // Never change the tool result
    }
    return next();
  });

  // A self-protection root that is not the plugin is worse than none: it would
  // silently guard the wrong directory. Report it, never crash the host.
  try {
    assertSelfRoot();
  } catch (error) {
    reportPolicyProblem('self-protect-root', error?.message ?? String(error));
  }

  ctx.logger?.info?.(`guardrails: policy at ${policyPath}, audit at ${auditDir()}`);
  heartbeat();
}
