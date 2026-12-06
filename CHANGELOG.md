# Changelog

**English** | [中文](CHANGELOG.zh-CN.md)

Notable changes to the guardrail, newest first. Versions follow `dsh-guardrails/package.json`.

## [1.5.4] — 2026-12-06

- Version 1.5.4.
- Added `rules.notify` (off by default): when an approval card is still waiting after `delaySeconds`
  (15 by default), a Windows toast reminds you; if no toast can be shown, a short system sound plays
  instead, and `webhook` (when set) always gets one generic line. The payload names the plugin only, so
  command text, paths and secrets never leave DSH; an answer that arrives inside the delay cancels the
  reminder. Toasts need an AppUserModelID, so run `node tools/notify-setup.mjs` once; it creates the
  "DSH Guardrails" Start Menu shortcut (double-clicking it explains itself and waits for a key) and the
  registry entry, `--status` reports both, `--remove` takes them away. Without it the reminder falls
  back to the sound. A toast uses the Windows notification sound, so the two never stack, and clicking
  one only dismisses it. Config errors are reported as `notify-shape`, and each attempt is traced in
  `guardrails/notify.log` (64 KB cap) so a silent audio device leaves a trace. `docs/POLICY.md`
  documents the fields. 495 assertions across 21 test files.
- Replaced the four policy templates with two that match the current schema:
  `examples/policy/minimal.json` (smallest working v2 file) and `examples/policy/full.json`
  (workspace quiet with `maxTargets`, notification settings, one `observe` and one `deny` entry).
  The old files predated both features and would have taught a stale shape.

## [1.5.3] — 2026-12-01

- Version 1.5.3.

- Workspace quiet is now per workspace: `rules.quiet.workspaces` lists `{ root, paths?, alwaysAsk?,
  enabled? }`, and `defaults` supplies `paths`/`alwaysAsk` for a workspace that omits them. A quiet hit
  requires a known session cwd inside a configured workspace **and** a target below that cwd, so a
  session in one workspace can no longer quiet a delete in another; an unknown cwd keeps quiet off and
  writes one `cwd-unknown` audit record per process.
- Quiet can now clean up **several** files in one statement, conservatively: only an explicit
  `-LiteralPath` list of at most `maxTargets` entries, and only when every entry stats as an existing
  regular file under the same quiet directory. A directory, a missing path, a wildcard, a
  subexpression, or any operand that cannot be resolved turns the whole batch back into a card; without
  `-LiteralPath` a list still asks. `facts.targetCount`/`facts.targets` expose the operands to the
  decision.
- `maxTargets` is configurable per workspace (`defaults.maxTargets` is the fallback): whole number 1–20,
  default 5, where 1 keeps quiet to single targets. `doctor` warns above 10 without failing.
- `rules.destructive.workspaceQuiet` is rejected (`quiet-legacy-key`); the pre-1.5.3 `roots` shape still
  decides but is deprecated and `doctor` warns about it. `docs/POLICY.md` documents the new fields and
  the migration.
- 471 assertions across 19 test files; a 1.5.2 → 1.5.3 upgrade drill in a throwaway `DSH_HOME` (41/41
  files byte-identical, policy hash unchanged, doctor green). `pnpm pack` carries 41 entries (about
  87 KB).

## [1.5.2] — 2026-11-21

- Version 1.5.2. Nothing under `lib/`, `rules.js` or `index.js` changed: this release adds tooling,
  documentation and a release gate, not gate semantics.
- New `tools/doctor.mjs`: a read-only, offline installation check. It reports a duplicate install (two
  dependency names on one copy, or two copies claiming the package), a `loaded.json` that does not match the
  installed version or a `surface` other than `ok`, a policy file that no longer validates, and a broken audit
  hash chain. `--deep` additionally lists bundles whose source mentions `tools/pre-execute` as **suspected**
  listeners; those findings never change the exit code. Exit `0` when every deterministic check passes, `1`
  when one fails, `2` on a usage error; a missing policy file is a warning (built-in defaults in use).
- Doctor now runs when the profile reaches it through a junction (the Windows `link:` development
  install): the entry-point check compares real paths instead of URL spellings, so the tool no longer
  exits `0` without printing anything.
- README gained an **Updating** subsection (an update replaces the installed version, leaves `policy.json` and
  `audit/` alone, and is verified with doctor) and a **Check the installation** section for doctor; the
  repository layout lists the new tool.
