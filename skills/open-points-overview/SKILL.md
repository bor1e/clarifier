---
name: open-points-overview
description: "Clarifier: turns open points of any plan.md, Spec Kit spec, or OpenSpec proposal into one self-contained HTML page on which each party selects answers and sends them back. Uses a reusable team context.json plus a per-plan spec.json. Triggers on: 'overview for the business department', 'open questions page', 'who decides what', 'RACI for the open points', 'make the spec ready for implementation'."
version: 4.3.0
---

# Clarifier — Open Points Overview (Two-Layer Model)

A `plan.md` or spec with open points cannot be implemented safely — especially when an AI coding agent implements after release. Clarifier turns open points into one offline HTML page where each party answers its questions with a click, and merges returned replies back into a decision patch.

The page is a reading version of the spec. It adds no requirement and decides nothing.

## Two-Layer Architecture

1. **`context.json` (`schema/context.schema.json`, defined once per team/project):** Roles, colors, platform flags (`isPlatform`), optional `role`/`job`/`contact`/`emails`/`consultWhen` triggers, ordered `principles` (priority hierarchy), optional `defaultRule` (burden of proof), language (`de`/`en`), and environment constraints. Reused unchanged across every `plan.md`.
2. **`spec.json` (`schema/spec.schema.json`, generated per `plan.md` / feature set):** Only the open points, options, reasoned proposals, RACI assignments, declarative `mootWhen` branching, optional `groups[].scenarios` (for multi-Use-Case business specs), and optional `comparison` cards.
3. **Scaffold, Compile, Distribute & Merge:**
   - Scaffold starter files: `node scripts/init-case.mjs <plan.md|spec.md|proposal.md> [--lang en|de] [--context <context.json>]`
   - Build (auto-validates): `node scripts/build.mjs context.json spec.json -o open-points.html`
   - Resolve relevant recipients & emails: `node scripts/recipients.mjs [--json] [--roles A,R,C] open-points.html`
   - Merge returned replies: `node scripts/merge-answers.mjs [--json|--copilot-prompt] open-points.html [reply.html|reply.txt ...] [--code "CLR1:..."]`

## Lifecycle Boundary (Start to End)

- **Starts:** When a `plan.md`, Spec Kit `spec.md` (`[NEEDS CLARIFICATION]`), or OpenSpec `proposal.md` has unresolved open questions or untestable statements.
- **Ends:** When `merge-answers.mjs` reports `0` open and `0` conflict items, the resolved decisions are folded back into the source spec (`plan.md` / `spec.md` / `proposal.md`), and ephemeral `spec.json` / `*.html` files are removed or archived before implementation / OpenSpec archive.

## Activation

Trigger this protocol when:
- User request contains: "overview for the stakeholders", "open questions", "who must answer what", "RACI", "ready for implementation"
- The context indicates: a `plan.md`, Spec Kit `spec.md`, OpenSpec `proposal.md`, or feature set exists and lists open points, `[NEEDS CLARIFICATION]`, `TODO` entries, or untestable statements

---

## Protocol / Workflow

1. **Reuse or create `context.json` (conform to `schema/context.schema.json`).**
   - Look for an existing `context.json` in the project first; do not reinvent roles or colors per feature.
   - Merge parties that the reader sees as one party. Ask the user when unsure who is who. Do not guess a team's role from its name.
   - Mark any central platform/ops team with `"isPlatform": true` and give it no product requirement questions (only `C` where build/deployment changes).
   - Optionally capture standing **`principles`** in strict priority order (index `0` wins), **`defaultRule`** (burden of proof), **`consultWhen`** triggers on governance/compliance/platform parties, and **`emails`** (`string[]`) / **`contact`** on parties so agents can email the form to the relevant players (never guess missing email addresses).
   - Ask who implements. If an AI implements after release, assign no question to a development team: the code answers questions about built behaviour.
   - Include environment constraints in `context.constraints` and state `context.assignmentNote` when RACI is a proposal.

