#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { extractJsonIsland } from './validate.mjs';

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function optHash(options) {
  return fnv1a(JSON.stringify(options || []));
}

const args = process.argv.slice(2);
let asJson = false;
let asCopilot = false;
let cliClarifiedBy = '';
const files = [];
const directCodes = [];

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--json') asJson = true;
  else if (a === '--copilot-prompt') asCopilot = true;
  else if (a === '--clarified-by') {
    const val = args[++i];
    if (!val) {
      console.error('ERROR: --clarified-by requires a name');
      process.exit(1);
    }
    cliClarifiedBy = val.trim();
  } else if (a === '--code') {
    const val = args[++i];
    if (!val) {
      console.error('ERROR: --code requires a CLR1:... token');
      process.exit(1);
    }
    directCodes.push(val.trim());
  } else {
    files.push(a);
  }
}

if (files.length === 0) {
  console.error('Usage: node scripts/merge-answers.mjs [--json|--copilot-prompt] [--clarified-by "<name>"] <open-points.html> [more.html|.txt ...] [--code "CLR1:..."]');
  process.exit(1);
}

function tryParseCode(token) {
  const b64url = token
    .replace(/^CLR1:/, '')
    .replace(/:CLR$/, '')
    .replace(/[\s>]+/g, '');
  if (!b64url || !/^[A-Za-z0-9_-]+$/.test(b64url)) {
    throw new Error('malformed base64url payload');
  }
  const obj = JSON.parse(Buffer.from(b64url, 'base64url').toString('utf8'));
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('decoded payload is not an object');
  }
  if (obj.a !== undefined && (typeof obj.a !== 'object' || obj.a === null || Array.isArray(obj.a))) {
    throw new Error('decoded answers field must be an object');
  }
  return obj;
}

function decodeAnswerCode(token, sourceLabel) {
  try {
    const obj = tryParseCode(token);
    return {
      file: sourceLabel,
      specId: obj.id || '',
      specVersion: obj.ver || '',
      at: obj.at || '',
      state: { role: obj.role || '', name: obj.name || '', iv: Boolean(obj.iv), ivBy: obj.ivBy || '', a: obj.a || {} }
    };
  } catch (err) {
    console.error(`ERROR: Invalid or truncated CLR1 answer code in ${sourceLabel}: ${err.message}`);
    process.exit(1);
  }
}

function extractCodesFromText(raw, sourceFile) {
  const delimited = [...raw.matchAll(/CLR1:([A-Za-z0-9_\-\s>]+?):CLR/g)];
  if (delimited.length > 0) {
    return delimited.map((m, idx) => decodeAnswerCode(m[0], `${sourceFile}#${idx + 1}`));
  }

  const wrapped = [...raw.matchAll(/CLR1:([^\s]+(?:[ \t]*\r?\n[ \t>]*[A-Za-z0-9_-]+)*)/g)];
  if (wrapped.length === 0) {
    console.error(`ERROR: ${sourceFile} contains no CLR1: answer code`);
    process.exit(1);
  }
  return wrapped.map((m, idx) => {
    const label = `${sourceFile}#${idx + 1}`;
    const chunks = m[0].split(/\r?\n/);
    for (let len = chunks.length; len >= 1; len--) {
      const candidate = chunks.slice(0, len).join('\n');
      try {
        const obj = tryParseCode(candidate);
        return {
          file: label,
          specId: obj.id || '',
          specVersion: obj.ver || '',
          at: obj.at || '',
          state: { role: obj.role || '', name: obj.name || '', iv: Boolean(obj.iv), ivBy: obj.ivBy || '', a: obj.a || {} }
        };
      } catch {
        // try shorter slice if trailing prose line matched
      }
    }
    return decodeAnswerCode(m[0], label);
  });
}

const loaded = [];
const inputLabels = [...files];
let baseSpecData = null;