- The 1.5.2 release gate now includes an upgrade drill: install 1.5.1 into a throwaway `DSH_HOME`, update it
  to 1.5.2, and require doctor to stay green (`design/v1.5.2-self-check.md` §10). Doctor is also part of the
  drill's evidence, not just of the drill.
- `pnpm pack` carries 41 entries (about 79 KB), `tools/doctor.mjs` included, with no `test/` or `design/`
  files; checked against §10-A of the self-check, whose tarball now reports version 1.5.2.
- Install is now documented as **Plugins → Add plugin → paste the package name**, which is how a clean machine
  was verified on 2026-11-18: no shell, no `PATH` problem, and the same dialog also accepts a Git address or a
  local directory. The CLI (`dsh plugin …`) stays as the alternative, with a note that the desktop installer
  does not put `dsh` on `PATH` and that the copy under `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\
  runtime\cli\bin\dsh.cmd` may need the runtime unpacked first (untested). Uninstall gained the matching
  "remove it from the Plugins page" path.
- The mount check (`loaded.json`: fresh mtime, matching version, `surface`) is now its own heading instead of the
  last step of the checkout path, so people who install from the Plugins page can find it; the development
  section notes that `npm test` is only a chain of `node test/<file>.mjs` for machines without `npm`.

## [1.5.1] — 2026-11-18

- Published to npm as `@vladimirkuzen/dsh-guardrails@1.5.1` (MIT, no runtime dependencies). The tarball
  carries `README.md`, `LICENSE`, `docs/`, `examples/`, `tools/`, `i18n/`, `locale/`, `icon.svg` and
  `cordis.patch.yml` — 40 entries, no `test/` or `design/`.
- Release paperwork: [SECURITY.md](SECURITY.md) states supported versions (`1.x`; Windows-only out of
  scope), what counts as a bypass, what is a documented limit, and that reports go through GitHub's
  private advisory instead of a public issue. [CONTRIBUTING.md](CONTRIBUTING.md) has the ground rules,
  the file map, the six steps for adding a rule, and the rules for changing `policy.schema.json`.
- New `test/docs.test.mjs`: `i18n/en.json` and `i18n/zh.json` must carry the same keys and the same
  `{placeholder}` sets, and every relative link in the Markdown tree must resolve. The link test asserts a
  minimum number of links scanned, so a walker that silently matches nothing fails instead of passing.
- No machine-local paths remain in tracked files: the README's `quiet` example, the `design/` notes and
  three test files now use `D:\work\...`, `%USERPROFILE%\...` or `%LOCALAPPDATA%\...` placeholders.
  `test/self-protect.test.mjs` derives the workspace from the checkout (the parent of `pluginRoot()`)
  instead of hard-coding it, so the case no longer depends on where the repository lives.
- `README.md` / `README.zh-CN.md` no longer call the plugin "pre-1.0", and the test-file count in the
  development section now matches reality: 18 files, 416 cases.
- `design/p4-release.md` records the four decisions, the stages, the history rewrite and the evidence behind
  each claim.
- Package metadata: `repository` (with `directory: "dsh-guardrails"`, since the package sits in a
  subdirectory), `homepage` and `bugs` point at the GitHub repository. `private` stays on until the
  repository becomes public, so nothing is publishable yet. The README now names the host version this was
  tested on: DSH desktop `0.2.2-rc.1`.
- The package name is `@vladimirkuzen/dsh-guardrails`. The planned scope (`@vlad`) is taken on npm — both the
  user name and the organisation — so the name changed before the first publish, while no version was public
  yet. `cordis.patch.yml` moved with it; the plugin `id` stays `guardrails`, so audit records and policy files
  are unaffected.
- `dsh-guardrails/` now ships its own `README.md` and `LICENSE`. npm only includes files from the package
  directory, so the tarball previously carried neither the readme the npm page renders nor the license text.
  `pnpm pack` now shows 40 entries, with no `test/` or `design/` files.
- CI: `.github/workflows/test.yml` runs the suite and the `check` CLI smoke (`git reset --hard` must exit 2) on
  `windows-latest` with Node 24. Both actions are pinned to commit SHAs, and there is no install step because
  the package has no dependencies.
- The first CI run is green (2026-11-17), which also shows `npm test` behaves the same under real npm as under
  the bundled Node used locally.
- The install section is followable on a clean machine: it starts with `git clone`, and the `pnpm install` step
  calls the pnpm that DSH ships (`~/.dsh/dsh-runtimes/*/dependencies/pnpm`), because neither `pnpm` nor `node` is
  on `PATH` after a plain Windows install. The same section now says the runtime is unpacked lazily, and what to
  copy when it never appears.
