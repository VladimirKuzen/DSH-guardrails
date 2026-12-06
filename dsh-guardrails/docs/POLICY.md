# Writing a policy

The file the gate reads, what each key does, and how to change behaviour without
turning the gate off. `DETAIL.md` explains what the gate checks; this page is
about configuring it.

## Where the file lives

| Location | When it is read |
|---|---|
| `~/.dsh/guardrails/policy.json` | Always, once mounted |
| `$DSH_GUARDRAILS_POLICY` | Instead of the path above, when set |
| Plugin entry config (profile) | Merged under the file's values |

Precedence is defaults → file → plugin entry config, and the file is the only
one re-read at runtime.

## How a change takes effect

- Edits are picked up within about two seconds; no restart, no reload.
- A file that fails to parse **or** to validate is ignored and the previous good
  policy keeps applying. One `logger.warn` and one `config-invalid` record are
  written (the record says which field, e.g. `rules.quiet.enabled`).
- Saving with a BOM is fine; a BOM is stripped before parsing.
- Editing this file is itself a write into `~/.dsh`, so R1 asks for it. Removals
  with a shell tool are the same story — use the editor, then the file just
  reloads.

## The shape

```json
{
  "version": 2,
  "enabled": true,
  "auditDir": "~/.dsh/guardrails/audit",
  "audit": { "format": "v2", "maxPayloadBytes": 65536 },
  "rules": {
    "protectDshHome": { "mode": "ask", "roots": ["~/.dsh", "~/.agents"], "alwaysAskTools": ["plugin_manager"] },
    "critical": { "mode": "deny", "patterns": [], "failClosed": true },
    "destructive": { "mode": "ask", "patterns": [], "dryRun": { "enabled": false, "minChars": 400, "minStatements": 3, "dynamicTarget": true } },
    "secrets": { "mode": "ask", "patterns": [] },
    "selfProtect": { "mode": "ask", "paths": [] },
    "quiet": { "enabled": false, "defaults": { "paths": ["_scratch"], "alwaysAsk": [".git", ".", ".."] }, "workspaces": [] }
  }
}
```

`entries` is optional and left out here on purpose: it is a list with at least one item, so an empty
`"entries": []` fails validation. Add the key only together with an entry.

`version` selects the engine. `1` (or absent) is the original semantics; `2`
adds ranked resolution, `observe`, `allow` and `entries`. `enabled: false` turns
the whole gate off; prefer a narrower change.

## The five modes

| Mode | Engine | What happens |
|---|---|---|
| `deny` | v1 | Refused; the model gets the reason string, no card |
| `ask` | v1 | Card; on approval the call runs once |
| `off` | v1 | The rule does not match at all — no card, no record |
| `observe` | v2 | Recorded as `observed`, allowed, no card |
| `allow` | v2 | Recorded as `allowed`, allowed — and it can still lose to a stricter band |

`critical` accepts only `deny`, `ask` or `off`. The hard stop is not something a
policy can downgrade past "ask".

## Loosening a rule

There is no per-command exemption list. What exists, from most to least
surgical:

1. **Let workspace quiet decide.** `rules.quiet` lists the workspaces where a
   routine delete may proceed without a card (single statement, one named file,
   not recursive, no wildcard, not the quiet directory itself, not `.git`). The
   session cwd must be known and sit inside a configured workspace, and the
   target must sit below that cwd — a session in one workspace can never quiet a
   delete in another. The call is recorded as `allowed` with `quiet: "workspace"`;
   everything else still asks.
2. **Raise the dry-run threshold** or turn it off — see below. This changes how
   often a card is deferred, not what is allowed.
3. **Lower one band's mode.** `observe` records instead of asking; `allow`
   allows outright (v2 only). Do this band by band, not `enabled: false`.
4. **Narrow what a band sees** — `protectDshHome.roots`, `selfProtect.paths`,
   a workspace's own `paths`.

### Workspace quiet

```json
"quiet": {
  "enabled": true,
  "defaults": { "paths": ["_scratch", "build", "dist"], "alwaysAsk": [".git", ".", ".."], "maxTargets": 5 },
  "workspaces": [
    { "root": "D:\\work\\guardrails" },
    { "root": "D:\\work\\site", "paths": ["tmp"], "maxTargets": 2 },
    { "root": "D:\\work\\archive", "enabled": false }
  ]
}
```

