#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractJsonIsland } from './validate.mjs';

const CANONICAL_ROLES = ['A', 'R', 'C', 'I'];

function normalizeRoleFilter(roles) {
  const list = Array.isArray(roles)
    ? roles
    : String(roles || '')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);

  if (list.length === 0) {
    throw new Error('Role filter must include at least one of A, R, C, I.');
  }
  const requested = new Set();
  for (const letter of list) {
    if (!CANONICAL_ROLES.includes(letter)) {
      throw new Error(`Invalid RACI role "${letter}" (expected A, R, C, or I).`);
    }
    requested.add(letter);
  }
  return CANONICAL_ROLES.filter((r) => requested.has(r));
}

export function extractRecipients(payload, opts = {}) {
  const { roles = CANONICAL_ROLES, includeAll = false } = opts;
  const filterRoles = normalizeRoleFilter(roles);
  const ctx = payload?.context || {};
  const spec = payload?.spec || {};
  const parties = Array.isArray(ctx.parties) ? ctx.parties : [];
  const questions = Array.isArray(spec.questions) ? spec.questions : [];

  const recipients = [];
  for (const p of parties) {
    if (!p || !p.id) continue;
    const grouped = { A: [], R: [], C: [], I: [] };
    const factQuestions = [];

    for (const q of questions) {
      if (!q || !q.id) continue;
      const val = String(q.raci?.[p.id] || '');
      if (!val) continue;
      for (const letter of CANONICAL_ROLES) {
        if (val.includes(letter)) grouped[letter].push(q.id);
      }
      if (val.includes('A') && (q.proposal === null || q.proposal === undefined)) {
        factQuestions.push(q.id);
      }
    }

    const matchedRoles = filterRoles.filter((letter) => grouped[letter].length > 0);
    if (!includeAll && matchedRoles.length === 0) continue;

    const emails = Array.isArray(p.emails) ? [...p.emails] : [];
    const missingEmail = emails.length === 0;

    recipients.push({
      id: p.id,
      name: p.name || p.id,
      contact: p.contact || '',
      emails,
      isPlatform: Boolean(p.isPlatform),
      missingEmail,
      roles: matchedRoles,
      counts: {
        A: grouped.A.length,
        R: grouped.R.length,
        C: grouped.C.length,
        I: grouped.I.length
      },
      questions: grouped,
      factQuestions,
      soloQuery: `?role=${encodeURIComponent(p.id)}`
    });
  }

  return {
    spec: spec.spec?.file || spec.id || '',
    specId: spec.id || '',
    title: spec.title || spec.id || '',
    version: spec.spec?.version || '',
    filterRoles,
    recipients,
    missingEmails: recipients.filter((r) => r.missingEmail).map((r) => r.id)
  };
}

function formatQuestionCell(ids) {
  return ids.length ? `${ids.length} (${ids.join(', ')})` : '0';
}

function formatMarkdown(result) {
  const lines = [
    `# Recipients: ${result.title || result.specId}`,
    `- **Source:** \`${result.spec}\` (id: \`${result.specId}\`, v${result.version})`,
    `- **Role Filter:** ${result.filterRoles.join(', ')}`,
    ''
  ];

  if (result.recipients.length === 0) {
    lines.push('No matching RACI parties found for this filter.');
    return lines.join('\n');
  }

  lines.push('| Party | Emails | Roles | Decides (A) | Supplies (R) | Consulted (C) | Informed (I) | Solo Link Hint |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const r of result.recipients) {
    const partyLbl = `${r.name} (\`${r.id}\`)`;
    const emailLbl = r.emails.length ? r.emails.join(', ') : '_(missing)_';
    const rolesLbl = r.roles.length ? r.roles.join(', ') : '-';
    lines.push(
      `| ${partyLbl} | ${emailLbl} | ${rolesLbl} | ${formatQuestionCell(r.questions.A)} | ${formatQuestionCell(r.questions.R)} | ${formatQuestionCell(r.questions.C)} | ${formatQuestionCell(r.questions.I)} | \`${r.soloQuery}\` |`
    );
  }

  if (result.missingEmails.length > 0) {
    lines.push('');
    lines.push('## Missing Emails');
    lines.push('Ask the user for email addresses before sending — do not guess or invent addresses:');
    for (const id of result.missingEmails) {
      const rec = result.recipients.find((r) => r.id === id);
      lines.push(`- \`${id}\` (${rec?.name || id})`);
    }
  }

  return lines.join('\n');
}

function loadPayload(positionalArgs) {
  const root = process.cwd();
  if (positionalArgs.length === 1) {
    const file = positionalArgs[0];
    if (!/\.(html?)$/i.test(file)) {
      throw new Error('A single input argument must be an .html/.htm file (or pass <context.json> <spec.json>).');
    }
    const html = fs.readFileSync(path.resolve(root, file), 'utf8');
    const specData = extractJsonIsland(html, 'spec-data');
    if (!specData) {
      throw new Error(`${file}: missing <script type="application/json" id="spec-data">`);
    }
    return specData;
  }
  if (positionalArgs.length === 2) {
    const [ctxFile, specFile] = positionalArgs;
    const context = JSON.parse(fs.readFileSync(path.resolve(root, ctxFile), 'utf8'));
    const spec = JSON.parse(fs.readFileSync(path.resolve(root, specFile), 'utf8'));
    return { context, spec };
  }
  throw new Error('Expected either <open-points.html> or <context.json> <spec.json>.');
}

function runCli() {
  const args = process.argv.slice(2);
  let asJson = false;
  let includeAll = false;
  let rolesOpt = CANONICAL_ROLES;
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') {
      asJson = true;
    } else if (a === '--all') {
      includeAll = true;
    } else if (a === '--roles' || a === '-r') {
      const val = args[++i];
      if (!val) {
        console.error('ERROR: --roles requires a comma-separated list from A,R,C,I');
        process.exit(1);
      }
      rolesOpt = val;
    } else if (a.startsWith('-')) {
      console.error(`ERROR: Unknown option "${a}"`);
      process.exit(1);
    } else {
      positional.push(a);
    }
  }

  if (positional.length === 0) {
    console.error('Usage: node scripts/recipients.mjs [--json] [--roles A,R,C,I] [--all] <open-points.html | context.json spec.json>');
    process.exit(1);
  }

  try {
    const payload = loadPayload(positional);
    const result = extractRecipients(payload, { roles: rolesOpt, includeAll });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatMarkdown(result));
    }
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