- Every `entries` sample in `README.md`, `README.zh-CN.md`, `docs/POLICY.md` and `docs/POLICY.zh.md` used a
  `commandMatches` regex without the leading `^` the validator requires, so pasting it produced
  `config-invalid` and the entry never fired. The samples are anchored, `docs/POLICY*.md` explains that the
  pattern sees the whole command text, and `test/docs.test.mjs` now checks both the anchoring of every sample
  and that the versioned policy block in each README passes `validatePolicy`.
- R1 reads the targets carried inside `apply_patch` text — the `*** Add|Update|Delete File:` header and the
  `*** Move to:` destination — and checks them against `~/.dsh` and `~/.agents` exactly like a `write` to that
  path. A patch that rewrote `~/.dsh/guardrails/policy.json` used to return `allow`; it now asks. This is a
  deliberate tightening: a v1 policy can gain a card, never a silent allow.
- Self-protection reads `*** Move to:` too. Until now only the file headers were scanned, so a patch that just
  renamed a file into the plugin source was not seen.
- The README and `docs/POLICY*.md` samples are pasteable on Windows: `check` arguments go through stdin
  (`--args -`), because PowerShell re-quotes inline JSON, and the policy skeleton no longer shows
  `"entries": []`, which the schema rejects. `test/docs.test.mjs` now validates every policy sample in the
  shipped docs and requires every `check.mjs` sample to pass its arguments through stdin.
- `README.md` names the host it was verified on: developed against DSH desktop `0.2.2-rc.1`, verified on a
  clean machine with `0.2.2-rc.3`.
- Seven `knownGap` entries remain in the contract table (`gap-apply-patch-delete-dsh` became an ordinary case);
  416 assertions across 18 files.

## [1.5.0] — 2026-11-17

- Documentation set: [docs/POLICY.md](dsh-guardrails/docs/POLICY.md) covers the modes, `entries`, the
  three-step way to loosen a band and the templates; [docs/ARCHITECTURE.md](dsh-guardrails/docs/ARCHITECTURE.md)
  is the file map, the per-call path and where state lives; [docs/DSH-API.md](dsh-guardrails/docs/DSH-API.md)
  lists every host interface this depends on, what breaks when one moves, and the five checks after a DSH
  upgrade. `README.md` was rewritten for v2 and now opens with a documentation map; the layout section
  names `lib/`, `docs/`, `i18n/`, `examples/` and `locale/` (the last one is plugin metadata the host
  reads — keep it).
- Policy templates under `dsh-guardrails/examples/policy/` (`minimal-v1`, `observe-first`, `tighten`,
  `relax-with-guard`) are shipped in the package and validated by `test/examples.test.mjs`, so they cannot
  drift from the schema.
- `loaded.json` records `surface: "ok" | "degraded"`. When `ctx.on` is missing the mount writes the
  degraded state, logs one error and returns instead of pretending to be mounted — a host shape change now
  shows up instead of looking healthy.