for (const f of files) {
  const raw = fs.readFileSync(path.resolve(process.cwd(), f), 'utf8');
  if (f.toLowerCase().endsWith('.html') || f.toLowerCase().endsWith('.htm')) {
    const specData = extractJsonIsland(raw, 'spec-data');
    const saved = extractJsonIsland(raw, 'saved') || {};
    if (!specData) {
      console.error(`ERROR: ${f} missing #spec-data`);
      process.exit(1);
    }
    if (!baseSpecData) baseSpecData = specData;
    loaded.push({
      file: f,
      specId: saved.specId || specData.spec?.id || '',
      htmlSpecId: specData.spec?.id || '',
      specVersion: saved.specVersion || specData.spec?.spec?.version || '',
      at: saved.at || '',
      state: saved.S || { role: '', name: '', iv: false, ivBy: '', a: {} }
    });
  } else {
    loaded.push(...extractCodesFromText(raw, f));
  }
}

directCodes.forEach((tok, idx) => {
  const codeLabel = `code#${idx + 1}`;
  inputLabels.push(codeLabel);
  loaded.push(decodeAnswerCode(tok, codeLabel));
});

if (!baseSpecData) {
  console.error('ERROR: at least one .html file with #spec-data is required to resolve question definitions.');
  process.exit(1);
}

const { context, spec } = baseSpecData;
const baseSpecId = spec.id || '';
const baseSpecVer = spec.spec?.version || '';
const warnings = [];

for (const item of loaded) {
  if (item.htmlSpecId && item.htmlSpecId !== baseSpecId) {
    console.error(`ERROR: Spec mismatch: ${item.file} is for "${item.htmlSpecId}", expected "${baseSpecId}".`);
    process.exit(1);
  }
  if (!item.specId || item.specId !== baseSpecId) {
    console.error(`ERROR: Spec mismatch: ${item.file} is for "${item.specId || '(missing)'}", expected "${baseSpecId}".`);
    process.exit(1);
  }
  if (item.specVersion && baseSpecVer && item.specVersion !== baseSpecVer) {
    warnings.push(`${item.file}: reply was built for spec v${item.specVersion}, current spec is v${baseSpecVer}.`);
  }
  if (item.state.iv && Object.keys(item.state.a || {}).length > 0 && !(item.state.ivBy || item.state.name || cliClarifiedBy).trim()) {
    warnings.push(`${item.file}: workshop reply has no facilitator name (pass --clarified-by "<name>" or enter name in sidebar to resolve).`);
  }
}

const partiesById = new Map((context.parties || []).map((p) => [p.id, p]));
function partyEmailsOf(pid) {
  const p = partiesById.get(pid);
  return Array.isArray(p?.emails) ? p.emails : [];
}
function formatPartyWithEmails(pid) {
  const name = partiesById.get(pid)?.name || pid;
  const emails = partyEmailsOf(pid);
  return emails.length ? `${name} <${emails.join(', ')}>` : name;
}
const questions = spec.questions || [];
const questionsById = new Map(questions.map((q) => [q.id, q]));

function deciderOf(q) {
  for (const p of context.parties || []) {
    if ((q.raci?.[p.id] || '').includes('A')) return p.id;
  }
  return Object.keys(q.raci || {})[0] || '';
}

function formatOption(q, ans) {
  if (!ans || !ans.o) return '';
  if (ans.o === 'x') return `Other: ${ans.t || ''}`;
  const idx = Number(ans.o);
  return `${'ABCD'.charAt(idx)}: ${q.options?.[idx] ?? ans.o}`;
}

function isReassign(ans) {
  return Boolean(ans && ans.o === 'r');
}

function isDefer(ans) {
  return Boolean(ans && ans.o === 'd');
}

function isCommentOnly(ans) {
  return Boolean(ans && ans.o === '' && String(ans.n || '').trim() !== '');
}

function isAnswered(ans) {
  return Boolean(ans && ans.o !== '' && ans.o !== 'r' && ans.o !== 'd' && (ans.o !== 'x' || (ans.t || '').trim() !== ''));
}

