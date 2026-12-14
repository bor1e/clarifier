---
description: "Turn remaining [NEEDS CLARIFICATION] markers and open points in spec.md into one offline RACI HTML page for non-Git stakeholders"
---

# Clarifier: Generate Stakeholder Open-Points Page

Triggered automatically after `/speckit.clarify` (via `hooks.after_clarify`) or invoked directly as `/speckit.clarifier.page`.

## User Input

`$ARGUMENTS` (optional path to `spec.md`; if empty, use the active feature's `spec.md` under `specs/*/spec.md`).

## Steps

### 1. Check Whether Any Non-Developer Clarifications Remain

Inspect the target `spec.md` for:
- `[NEEDS CLARIFICATION: ...]` markers
- Unresolved `## Open Questions` / `## Offene Fragen` / `### Edge Cases` bullets
- Statements that cannot be tested without a business, product, or architecture decision

If **zero** open points remain, tell the user `spec.md` has no remaining open points and is ready for `/speckit.plan`. Stop here.

### 2. Locate Clarifier Scripts & Config

Check if `.specify/extensions/clarifier/clarifier-config.yml` exists (`context_path`, `lang`, `output_dir`, `output_filename`). Defaults:
- `context_path`: `.specify/extensions/clarifier/context.json` (or an existing `context.json` in the repo)
- `lang`: `en`
- `output_dir`: `<feature-dir>/clarifications`
- `output_filename`: `open-points.html`

Use the installed extension scripts if present under `.specify/extensions/clarifier/scripts/` (or `./scripts/` inside this repo); otherwise run via `npx github:bor1e/clarifier`.

### 3. Scaffold Starter JSON

Run `init-case.mjs` (passing `--context <context_path>` if a team `context.json` already exists):

```bash
node scripts/init-case.mjs <spec.md> --out-dir <feature-dir>/clarifications --lang <lang>
```

### 4. Refine `spec.json` Before Compiling

Update `<feature-dir>/clarifications/spec.json` strictly following `schema/spec.schema.json` and `AGENTS.md`:
- Keep unique topics (`topic || id`) `<= openCount + unprovableCount`.
- Replace placeholder options with **2–4 concrete options** grounded in `spec.md`.
- Set `"proposal": null` on fact questions (formats, naming, external rules); provide `"reason"` whenever `"proposal"` is set.
- Assign **exactly one `"A"` decider** per question; never assign `"A"` or `"R"` to `"isPlatform": true` parties.
- Add `"mootWhen": { "id": "<parent-id>", "eq": "<optionIndex>", "reason": "..." }` for dependent questions.

### 5. Compile & Validate Offline HTML

`build.mjs` validates all schema and RACI invariants automatically:

```bash
node scripts/build.mjs <context.json> <feature-dir>/clarifications/spec.json -o <feature-dir>/clarifications/open-points.html
```

### 6. Hand Off to Stakeholders

Report the generated `open-points.html` path, run `node scripts/recipients.mjs <feature-dir>/clarifications/open-points.html --json` to resolve the relevant RACI stakeholders and their `emails` (asking the user if `missingEmails` is non-empty rather than guessing addresses), and remind the user:
- Send/email a clean copy (or hosted `?role=<ID>` Solo link) to each relevant player, or host on your Intranet/Teams (note that SharePoint Online often forces downloads and corporate mail gateways may block `.html` attachments).
- Stakeholders can click **Copy reply** (readable summary + `CLR1:...:CLR` code for email/Teams/Slack) or **Save HTML copy** (`.html`).
- Once replies return, run `/speckit.clarifier.merge <replies...>` before `/speckit.plan`.