2. **Filter & count the open points of the spec.**
   - **Disputed & relevant only:** Skip questions whose answer would not change what gets built or approved.
   - **Zero-discretion check:** If law, policy, or a contract leaves only one lawful/valid option, record it as a constraint rather than creating a multiple-choice question.
   - **Reversibility triage:** Keep easily reversible choices low-friction unless a provisional step creates irreversible facts (e.g., external data transfer).
   - Write down `openCount` (open points) and `unprovableCount` (statements that cannot be tested). These numbers are the limit for `spec.json`. The page gets no topic that the spec does not have.

3. **Find branch-controlling questions (`mootWhen`).**
   - Look for questions whose answer decides whether downstream questions exist (for example: two designs or sync vs. async).
   - Add `"mootWhen": { "id": "<parent-id>", "eq": "<optionIndex>", "reason": "..." }` (or an array of rules) on dependent questions so they dim automatically when resolved and are automatically surfaced at the top of Overview while open.

4. **Write each open point as a closed question in `spec.json` (conform to `schema/spec.schema.json`).**
   - Bootstrap standard specs (`[NEEDS CLARIFICATION: ...]`, `## Open Questions` / `## Offene Fragen`, or `- OQ-1:` / `- Q-1:`) with `node scripts/init-case.mjs <input.md>` (it fails loudly if none match; generate `spec.json` directly here for custom prose formats).
   - Give two to four complete, selectable `options`. ("Other", "Needs discussion", "Not my decision", and a multi-line note field are added automatically by the template.)
   - Add `context` naming what the sources say, with the source. Do not add what no source says.
   - Optionally attach `"links": [{ "label": "...", "url": "https://..." }]` on top-level `spec`, `groups[]`, `questions[]`, or `comparison.cards[]` to point to Figma, Jira, Confluence, GitHub, GitLab, or Azure DevOps (`http://`/`https://` only; platform badges auto-detect by URL with optional `kind` override). Keep links as backup evidence only — never use `<iframe>` embeds, and keep every question answerable for stakeholders who lack tool access.
   - Optional `"contact"` strings and `"emails"` arrays on `context.parties[]` render beneath the role in `#raci` (with `mailto:` links for valid emails; strip both in anonymised copies).
   - Optional `comparison.cards[]` compare design options cleanly using `title`, `summary`, `bullets[]`, `links[]`, and `image: { "src": "./path.png", "alt?": "...", "caption?": "..." }` (`build.mjs` inlines local `.png`/`.jpg`/`.webp`/`.gif`/`.svg` images inside the project directory into `data:image/...;base64,...` at compile time).
   - If one open point contains more than one question, divide it into sub-questions sharing the same `"topic"` ID and register the topic title in `spec.topics`.

5. **Recommend, with a reason, where a recommendation is possible.**
   - Set `"proposal"` to the 0-based index and explain why in `"reason"` (1–2 sentences), citing `context.principles` / `context.defaultRule` where relevant.
   - Set `"proposal": null` for a question about a fact (a format, a name, a rule that exists somewhere) and state who knows the fact.
   - A proposal is never a requirement.

6. **Assign exactly one deciding party (`A`) per question.**
   - Use `A` (decides, exactly one), `R` (supplies the answer), `C` (consulted before), `I` (informed).
   - Group questions by reading order (`spec.groups`) while preserving the spec ID in `"ref"`.

7. **Build and validate one self-contained HTML file.**
   - Run `node scripts/build.mjs <context.json> <spec.json> -o <output.html>`.
   - `build.mjs` injects `{ context, spec }` into `template/overview.html` and runs `validatePayload` automatically (no external scripts/fonts, one color per party, topic limit respected, exactly one `A` per question, no `A`/`R` on platform teams, valid acyclic `mootWhen` references).