function dedupeLatestPerRespondent(qId, entries) {
  const byIdentity = new Map();
  const passthrough = [];

  for (const entry of entries) {
    const cleanName = (entry.respondent || '').trim();
    const idRole = entry.isFacilitator ? 'FAC' : entry.role;
    if (!idRole || !cleanName || cleanName === '(anonymous)') {
      passthrough.push(entry);
      continue;
    }
    const key = `${idRole}\0${cleanName.toLowerCase()}`;
    if (!byIdentity.has(key)) byIdentity.set(key, []);
    byIdentity.get(key).push(entry);
  }

  const kept = [...passthrough];
  for (const group of byIdentity.values()) {
    if (group.length === 1) {
      kept.push(group[0]);
      continue;
    }
    const parsed = group.map((entry) => ({ entry, ts: Date.parse(entry.at || '') }));
    if (parsed.some((p) => !Number.isFinite(p.ts))) {
      kept.push(...group);
      continue;
    }
    const maxTs = Math.max(...parsed.map((p) => p.ts));
    const latest = parsed.filter((p) => p.ts === maxTs).map((p) => p.entry);
    if (latest.length === 1) {
      kept.push(latest[0]);
      warnings.push(
        `${qId}: superseded ${group.length - 1} earlier reply from ${latest[0].respondent} (${latest[0].isFacilitator ? 'facilitator' : latest[0].role}) with newer ${latest[0].at}.`
      );
    } else {
      kept.push(...latest);
    }
  }
  return kept;
}

function evaluateQuestion(q) {
  const decider = deciderOf(q);
  const expectedHash = optHash(q.options);
  const rawEntries = [];

  for (const item of loaded) {
    const ans = item.state.a?.[q.id];
    if (!ans) continue;
    const isIvSession = Boolean(item.state.iv);
    const effRole = ans.role || (isIvSession ? '' : (item.state.role || ''));
    const fac = (ans.fac || (isIvSession ? (item.state.ivBy || item.state.name || cliClarifiedBy) : '') || '').trim();
    const isFacilitator = Boolean(fac);
    const effRespondent = (fac || ans.by || (isIvSession ? '' : item.state.name) || '').trim() || '(anonymous)';
    const baseEntry = {
      file: item.file,
      respondent: effRespondent,
      role: effRole,
      fac,
      isFacilitator,
      via: (ans.via || fac || '').trim(),
      at: item.at || '',
      isDecider: effRole === decider,
      note: (ans.n || '').trim()
    };

    if (isReassign(ans)) {
      const rVal = q.raci?.[effRole] || '';
      const rk = ans.rk || (effRole && rVal.includes('R') && !rVal.includes('A') ? 'R' : 'A');
      rawEntries.push({
        ...baseEntry,
        kind: 'reassign',
        isReassign: true,
        reassignmentKind: rk,
        suggestedRole: ans.ra || '',
        optionIndex: 'r',
        answer: '',
        stale: false
      });
      continue;
    }

    if (isDefer(ans)) {
      rawEntries.push({
        ...baseEntry,
        kind: 'defer',
        isDefer: true,
        optionIndex: 'd',
        answer: 'Needs discussion',
        stale: false
      });
      continue;
    }

    if (isCommentOnly(ans)) {
      rawEntries.push({
        ...baseEntry,
        kind: 'comment',
        isComment: true,
        optionIndex: '',
        answer: '',
        stale: false
      });
      continue;
    }

    if (!isAnswered(ans)) continue;
    const stale = Boolean(ans.oh && ans.oh !== expectedHash);
    const text = stale ? `[STALE option #${ans.o}]` : formatOption(q, ans);
    rawEntries.push({
      ...baseEntry,
      kind: 'vote',
      optionIndex: ans.o,
      answer: text,
      stale
    });
  }

  const allEntries = dedupeLatestPerRespondent(q.id, rawEntries);
  const reassignments = allEntries.filter((e) => e.isReassign);
  const deferred = allEntries.filter((e) => e.isDefer);
  const commentEntries = allEntries.filter((e) => e.isComment);
  const entries = allEntries.filter((e) => !e.isReassign && !e.isDefer && !e.isComment);

  for (const r of reassignments) {
    const curName = partiesById.get(decider)?.name || decider;
    const targetName = r.suggestedRole ? (partiesById.get(r.suggestedRole)?.name || r.suggestedRole) : 'unspecified role';
    const warnText = r.reassignmentKind === 'R'
      ? `Supplier (R) reassignment requested for ${q.id}: ${r.respondent} [${r.role || 'no role'}] flagged "Cannot supply answer" -> suggest ${targetName}${r.note ? ` (Note: ${r.note})` : ''}.`
      : `Reassignment requested for ${q.id} (current A=${curName}): ${r.respondent} [${r.role || 'no role'}] flagged "Not my decision" -> suggest ${targetName}${r.note ? ` (Note: ${r.note})` : ''}.`;
    warnings.push(warnText);
  }

  for (const d of deferred) {
    warnings.push(`Needs discussion flagged for ${q.id} by ${d.respondent} [${d.role || 'no role'}]${d.note ? ` (Note: ${d.note})` : ''}.`);
  }

  if (entries.length === 0) {
    return { status: 'open', decider, entries, reassignments, deferred, commentEntries };
  }

  if (entries.some((e) => e.stale)) {
    return {
      status: 'conflict',
      decider,
      entries,
      reassignments,
      deferred,
      commentEntries,
      reason: 'Options changed since reply was recorded (stale answer refused).'
    };
  }

  const authoritativeEntries = entries.filter((e) => e.isDecider || e.isFacilitator);

  // ONLY the deciding party (A) or a named Facilitator can resolve a question or trigger mootWhen
  if (authoritativeEntries.length === 0) {
    const uniqueKeys = new Set(entries.map((e) => `${e.optionIndex}::${e.answer}`));
    if (uniqueKeys.size > 1) {
      return {
        status: 'conflict',
        decider,
        entries,
        reassignments,
        deferred,
        commentEntries,
        reason: 'Non-deciders disagreed before decider voted.'
      };
    }
    return { status: 'suggested', decider, entries, reassignments, deferred, commentEntries };
  }

  const authKeys = new Set(authoritativeEntries.map((e) => `${e.optionIndex}::${e.answer}`));
  if (authKeys.size === 1) {
    const chosen = authoritativeEntries.find((e) => e.isDecider) || authoritativeEntries[0];
    return { status: 'resolved', decider, chosen, entries, reassignments, deferred, commentEntries, authoritativeEntries };
  }

  return {
    status: 'conflict',
    decider,
    entries,
    reassignments,
    deferred,
    commentEntries,
    reason: 'Conflicting authoritative answers (decider and/or facilitator disagree).'
  };
}