- `cwdUnder` entries read the workspace from the session header (`session.header.cwd`; `meta.cwd` and a
  shell call's `workdir` are the fallbacks). It used to read `session.cwd`, which this host never populates,
  so a `cwdUnder` entry was silently inert. When a cwdUnder entry exists but no cwd can be resolved, one
  `config-invalid` record now says so instead of staying quiet.
- `config-invalid` audit records keep `reason` and `detail`. They were being dropped by the writer's field
  whitelist, leaving a record that said something went wrong but never what.
- The card follows a literal held in a variable: `$p = 'D:\work\a.txt'; Remove-Item $p` now names
  `D:\work\a.txt` (and no longer asks for a dry run) instead of reporting an unnamed target. An `$env:`
  value is still not guessed — it is not written in the command.
- Workspace quiet now lives at `rules.quiet`; `rules.destructive.workspaceQuiet` keeps working as an alias
  (a file that sets both is refused, so there is never a question of which copy wins). The setting decides
  whether a card is shown at all, so it is not a property of the destructive matcher. An `observe` entry
  matching the same call no longer switches quiet off: weaker matches are recorded in `reasons`, they do
  not veto.
- R1 self-protection (`rules.selfProtect`): a write, or a shell command carrying a write verb, that targets
  the plugin's own directory (plus any extra root in `paths`) now asks before running. `apply_patch` is
  covered as well by reading its `*** Update File:` targets out of the patch text. The mode accepts only
  `ask` or `deny`: a switch that the file it protects could turn off is not a gate. It raises the cost of
  editing the gate through a tool; it is not a sandbox — hand edits, other processes and an `fs` write
  inside the plugin still bypass it.
- Policy files are validated against `policy.schema.json` before they are merged: unknown keys (typos) are
  rejected, `version` above 2 is refused, and a file that fails validation is ignored — the previous good
  policy stays live, with one `config-invalid` audit record instead of a silently weakened gate.
- The policy schema ships in the package (`files`), so an installed copy can validate too.
- Optional dry run before an unreadable destructive command (`rules.destructive.dryRun`, off by default):
  when the target is a variable, the command is long, or it chains several destructive steps, the first
  attempt is refused with an instruction to list the exact paths first; the retry — same session, same
  command shape — is carded as usual, with `dry run was requested first` on the card. It is a nudge: a
  retry clears it and the gate cannot tell whether a listing was produced.
- The card now names the worst destructive action in a command instead of the first one recognized:
  `New-Item … ; Remove-Item …` reads as a delete rather than "create directory". A target set by a variable
  is reported as such (`target set by a variable`, or `see the read-only listing above` after a dry run)
  instead of the target segment disappearing.
- Policy engine v2 (`"version": 2`): every rule that matches is now collected, ranked
  (`deny` > `ask` > `observe` > `allow`) and resolved to one winner instead of stopping at the first band.
  `version: 1` files take the old path unchanged.
- `observe` records a hit without blocking or carding (`event: "observed"`); `allow` lets a block through and
  records `event: "allowed"`. Both exist only under `version: 2`; under `version: 1` `observe` is rejected at
  load time and `allow` is still treated as `ask`.
- Custom `entries`: a tool plus conditions (`cwdUnder` / `targetUnder` / `commandMatches`, all must hold) plus
  a mode. They rank with the built-in rules, so an `entries.deny` can tighten a block that was lowered, while
  `entries.allow` never clears a built-in hit. The card says the rule in words; the audit keeps `rule: "E"`
  and `entryId`, plus every hit in `reasons[]` (at most 8).
- A secret that was seen anywhere in the call keeps the R3 payload shape (hash only, no stored text) even when
  a stricter rule wins the ranking.
- `selfProtect` accepts `observe` under `version: 2` as a development truce: edits to the gate's own source are
  recorded instead of carded. `off` and `allow` remain rejected — the switch a protected file could turn off is
  not a gate — and this is not a mode to ship in.
- Shell writes to a protected path are caught even when the path reaches the write verb through a variable or a
  later statement: the same-statement rule missed two real `policy.json` writes on 2026-11-17 (no audit record at
  all, only the sandbox approval). `WriteAllText` and friends now count as write verbs too.
- A protected path counts only as the operand of a write verb: the check parses statements, finds each write verb,
  and resolves its own arguments (a literal path, or a variable assigned one earlier). A path that merely appears
  in the command is no longer a target, so `& "…\.dsh\…\node.exe" x.mjs; Set-Content out.txt` and
  `Get-Content .dsh\…; Set-Content $env:TEMP\out` stop carding, and the card stops naming a program as the object
  being written (five such cards on 2026-11-17). The `±400`-character window that produced them is gone.

- `dsh-guardrails check` (also `node tools/check.mjs`) answers "would this call be stopped?" with an exit
  code — `0` allowed, `2` would be carded, `3` refused, `1` usage or policy error — through the same engine and
  the same quiet step the host uses. `--args -` reads the arguments from stdin (PowerShell mangles inline
  JSON), `--cwd` sets the base for relative paths, `--json` prints the winner plus `reasons[]`. It writes no
  audit records: it is a question, not a call.
- The workspace-quiet decision moved into `lib/finalize.js`, shared by the host, the contract runner and the
  CLI, so those three cannot drift apart again.
- `test/engine-v2.test.mjs` was missing from the `npm test` chain; its 17 tests are wired in now, and the CLI
  replays the whole contract table as a second runner.
- A secret is never hashed: a hash of a low-entropy secret (`password=hunter2`) is a dictionary oracle, so a
  secret record now carries `payloadBytes` only. Under `observe` the secret run is replaced by
  `<redacted:label>` before the payload is written, a re-scan that still matches drops the payload entirely,
  and `redacted` records which shapes were removed (`lib/redact.js`, `test/redact.test.mjs`).
- `reasonsTruncated` marks a record whose `reasons[]` was cut at 8, so a reader can tell "one band matched"
  from "ten did".

## [1.4.0] - 2026-11-15

- Optional workspace quiet (`rules.destructive.workspaceQuiet`, off by default): a shell call that deletes
  or moves exactly one target, with no `-Recurse` and no wildcard, at an absolute path under one of the
  configured `roots` and under one of the `paths`, is allowed without a card. `-Force` is fine when those
  hold. R1, R3 and the critical tier are untouched, and any other shape still asks.
- A silent allow is recorded as an `allowed` event (with `quiet: "workspace"` and the payload), so the
  audit still answers "what was allowed without asking" in v1 mode too.
- If the session cwd is known and outside `roots`, quiet turns itself off and writes one `config-invalid`
  record; when no cwd is known that cross-check is skipped and the absolute roots decide alone.

## [1.3.2] - 2026-11-15

- Audit records now carry `cwd` plus `cwdSource` (`session`, `tool` or `null`): the session working
  directory when the session has one, otherwise the shell tool's explicit `workdir`. The host process
  directory is deliberately never used — it is the install directory, not the workspace.

## [1.3.1] - 2026-11-15

- Fix the hash chain: `canonicalJson` now mirrors `JSON.stringify` for undefined values, so a record whose
  `facts` carried an empty `severity` no longer fails verification after it is read back from disk. The
  first live run exposed this — records written by 1.3.0 fail `--verify` and should be rotated.
- Regression test: a record with undefined fields still verifies after a JSON round-trip.

## [1.3.0] - 2026-11-15

- Audit rewrites itself as an event stream (`audit/v2/`): `requested` at the gate, `delivered` when the
  approval service accepts the question, `outcome` when the user or the guard decides, `executed` when an
  approved call really ran. The old single-file log stays readable; `audit.format: "v1"` falls back to it.
- The whole command text is stored under `payload/`, so "what exactly ran" is answerable later; secrets
  keep only the SHA-256. Targets are truncated by code point, not by byte.
- Records form a hash chain (`chain.json` + `prevHash`); `tools/audit-report.mjs --verify` detects an
  edited or truncated line, and `--stats` / `--show-payload` read the stream offline.
- One README for the repository: the plugin-level README was removed, and the root README now covers
  installation, rules, and layout. Package `files` no longer lists it.
- Design notes moved from `docs/` to `design/`, so the root folder no longer collides with the plugin's
  `dsh-guardrails/docs/` (the source of the plugin detail page).
- MIT license added; bilingual file headers, inline comments are English only.

## [1.2.3] - 2026-11-15

- Rules split into modules under `dsh-guardrails/lib/rules/` (`kit.js`, `r1-home.js`, `r2-destructive.js`,
  `r3-secrets.js`); `rules.js` keeps only the ordered dispatcher and the critical fallback. No behavior change.
- Precedence tests lock the order: R3 → R1 → R2 critical → R2 destructive.

## [1.2.2] - 2026-11-15

- Card warnings when the target is only partly visible: `reg import` / `load` / `restore` name the script
  file but not its contents; wildcard registry paths warn that the scope is unknown.

## [1.2.1] - 2026-11-15

- Registry cards show the registry key as the target instead of a flag such as `\v`.
- Reversibility is decided per verb: `reg add` reports "recovery method not assessed", while
  `reg delete` / `reg import` stay irreversible.

## [1.2.0] - 2026-11-15

- New critical tier (severity `critical`), refused without a card: formatting or partitioning a disk,
  `diskpart /s`, boot configuration writers, deleting `HKLM\SYSTEM` or `HKLM\SAM`, writes/deletes/moves
  under `%SystemRoot%` or `%ProgramFiles%`, and `takeown` / `icacls` aimed at those roots.
- Commands are unwrapped before matching: `cmd /c`, `powershell -Command`, `Start-Process`, and absolute
  tool paths. `regedit /s` is treated as critical because its script cannot be inspected.
- `rules.critical.failClosed` (default `true`): when evaluation throws on a call that looks critical, the
  call is refused without a card instead of being let through.
- R2 extended to registry writes, service creation/configuration, scheduled tasks, firewall and
  protection settings, `chkdsk /f`, `dism /remove-*`, and `sfc /scannow`.

## [1.1.0] - 2026-11-14

- Approval cards are built from collected facts plus localized text (zh / en), instead of one inline
  string per rule.
- Audit entries record the severity of critical hits; the heartbeat version is read from `package.json`.