8. **Verify, distribute & handle the return trip.**
   - Run `node scripts/recipients.mjs <output.html> [--roles A,R,C] [--json]` to list only the RACI parties assigned to this spec, their `emails`, their question IDs, and `?role=<ID>` solo hints. If `missingEmails` is non-empty, ask the user for the missing addresses — never guess or invent emails.
   - Question cards open in **Workshop mode** by default (facilitator enters their name once and closes decisions across `A` roles); async stakeholders switch to **Solo mode** (or open `?solo=1` / `?role=<ID>`), pick their role + name, and click **Copy reply** (`CLR1:...:CLR`) or **Save HTML** (`#saved` embed via File System Access API or download fallback).
   - When replies return, run `node scripts/merge-answers.mjs [--json|--copilot-prompt] open-points.html [reply.html|reply.txt ...] [--code "CLR1:..."]` to resolve each decider's (`A`) or named facilitator's answer, respect `mootWhen` muting, preserve note-only comments, flag `Needs discussion` / `Forward` items, surface conflicts, and patch `plan.md`. Then rebuild until zero open points remain.

9. **Keep the page to its purpose.** Process rules (release flow, git versioning) belong in `README.md`, not in the generated HTML.

10. **Anonymise with a script, if the page is to be shared publicly.**
    - Replace identifying terms via a deterministic mapping table, strip links/images/contacts/emails, fail on missing replacements, and check against a forbidden-terms list.

---

## Error Handling / Edge Cases

- **The page has more questions than the spec has open points**: valid only when split into sub-questions under a shared `topic` ID (`topics.size <= openCount + unprovableCount`). Otherwise remove or report as a new open point for the spec.
- **A reader says two parties are the same**: merge them in `context.json` and take the highest RACI letter per question (`A > R > C > I`).
- **No source says who decides**: propose an assignment, explain it in `context.assignmentNote`, and ask the user to confirm.
- **Wrong decider assigned / external owner**: from the compact 1-line card action bar, click **Forward** (`o: "r"`, `rk: "A"`) and pick a team from `context.json` or choose **Other person / role...** (`__other__`) for an ad-hoc assignee. `merge-answers.mjs` keeps the item `open` and raises a reassignment warning so you can update `raci` in `spec.json` and rebuild.
- **Stakeholder or facilitator needs a follow-up / comment without voting**: click **Needs discussion** (`o: "d"`, stays open) or expand **Note** without picking an option (`o: ""` + `n` — preserved in `comments` and `resolved[].note`).
- **Async self-service vs. live workshop mode**: pages open in **Workshop mode** (`S.iv = true`) by default for live refinement calls; a BA/RE/interviewer outside `context.json` enters their name once (`Facilitator` / `Moderator`), filters by role, Use Case, or **Fact questions only (N)**, and closes decisions across deciding roles (`byFacilitator: true`, `clarified by <Name>`). Share `?solo=1` (or `?role=<ID>`) or toggle **Solo mode** in the sidebar footer for individual async stakeholder replies (any `A`-vs-facilitator disagreement surfaces as an `exit 2` conflict in `merge-answers.mjs`).
- **Corporate email blocks `.html` attachments or SharePoint forces downloads**: share via an approved intranet web host or ask respondents to click **Copy reply** (`CLR1:...:CLR`) and paste into email/Teams/Slack (no `.html` return attachment needed).
- **An answer comes back**: answers update `plan.md` / the spec, not the generated HTML directly. Update the spec version and rebuild.

---

## Mandatory Checklist

When building or reviewing the page, complete this checklist:

1. [ ] Verify that the number of topics is not higher than `openCount + unprovableCount` of the spec
2. [ ] Verify that each question has 2–4 closed options, and a context that names its source
3. [ ] Verify that each proposal has a reason and is marked as a proposal, and that no question about a fact has a proposal
4. [ ] Verify that each question has exactly one deciding party (`A`), and that no platform team (`isPlatform: true`) or non-existent team gets `A`/`R`
5. [ ] Verify that branch-controlling questions use `mootWhen` cleanly with no cycles
6. [ ] Verify that the default view shows all questions and that each party has one color
7. [ ] Verify that the page contains no requirement, value, or rule that the spec does not contain
8. [ ] Verify that `node scripts/build.mjs ...` (and inside this repo, `node scripts/validate.mjs && node --test`) passes
9. [ ] Verify that the source spec (`plan.md`) is not altered during page generation
10. [ ] Verify that an anonymised copy passes a forbidden-terms check and has been human-reviewed

Do not proceed until all checks pass.