// Topological evaluation of mootWhen parents so mooted intermediate questions never moot downstream children
const evalCache = new Map();
const mootCache = new Map();
const visiting = new Set();

function resolveMootReason(q) {
  if (!q) return '';
  if (mootCache.has(q.id)) return mootCache.get(q.id);
  if (visiting.has(q.id)) return '';
  visiting.add(q.id);

  let reason = '';
  if (q.mootWhen) {
    const rules = Array.isArray(q.mootWhen) ? q.mootWhen : [q.mootWhen];
    for (const r of rules) {
      if (!r?.id) continue;
      const parentQ = questionsById.get(r.id);
      if (!parentQ) continue;
      // If the parent question is itself mooted, its stored answer cannot trigger downstream rules
      if (resolveMootReason(parentQ)) continue;
      if (!evalCache.has(parentQ.id)) {
        evalCache.set(parentQ.id, evaluateQuestion(parentQ));
      }
      const target = evalCache.get(parentQ.id);
      if (target?.status !== 'resolved') continue;
      const v = target.chosen.optionIndex;
      if (r.eq !== undefined && v === String(r.eq)) {
        reason = r.reason || 'moot';
        break;
      }
      if (r.neq !== undefined && v !== '' && v !== String(r.neq)) {
        reason = r.reason || 'moot';
        break;
      }
    }
  }

  visiting.delete(q.id);
  mootCache.set(q.id, reason);
  return reason;
}

const conflicts = [];
const resolved = [];
const suggested = [];
const stillOpen = [];
const moot = [];
const reassignments = [];
const deferred = [];
const comments = [];