- `root` is a drive or UNC path with at least two segments; `~`, `%VAR%` and
  `$env:` are **not** expanded here, because the quiet decision must not depend
  on a variable that could change between the card and the call.
- `paths` are single directory names directly under the workspace root; any file
  nested below one of them is still quiet. A file directly in the workspace root
  is never quiet — move it into a listed directory or keep the card.
- One statement may remove or move **several** files, but only as an explicit
  `-LiteralPath` list of at most `maxTargets` entries, and only when every entry stats as
  an existing regular file under the same quiet directory. A directory, a missing
  path, a wildcard, a subexpression such as `$(…)`, or a path built from a
  variable anywhere in the list turns the whole batch back into a card.
- `maxTargets` (whole number 1–20, default 5) is set per workspace, with
  `defaults.maxTargets` as the fallback; `1` keeps quiet to single targets. The
  ceiling is 20 because a longer silent batch stops being checkable in the audit;
  `doctor` warns above 10 but never fails on it.
- `defaults` supplies `paths` and `alwaysAsk` for a workspace that omits them.
  A workspace's own lists **replace** the defaults, they do not merge.
- `enabled: false` cuts quiet for that workspace only; the global `enabled` is
  still the master switch.
- An unknown cwd (no session cwd and no `workdir`) keeps quiet off and writes one
  `cwd-unknown` audit record per process, so "why did this ask?" is answerable.
- The pre-1.5.3 shape (`roots` plus shared `paths`) still decides, but it is
  deprecated: `tools/doctor.mjs` warns, and a later release will drop it.
  Translate it to `workspaces` at your convenience.
- `rules.destructive.workspaceQuiet` is **rejected** (`quiet-legacy-key`); move
  the block under `rules.quiet` and re-run the validator.

If you lower a band to `observe` or `allow` and something in it was load
bearing, put a `deny` entry back over the dangerous subset. That is the
whitelist-inversion pattern in `examples/policy/relax-with-guard.json`.

### Approval notifications

```json
"notify": {
  "enabled": true,
  "delaySeconds": 15,
  "toast": true,
  "sound": true,
  "webhook": "https://ntfy.sh/your-topic"
}
```

- Off by default. When enabled, a card still waiting after `delaySeconds`
  (default 15, `0` = immediately) shows a Windows toast; if no toast can be
  shown, a short system sound plays instead. `webhook`, when set, always gets
  one line of text.
- A toast needs an AppUserModelID, which Windows only accepts from a Start Menu
  shortcut. Run `node tools/notify-setup.mjs` once; `--status` shows whether the
  shortcut and its registry entry are present, `--remove` unregisters them
  again. Without that, the reminder quietly falls back to the sound.
- A toast plays the Windows notification sound itself, so the two never stack:
  one reminder is one sound.
- The payload names the plugin and nothing else:
  `DSH: guardrails intercepted an operation; approve it in DSH`. Rule id,
  workspace, command and paths stay in the card, so no redaction is involved.
- A card answered before the delay produces no notification at all.
- `webhook` must be `https:`; the body is `text/plain` and times out after 5 s.
- A backend failure never reaches the gate: a missing audio device, an offline
  webhook or a failed spawn is only a log line. Each attempt is also appended to
  `~/.dsh/guardrails/notify.log` (64 KB cap) so a silent failure leaves a trace.
  Clicking the toast only dismisses it; it does not open the card.

### The three-step grayscale

1. **Annotate, keep asking.** Leave the band at `ask` and add an `entries`
   `observe` entry. Cards still appear; each one records `entryId`, so you learn
   how often and where.
2. **Record only.** Lower the band to `observe`, and add `entries` `deny` for the
   subset you do not want to see at all. Now nothing asks, everything is
   recorded.
3. **Relax for real** (or fix the pattern). If the bandwidth is genuinely
   correct, `allow`; if it is too broad, change the built-in pattern and add a
   test — see `CHANGELOG.md` for why patterns are code, not config.

Approval history is the other half of the evidence: `outcome` shows whether you
said yes when asked. A rule that fires often and is approved often is usually
too broad; one approved rarely is usually doing its job.

## Tightening

`entries` with `deny` is the usual way:

```json
{
  "id": "no-force-push",
  "tool": ["pwsh", "bash"],
  "mode": "deny",
  "when": { "commandMatches": "^\\s*git\\s+push\\b[^|;]*--force" }
}
```

- `id` is what appears in the card, the audit and `check` output.
- `mode` is `deny`, `ask`, `observe` or `allow`.
- `when` needs at least one of `cwdUnder`, `targetUnder`, `commandMatches`; the
  three are ANDed. Path conditions take absolute paths (or `~` / `%VAR%`).
- `commandMatches` is a regular expression that must start with `^`; it is
  applied to shell commands only. The pattern sees the **whole command text**, so
  `^\s*git\s+push` does not match `cd repo; git push --force` — to catch a
  command in the middle, relax it after the anchor (for example `^[\s\S]*`) and
  accept that the rule no longer pins where the command starts.
- `allow` entries require a narrowing condition, and they never beat a built-in
  `ask`/`deny` — they exist to be explicit and visible in the audit, not to
  grant exemptions.

## Dry run

`rules.destructive.dryRun` decides when an ordinary (non-critical) destructive
`ask` is refused on the first attempt instead of being shown:

| Key | Meaning |
|---|---|
| `enabled` | On or off for the whole gate |
| `dynamicTarget` | Refuse when the target cannot be named (a variable the card cannot resolve) |
| `minChars` | Refuse when the command text is longer than this (default 400) |
| `minStatements` | Refuse when the command has at least this many destructive statements (default 3) |

The refusal tells the model to run a read-only listing first; the retry of the
**same** command is carded and the card says the dry run was requested. This
nudges a readable card into existence; it cannot verify that the listing ran.

## Templates

Copy, then check:

| File | Use |
|---|---|
| `examples/policy/minimal-v1.json` | Smallest working file, original semantics |
| `examples/policy/observe-first.json` | Watch package installs before deciding |
| `examples/policy/tighten.json` | Ban force-push and `.git` writes outright |
| `examples/policy/relax-with-guard.json` | Global observe, with the dangerous subset denied |

`test/examples.test.mjs` validates every template, so they cannot rot.

## Check before and after

```
node tools/check.mjs --policy path/to/policy.json --validate
'{"command":"Remove-Item D:\\work\\a.txt -Force"}' |
  node tools/check.mjs --tool pwsh --args - --json
```

On Windows PowerShell the arguments have to come through stdin; PowerShell re-quotes inline arguments.

The first answers "is this file valid" (exit 0 valid, 1 not). The second answers
"what would the gate do right now" without touching the audit — the same
`evaluate()` the host uses. Use `--cwd` to reproduce a workspace-scoped answer.

## Common mistakes

| Mistake | Result |
|---|---|
| `allow` with `version: 1` | Whole file rejected (`allow-requires-v2`); last good policy keeps running |
| `observe` with `version: 1` | Same (`observe-requires-v2`) |
| `entries` with `version: 1` | Same (`entries-require-v2`) |
| `rules.destructive.workspaceQuiet` present | Rejected (`quiet-legacy-key`); move it to `rules.quiet` |
| `workspaces` and `roots` both present | Rejected (`quiet-roots-paths-conflict`) |
| `quiet.enabled: true` without a workspace | Rejected (`quiet-workspace-shape`) |
| A quiet path with a separator (`a\\b`) | Rejected (`quiet-workspace-shape`); `paths` holds single segments |
| `selfProtect.mode: "off"` | Rejected (`self-protect-not-disableable`) |
| `critical.mode: "observe"` | Rejected (`critical-mode-invalid`) |
| A regex without `^` | Rejected (`command-matches-unanchored`) |
| A relative path in `when` | Rejected (`path-shape`) |

## Limits worth knowing

`observe` and `allow` do not make the gate safer; they make it quieter. Nothing
here is a sandbox: a process outside the host, or a command that is obfuscated
past the parser, is out of scope. `docs/DSH-API.md` lists what the plugin
depends on and what happens if the host changes it.

The deprecated `roots` shape is the exception to "a quiet directory stays
narrow": its `paths` are checked against the first segment below `roots`, so a
`paths` entry that names a workspace directory quiets everything below that
workspace. The deprecated shape also compares cwd with `roots` only, not with
the target's workspace — the `workspaces` shape closes both gaps. If quiet
matters to you, migrate.
