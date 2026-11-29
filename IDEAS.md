# Clarifier — Deferred & Cut Ideas (`IDEAS.md`)

Features removed or deferred from Clarifier core to keep the tool focused, lightweight, and easy for non-Git stakeholders to trust and use. Each entry records what existed, why it was cut from core, and the guardrails required if revived later (e.g., as a separate plugin or companion tool).

---

## 1. Atlassian Cloud Jira/Confluence Comment Publisher
- **What it was:** `scripts/atlassian.mjs` (215 LOC), `--publish-atlassian`, `--dry-run`, `--yes` flags on `merge-answers.mjs`, `--atlassian` env check on `init-case.mjs`, and an automatic interactive `[y/N]` prompt triggered on TTY whenever `ATLASSIAN_EMAIL` + `ATLASSIAN_API_TOKEN` were set.
- **Why it was cut:**
  - Out of scope for an offline Markdown-to-HTML clarification loop (`plan.md` / `spec.md` is the source of truth).
  - Security footgun: `parseAtlassianTarget` accepted plaintext `http:` and *any* `*.atlassian.net` subdomain with no tenant allowlist, risking credential exfiltration via untrusted spec links.
  - Operational noise: auto-targeted every Jira/Confluence reference link anywhere in a spec, lacked idempotency (re-runs posted duplicate comments), lacked timeouts/retries, and ignored Data Center.
- **If revived later (as a separate plugin/package):**
  - Require an explicit `ATLASSIAN_SITE` host allowlist (never trust arbitrary URLs inside a spec).
  - Enforce `https:` only.
  - Require explicit target opt-in (e.g. a dedicated `publishTargets` list rather than scraping every reference link).
  - Embed an idempotency marker per decision/spec version to update or skip existing comments.
  - Never prompt implicitly without an explicit CLI flag.

## 2. Browser JSON Export & AI JSON Copy (`clarifier-answers-v1`)
- **What it was:** `Export JSON` button in the sidebar, `Copy JSON for AI` button on the Answers page, and `.json` file ingestion in `merge-answers.mjs`.
- **Why it was cut:**
  - Exposed developer/AI jargon directly to non-technical stakeholders (Business, Legal, Operations), contributing to return-action choice paralysis (3 buttons in the sidebar + 6 on Answers).
  - Machine-readable JSON output already lives cleanly on the developer/CLI side via `merge-answers.mjs --json` and `--copilot-prompt`.
- **If revived later:**
  - Belongs in a hosted webhook/API adapter or developer-only debug mode, never in the default stakeholder UI.

## 3. Legacy `PKL1:` Codec & `punktlandung:` Storage Key
- **What it was:** Dual parsing of `PKL1:...:PKL` alongside `CLR1:...:CLR` in `merge-answers.mjs`, plus dual `localStorage` fallback (`punktlandung:...`) in `template/overview.html`.
- **Why it was cut:**
  - Carrying two brand prefixes from the v3.0.0 rename added regex/parser complexity and leaked stale `PKL1:` references into docs.
- **If revived later:**
  - Not needed unless migrating pre-v3.0.0 replies, which can be converted trivially by replacing `PKL1:`/`:PKL` with `CLR1:`/`:CLR`.

## 4. Dual Conditional-Branching Engine (`keystone` / `keystoneDependent` / `mootGroups`)
- **What it was:** Top-level `spec.keystone` object (`id`, `mootOption`, `tag`, `mootStatus`, `openBanner`, `mootBanner`, `mootGroups`, `mootGroupBanner`) + `questions[].keystoneDependent` maintained in parallel with `questions[].mootWhen`.
- **Why it was cut:**
  - Two overlapping conditional-dimming systems across schema, validator, template, and merger forced double maintenance and confused authors.
  - `mootWhen` already expresses any single or multi-rule conditional dependency declaratively, and the UI can automatically surface open branch-controlling questions at the top of Overview.
- **If revived later:**
  - If group-wide dimming is genuinely needed across large specs, express it as an optional `groups[].mootWhen` using the same `mootRule` schema rather than a separate `keystone` model.

## 5. Single-Project Editorial & CMS Spec Extensions
- **What it was:** Specialized fields created for the initial `steuerbox` case study (`v1.0.0`) that went unused in all subsequent specs:
  - `comparison.cards[].blocks` (`wireframeBlock`: fake CSS button bars and dashed wireframe boxes).
  - `groups[].scenarios` (Given/When/Then Use Case viewer + `actor`, `ref`, `goal`, `src`, `note`).
  - `missing` (3-tuple missing documents table), `glossary` (2-tuple glossary), `anonBanner`, `extraRolesNote`, and `sourcesBadges`.
- **Why it was cut:**
  - Represented ~70% of `spec.schema.json` and ~150+ lines of template rendering shipped inside every lightweight 4-question page.
  - Positional arrays (`[id, status, given, when, then]`, `[doc, owner, why]`, `[term, def]`) were brittle compared to standard Markdown sections or `comparison.cards` (`summary`, `bullets`, `image`, `links`).
- **If revived later:**
  - Keep `comparison.cards` with real screenshots/images, concise `summary`, `bullets`, and `links`.
  - Keep Use Case scenarios, glossaries, and missing-doc trackers in the source `spec.md` / `plan.md` (and link to them via `links[]`).

## 6. Future Human-Acceptance Exploration (Enterprise Delivery)
- **Context:** In strict corporate IT environments (Exchange/Outlook attachment filters, Teams security, SharePoint forcing `.html` downloads instead of inline rendering), sending `.html` files as email attachments can still be blocked or stripped.
- **Ideas for later:**
  - **Zero-auth static viewer + reply link:** Host a static generic `viewer.html` on an approved intranet/Pages origin that loads an encoded/JSON spec fragment or `.json` file, so stakeholders open a normal `https://` link without email `.html` attachments.
  - **Ultra-short readable reply format:** Keep `Copy reply` human-readable first with a compact `CLR1:` block at the bottom (optionally gzip/deflate compressed if browser `CompressionStream` is available across target browsers) so replies stay short in Teams/Slack/Outlook.