for (const q of questions) {
  const mr = resolveMootReason(q);
  if (mr) {
    moot.push({ id: q.id, title: q.title, ref: q.ref, reason: mr });
    continue;
  }
  const res = evalCache.get(q.id) || evaluateQuestion(q);

  if (res.reassignments.length > 0) {
    reassignments.push({
      id: q.id,
      title: q.title,
      ref: q.ref,
      currentDecider: res.decider,
      currentDeciderEmails: partyEmailsOf(res.decider),
      requests: res.reassignments.map((r) => ({
        by: r.respondent,
        role: r.role,
        kind: r.reassignmentKind || 'A',
        suggestedRole: r.suggestedRole,
        suggestedEmails: partyEmailsOf(r.suggestedRole),
        note: r.note,
        file: r.file
      }))
    });
  }

  if (res.deferred.length > 0) {
    deferred.push({
      id: q.id,
      title: q.title,
      ref: q.ref,
      decider: res.decider,
      deciderEmails: partyEmailsOf(res.decider),
      requests: res.deferred.map((d) => ({
        by: d.respondent,
        role: d.role,
        note: d.note,
        file: d.file
      }))
    });
  }

  if (res.commentEntries.length > 0) {
    comments.push({
      id: q.id,
      title: q.title,
      ref: q.ref,
      decider: res.decider,
      deciderEmails: partyEmailsOf(res.decider),
      status: res.status,
      comments: res.commentEntries.map((c) => ({
        by: c.respondent,
        role: c.role,
        note: c.note,
        file: c.file
      }))
    });
  }

  if (res.status === 'resolved') {
    const byFacilitator = Boolean(res.chosen.isFacilitator && !res.chosen.isDecider);
    const facEntry = (res.authoritativeEntries || []).find((e) => e.fac || e.via);
    const clarifiedBy = (res.chosen.fac || res.chosen.via || facEntry?.fac || facEntry?.via || cliClarifiedBy || '').trim();
    const allNotes = [
      ...res.entries.map((e) => e.note),
      ...res.commentEntries.map((c) => (c.role || c.respondent !== '(anonymous)' ? `${c.respondent}${c.role ? ` [${c.role}]` : ''}: ${c.note}` : c.note))
    ].filter(Boolean);
    resolved.push({
      id: q.id,
      title: q.title,
      ref: q.ref,
      decider: res.decider,
      deciderEmails: partyEmailsOf(res.decider),
      answer: res.chosen.answer,
      note: allNotes.join(' | '),
      by: res.chosen.respondent,
      clarifiedBy,
      byFacilitator
    });
  } else if (res.status === 'suggested') {
    suggested.push({
      id: q.id,
      title: q.title,
      ref: q.ref,
      decider: res.decider,
      deciderEmails: partyEmailsOf(res.decider),
      entries: res.entries
    });
  } else if (res.status === 'conflict') {
    conflicts.push({
      id: q.id,
      title: q.title,
      ref: q.ref,
      decider: res.decider,
      deciderEmails: partyEmailsOf(res.decider),
      reason: res.reason || '',
      entries: res.entries
    });
  } else {
    stillOpen.push({
      id: q.id,
      title: q.title,
      ref: q.ref,
      decider: res.decider,
      deciderEmails: partyEmailsOf(res.decider),
      reassignments: res.reassignments || [],
      deferred: res.deferred || []
    });
  }
}

const output = {
  spec: spec.spec?.file || spec.id,
  specId: baseSpecId,
  version: baseSpecVer,
  mergedFiles: inputLabels,
  warnings,
  summary: {
    resolved: resolved.length,
    suggested: suggested.length,
    conflicts: conflicts.length,
    moot: moot.length,
    open: stillOpen.length,
    reassignments: reassignments.length,
    deferred: deferred.length,
    comments: comments.length
  },
  resolved,
  suggested,
  conflicts,
  moot,
  reassignments,
  deferred,
  comments,
  open: stillOpen
};

function formatAttribution(r, style = 'markdown') {
  if (r.byFacilitator) return `clarified by ${r.clarifiedBy || r.by}`;
  const prefix = style === 'copilot' ? 'decided by ' : 'by ';
  return `${prefix}${r.by}${r.clarifiedBy ? `, clarified by ${r.clarifiedBy}` : ''}`;
}

function appendSharedBuckets(lines) {
  if (suggested.length > 0) {
    lines.push('');
    lines.push('## Suggested by Non-Deciders (Waiting for Decider — Do NOT Apply Yet)');
    for (const s of suggested) {
      const decName = formatPartyWithEmails(s.decider);
      lines.push(`- \`${s.id}\` (${s.ref || '-'}, waiting for **${decName}**): ${s.title}`);
      for (const e of s.entries) {
        lines.push(`  - Suggested: ${e.answer} _(by ${e.respondent} [${e.role || 'no role'}])_${e.note ? ` — Note: ${e.note}` : ''}`);
      }
    }
  }
  if (comments.length > 0) {
    lines.push('');
    lines.push('## Comments & Input (No Option Selected)');
    for (const cm of comments) {
      const decName = partiesById.get(cm.decider)?.name || cm.decider;
      lines.push(`- \`${cm.id}\` (${cm.ref || '-'}, A=${decName}, status: ${cm.status}): ${cm.title}`);
      for (const c of cm.comments) {
        lines.push(`  - ${c.by} [${c.role || 'no role'}]: ${c.note}`);
      }
    }
  }
  if (moot.length > 0) {
    lines.push('');
    lines.push('## Moot (Remove / Mark Out of Scope)');
    for (const m of moot) {
      lines.push(`- ~~${m.id}~~ (${m.ref || '-'}): ${m.title} _(${m.reason})_`);
    }
  }
  if (conflicts.length > 0) {
    lines.push('');
    lines.push('## Conflicts (Action Needed)');
    for (const c of conflicts) {
      lines.push(`- \`${c.id}\` (${c.ref || '-'}, A=${formatPartyWithEmails(c.decider)}): ${c.title}${c.reason ? ` — _${c.reason}_` : ''}`);
      for (const e of c.entries) {
        lines.push(`  - ${e.respondent} [${e.role || 'no role'}] (${e.file}): ${e.answer}${e.note ? ` — Note: ${e.note}` : ''}`);
      }
    }
  }
  lines.push('');
  lines.push('## Still Open');
  if (stillOpen.length === 0) {
    lines.push('- None (spec ready for release!).');
  } else {
    for (const o of stillOpen) {
      const tags = [];
      if (o.reassignments?.length) {
        tags.push(`reassignment suggested -> ${o.reassignments.map((r) => partiesById.get(r.suggestedRole)?.name || r.suggestedRole || 'unspecified').join(', ')}`);
      }
      if (o.deferred?.length) {
        tags.push(`needs discussion (${o.deferred.map((d) => d.respondent).join(', ')})`);
      }
      const suffix = tags.length ? ` — _${tags.join('; ')}_` : '';
      lines.push(`- \`${o.id}\` (${o.ref || '-'}, A=${formatPartyWithEmails(o.decider)}): ${o.title}${suffix}`);
    }
  }
}

if (asJson) {
  console.log(JSON.stringify(output, null, 2));
  process.exit(conflicts.length > 0 ? 2 : 0);
}

const lines = [];
if (asCopilot) {
  lines.push(`Apply the stakeholder decisions below to \`${output.spec}\` (source version: ${output.version}).`);
  lines.push('Update the specification scenarios/requirements for every resolved item, remove moot items, consider any consulted comments, and do NOT apply suggested, deferred, conflicted, or open items until the decider (A) confirms.');
  if (warnings.length > 0) {
    lines.push('');
    lines.push('## Warnings');
    for (const w of warnings) lines.push(`- ${w}`);
  }
  lines.push('');
  lines.push('## Resolved Decisions to Apply');
  if (resolved.length === 0) lines.push('- None.');
  for (const r of resolved) {
    lines.push(`- \`${r.id}\` (${r.ref || '-'}): **${r.title}** -> ${r.answer} _(${formatAttribution(r, 'copilot')})_${r.note ? ` | Note: ${r.note}` : ''}`);
  }
} else {
  lines.push(`# Merged Clarification Patch: ${spec.title || spec.id}`);
  lines.push(`- **Source:** \`${output.spec}\` (id: \`${baseSpecId}\`, v${output.version})`);
  lines.push(`- **Inputs:** ${inputLabels.join(', ')}`);
  lines.push(`- **Counts:** ${resolved.length} resolved, ${suggested.length} suggested (waiting for decider), ${conflicts.length} conflicts, ${moot.length} moot, ${stillOpen.length} open`);
  if (warnings.length > 0) {
    lines.push('');
    lines.push('## Warnings');
    for (const w of warnings) lines.push(`- ${w}`);
  }
  lines.push('');
  lines.push('## Resolved Decisions');
  if (resolved.length === 0) lines.push('- None yet.');
  for (const r of resolved) {
    lines.push(`- **${r.id}** (${r.ref || '-'}, A=${partiesById.get(r.decider)?.name || r.decider}): ${r.title}`);
    lines.push(`  - Answer: ${r.answer} _(${formatAttribution(r, 'markdown')})_`);
    if (r.note) lines.push(`  - Note: ${r.note}`);
  }
}

appendSharedBuckets(lines);
console.log(lines.join('\n'));
process.exit(conflicts.length > 0 ? 2 : 0);
