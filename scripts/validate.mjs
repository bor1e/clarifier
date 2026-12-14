#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCHEMA_DIR = path.resolve(__dirname, '..', 'schema');
const CONTEXT_SCHEMA = JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, 'context.schema.json'), 'utf8'));
const SPEC_SCHEMA = JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, 'spec.schema.json'), 'utf8'));

function jsonTypeOf(val) {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  return typeof val;
}

function resolveRef(ref, rootSchema) {
  if (!ref.startsWith('#/')) return null;
  const parts = ref.slice(2).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = rootSchema;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return null;
    cur = cur[part];
  }
  return cur || null;
}

function validateAgainstSchema(val, schema, rootSchema, dataPath, errs) {
  if (!schema || typeof schema !== 'object') return;
  if (schema.$ref) {
    const target = resolveRef(schema.$ref, rootSchema);
    if (!target) {
      errs.push(`${dataPath}: unresolvable schema $ref "${schema.$ref}"`);
      return;
    }
    validateAgainstSchema(val, target, rootSchema, dataPath, errs);
    const { $ref: _ignored, ...sibling } = schema;
    if (Object.keys(sibling).length === 0) return;
    schema = sibling;
  }

  if (schema.oneOf) {
    let matches = 0;
    for (const sub of schema.oneOf) {
      const subErrs = [];
      validateAgainstSchema(val, sub, rootSchema, dataPath, subErrs);
      if (subErrs.length === 0) matches += 1;
    }
    if (matches !== 1) {
      errs.push(`${dataPath}: must match exactly one schema in oneOf (matched ${matches})`);
    }
  }

  if (schema.anyOf) {
    let matched = false;
    for (const sub of schema.anyOf) {
      const subErrs = [];
      validateAgainstSchema(val, sub, rootSchema, dataPath, subErrs);
      if (subErrs.length === 0) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      errs.push(`${dataPath}: must match at least one schema in anyOf`);
    }
  }

  const actualType = jsonTypeOf(val);
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const typeOk = allowed.some((t) => (t === 'integer' ? Number.isInteger(val) : t === actualType));
    if (!typeOk) {
      errs.push(`${dataPath}: expected type ${allowed.join('|')}, got ${actualType}`);
      return;
    }
  }

  if (schema.enum && !schema.enum.includes(val)) {
    errs.push(`${dataPath}: value "${val}" must be one of [${schema.enum.join(', ')}]`);
  }

  if (typeof val === 'string') {
    if (schema.minLength !== undefined && val.length < schema.minLength) {
      errs.push(`${dataPath}: length ${val.length} is shorter than minLength ${schema.minLength}`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(val)) {
      errs.push(`${dataPath}: "${val}" does not match pattern ${schema.pattern}`);
    }
  }

  if (typeof val === 'number') {
    if (schema.minimum !== undefined && val < schema.minimum) {
      errs.push(`${dataPath}: ${val} is below minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && val > schema.maximum) {
      errs.push(`${dataPath}: ${val} exceeds maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(val)) {
    if (schema.minItems !== undefined && val.length < schema.minItems) {
      errs.push(`${dataPath}: expected at least ${schema.minItems} items, got ${val.length}`);
    }
    if (schema.maxItems !== undefined && val.length > schema.maxItems) {
      errs.push(`${dataPath}: expected at most ${schema.maxItems} items, got ${val.length}`);
    }
    if (schema.items) {
      val.forEach((item, i) => {
        validateAgainstSchema(item, schema.items, rootSchema, `${dataPath}[${i}]`, errs);
      });
    }
  }

  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const keys = Object.keys(val);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) {
      errs.push(`${dataPath}: expected at least ${schema.minProperties} properties, got ${keys.length}`);
    }
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(val, reqKey) || val[reqKey] === undefined) {
          errs.push(`${dataPath}: missing required property "${reqKey}"`);
        }
      }
    }
    const props = schema.properties || {};
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        validateAgainstSchema(val[key], props[key], rootSchema, `${dataPath}.${key}`, errs);
      } else if (schema.additionalProperties === false) {
        errs.push(`${dataPath}: unexpected additional property "${key}"`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateAgainstSchema(val[key], schema.additionalProperties, rootSchema, `${dataPath}.${key}`, errs);
      }
    }
  }
}

function isPlaceholderText(s) {
  return /replace with concrete choice|Review with AI\/team/i.test(String(s || ''));
}

function checkBlankString(val, msg, errs) {
  if (typeof val === 'string' && val.length > 0 && !val.trim()) {
    errs.push(msg);
  }
}

function validateLinks(links, ctxLabel, errs) {
  if (!Array.isArray(links)) return;
  links.forEach((link, idx) => {
    const loc = `${ctxLabel}.links[${idx}]`;
    if (!link || typeof link !== 'object') return;
    checkBlankString(link.label, `${loc}: label must not be blank`, errs);
    if (typeof link.url !== 'string') return;
    try {
      const parsed = new URL(link.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        errs.push(`${loc}: url protocol "${parsed.protocol}" is not allowed (use http: or https:)`);
      }
    } catch {
      errs.push(`${loc}: invalid URL "${link.url}"`);
    }
  });
}

function detectMootCycles(questions, errs, label) {
  const adj = new Map();
  for (const q of questions) {
    if (!q?.id || !q.mootWhen) continue;
    const rules = Array.isArray(q.mootWhen) ? q.mootWhen : [q.mootWhen];
    const parents = rules.map((r) => r?.id).filter(Boolean);
    if (parents.length) adj.set(q.id, parents);
  }
  const state = new Map(); // 1 = visiting, 2 = visited
  function visit(id, trail) {
    const st = state.get(id);
    if (st === 1) {
      errs.push(`${label}: mootWhen cycle detected (${[...trail, id].join(' -> ')})`);
      return;
    }
    if (st === 2) return;
    state.set(id, 1);
    for (const parentId of adj.get(id) || []) {
      visit(parentId, [...trail, id]);
    }
    state.set(id, 2);
  }
  for (const id of adj.keys()) {
    visit(id, []);
  }
}

export function validatePayload(payload, label = 'spec-data', opts = {}) {
  const { allowDraft = false } = opts;
  const errs = [];
  const ctx = payload?.context;
  const spec = payload?.spec;

  if (!ctx || typeof ctx !== 'object') {
    errs.push(`${label}: missing context object`);
    return { errs, stats: null };
  }
  if (!spec || typeof spec !== 'object') {
    errs.push(`${label}: missing spec object`);
    return { errs, stats: null };
  }

  validateAgainstSchema(ctx, CONTEXT_SCHEMA, CONTEXT_SCHEMA, `${label}: context`, errs);
  validateAgainstSchema(spec, SPEC_SCHEMA, SPEC_SCHEMA, `${label}: spec`, errs);

  if (Array.isArray(ctx.principles)) {
    ctx.principles.forEach((x, idx) => checkBlankString(x, `${label}: context.principles[${idx}] must not be blank`, errs));
  }
  checkBlankString(ctx.defaultRule, `${label}: context.defaultRule must not be blank`, errs);

  if (!Array.isArray(ctx.parties) || ctx.parties.length === 0) {
    return { errs, stats: null };
  }

  const partyMap = new Map();
  for (const p of ctx.parties) {
    if (!p || typeof p.id !== 'string' || !p.id.trim()) {
      checkBlankString(p?.id, `${label}: party id must not be blank`, errs);
      continue;
    }
    if (partyMap.has(p.id)) {
      errs.push(`${label}: duplicate party id "${p.id}"`);
    }
    partyMap.set(p.id, p);
    for (const field of ['name', 'role', 'job', 'consultWhen', 'contact']) {
      checkBlankString(p[field], `${label}: party "${p.id}" ${field} must not be blank`, errs);
    }
    if (Array.isArray(p.emails)) {
      const seenEmails = new Set();
      for (const rawEmail of p.emails) {
        if (typeof rawEmail !== 'string') continue;
        const norm = rawEmail.trim().toLowerCase();
        if (seenEmails.has(norm)) {
          errs.push(`${label}: party "${p.id}" has duplicate email "${rawEmail}"`);
        }
        seenEmails.add(norm);
      }
    }
  }

  const groupIds = new Set();
  for (const g of Array.isArray(spec.groups) ? spec.groups : []) {
    if (!g || typeof g.id !== 'string' || !g.id.trim()) {
      checkBlankString(g?.id, `${label}: group id must not be blank`, errs);
      continue;
    }
    if (groupIds.has(g.id)) {
      errs.push(`${label}: duplicate group id "${g.id}"`);
    }
    groupIds.add(g.id);
    checkBlankString(g.title, `${label}: group "${g.id}" title must not be blank`, errs);
  }

  if (!Array.isArray(spec.questions) || spec.questions.length === 0) {
    return { errs, stats: null };
  }

  const questionsById = new Map();
  const topicIds = new Set();
  let proposalCount = 0;
  let factCount = 0;

  for (const q of spec.questions) {
    if (!q || typeof q.id !== 'string' || !q.id.trim()) {
      checkBlankString(q?.id, `${label}: question id must not be blank`, errs);
      continue;
    }
    if (questionsById.has(q.id)) {
      errs.push(`${label}: duplicate question id "${q.id}"`);
    }
    questionsById.set(q.id, q);
    topicIds.add(q.topic || q.id);

    checkBlankString(q.title, `${label}: question "${q.id}" title must not be blank`, errs);
    checkBlankString(q.question, `${label}: question "${q.id}" question must not be blank`, errs);

    if (typeof q.group === 'string' && q.group.trim() && !groupIds.has(q.group)) {
      errs.push(`${label}: question "${q.id}" references unknown group "${q.group}"`);
    }

    if (Array.isArray(q.options)) {
      q.options.forEach((o, oi) => checkBlankString(o, `${label}: question "${q.id}" option[${oi}] must not be blank`, errs));
      if (!allowDraft && (q.options.some(isPlaceholderText) || isPlaceholderText(q.reason) || isPlaceholderText(q.title))) {
        errs.push(`${label}: question "${q.id}" contains draft placeholder text — fill concrete choices or pass --draft to preview`);
      }
    }

    if (q.raci && typeof q.raci === 'object' && !Array.isArray(q.raci)) {
      let deciders = 0;
      for (const [pid, role] of Object.entries(q.raci)) {
        const party = partyMap.get(pid);
        if (!party) {
          errs.push(`${label}: question "${q.id}" references unknown party "${pid}"`);
          continue;
        }
        if (typeof role !== 'string' || !/^[ARCI]+$/.test(role)) continue;
        if (role.includes('A')) deciders++;
        if (party.isPlatform && (role.includes('A') || role.includes('R'))) {
          errs.push(`${label}: platform party "${pid}" must not have A or R on "${q.id}"`);
        }
      }
      if (deciders !== 1) {
        errs.push(`${label}: question "${q.id}" must have exactly 1 deciding party (A), found ${deciders}`);
      }
    }

    if (q.proposal !== null && q.proposal !== undefined) {
      proposalCount++;
      if (Number.isInteger(q.proposal) && Array.isArray(q.options) && q.proposal >= q.options.length) {
        errs.push(`${label}: question "${q.id}" has out-of-range proposal=${q.proposal}`);
      }
      if (typeof q.reason !== 'string' || !q.reason.trim()) {
        errs.push(`${label}: question "${q.id}" has proposal=${q.proposal} without reason`);
      }
    } else {
      factCount++;
    }
  }

  for (const q of spec.questions) {
    if (!q || typeof q.id !== 'string') continue;
    for (const depId of q.dependsOn || []) {
      if (!questionsById.has(depId)) {
        errs.push(`${label}: question "${q.id}" depends on unknown question "${depId}"`);
      }
    }
    if (q.mootWhen !== undefined && q.mootWhen !== null) {
      const rules = Array.isArray(q.mootWhen) ? q.mootWhen : [q.mootWhen];
      for (const rule of rules) {
        if (!rule || typeof rule !== 'object' || typeof rule.id !== 'string') continue;
        const targetQ = questionsById.get(rule.id);
        if (!targetQ) {
          errs.push(`${label}: question "${q.id}" mootWhen references unknown question "${rule.id}"`);
          continue;
        }
        for (const condKey of ['eq', 'neq']) {
          if (rule[condKey] !== undefined && /^\d+$/.test(String(rule[condKey]))) {
            const idx = Number(rule[condKey]);
            if (Array.isArray(targetQ.options) && (idx < 0 || idx >= targetQ.options.length)) {
              errs.push(`${label}: question "${q.id}" mootWhen.${condKey}="${rule[condKey]}" is out of range for "${rule.id}"`);
            }
          }
        }
      }
    }
  }
  detectMootCycles(spec.questions, errs, label);

  validateLinks(spec.links, `${label}: spec`, errs);
  for (const g of spec.groups || []) {
    if (g && typeof g === 'object') validateLinks(g.links, `${label}: group "${g.id || '?'}"`, errs);
  }
  for (const q of spec.questions) {
    if (q && typeof q === 'object') validateLinks(q.links, `${label}: question "${q.id || '?'}"`, errs);
  }
  if (spec.comparison && Array.isArray(spec.comparison.cards)) {
    spec.comparison.cards.forEach((card, ci) => {
      if (!card || typeof card !== 'object') return;
      validateLinks(card.links, `${label}: comparison.cards[${ci}]`, errs);
      if (card.image && typeof card.image === 'object') {
        if (typeof card.image.src !== 'string' || !/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i.test(card.image.src.trim())) {
          errs.push(`${label}: comparison.cards[${ci}].image.src must be an inlined data:image/...;base64,... URI (or a local image file inlined via build.mjs)`);
        }
      }
    });
  }

  const openCount = spec.spec?.openCount;
  const unprovableCount = spec.spec?.unprovableCount || 0;
  if (Number.isInteger(openCount) && openCount >= 0 && topicIds.size > openCount + unprovableCount) {
    errs.push(`${label}: topic count ${topicIds.size} exceeds spec limit ${openCount + unprovableCount}`);
  }

  return {
    errs,
    stats: {
      topics: topicIds.size,
      limit: typeof openCount === 'number' ? openCount + unprovableCount : null,
      questions: spec.questions.length,
      proposals: proposalCount,
      facts: factCount
    }
  };
}

export function extractJsonIsland(html, id) {
  const re = new RegExp(`<script\\b[^>]*\\bid=["']${id}["'][^>]*>([\\s\\S]*?)<\\/script>`, 'i');
  const m = html.match(re);
  if (!m) return null;
  return JSON.parse(m[1]);
}

function validateRepoSelf(root, errors) {
  const versionPath = path.join(root, 'VERSION');
  const skillPath = path.join(root, 'skills', 'open-points-overview', 'SKILL.md');
  const requiredFiles = [
    'README.md',
    'CHANGELOG.md',
    'IDEAS.md',
    'LICENSE',
    'AGENTS.md',
    'CLAUDE.md',
    'package.json',
    'extension.yml',
    'config-template.yml',
    'commands/speckit.clarifier.page.md',
    'commands/speckit.clarifier.merge.md',
    'template/overview.html'
  ];
  const schemaFiles = ['schema/context.schema.json', 'schema/spec.schema.json'];

  let version = '';
  if (!fs.existsSync(versionPath)) {
    errors.push('Missing VERSION file');
  } else {
    version = fs.readFileSync(versionPath, 'utf8').trim();
    if (!/^\d+\.\d+\.\d+$/.test(version)) {
      errors.push(`VERSION must be SemVer (x.y.z), found "${version}"`);
    }
  }

  if (!fs.existsSync(skillPath)) {
    errors.push('Missing skills/open-points-overview/SKILL.md');
  } else {
    const skill = fs.readFileSync(skillPath, 'utf8');
    const fm = skill.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) {
      errors.push('SKILL.md missing YAML frontmatter');
    } else {
      const vm = fm[1].match(/^version:\s*(.+)$/m);
      const skillVersion = vm ? vm[1].trim().replace(/^['"]|['"]$/g, '') : '';
      if (!skillVersion) {
        errors.push('SKILL.md frontmatter missing version');
      } else if (version && skillVersion !== version) {
        errors.push(`Version mismatch: VERSION is "${version}" but SKILL.md has "${skillVersion}"`);
      }
    }
  }

  for (const rel of requiredFiles) {
    if (!fs.existsSync(path.join(root, rel))) {
      errors.push(`Missing ${rel}`);
    }
  }

  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (version && pkg.version !== version) {
        errors.push(`Version mismatch: VERSION is "${version}" but package.json has "${pkg.version}"`);
      }
    } catch (err) {
      errors.push(`Invalid JSON in package.json: ${err.message}`);
    }
  }

  const extPath = path.join(root, 'extension.yml');
  if (fs.existsSync(extPath)) {
    const extYml = fs.readFileSync(extPath, 'utf8');
    if (!/^schema_version:\s*["']?1\.0["']?\s*$/m.test(extYml)) {
      errors.push('extension.yml must declare schema_version: "1.0"');
    }
    if (!/^\s*id:\s*["']?clarifier["']?\s*$/m.test(extYml)) {
      errors.push('extension.yml must declare extension.id: "clarifier"');
    }
    const extVerMatch = extYml.match(/^\s*version:\s*["']?(\d+\.\d+\.\d+)["']?\s*$/m);
    if (!extVerMatch) {
      errors.push('extension.yml missing extension.version');
    } else if (version && extVerMatch[1] !== version) {
      errors.push(`Version mismatch: VERSION is "${version}" but extension.yml has "${extVerMatch[1]}"`);
    }
    if (!/after_clarify:[\s\S]*?command:\s*["']?speckit\.clarifier\.page["']?/m.test(extYml)) {
      errors.push('extension.yml must define hooks.after_clarify -> speckit.clarifier.page');
    }
    for (const m of extYml.matchAll(/^\s*(?:file|template):\s*["']?([^\s"']+)["']?\s*$/gm)) {
      if (!fs.existsSync(path.join(root, m[1]))) {
        errors.push(`extension.yml references missing file "${m[1]}"`);
      }
    }
  }

  for (const rel of schemaFiles) {
    const p = path.join(root, rel);
    if (!fs.existsSync(p)) {
      errors.push(`Missing ${rel}`);
    } else {
      try {
        JSON.parse(fs.readFileSync(p, 'utf8'));
      } catch (err) {
        errors.push(`Invalid JSON in ${rel}: ${err.message}`);
      }
    }
  }

  return version;
}

function runCli() {
  const root = process.cwd();
  const errors = [];
  const targets = process.argv.slice(2);
  let version = '';

  const isClarifierRepo =
    fs.existsSync(path.join(root, 'VERSION')) &&
    fs.existsSync(path.join(root, 'template', 'overview.html')) &&
    fs.existsSync(path.join(root, 'schema', 'spec.schema.json'));

  if (targets.length === 0) {
    if (!isClarifierRepo) {
      console.error('Usage: clarifier validate <file.html ...>');
      process.exit(1);
    }
    version = validateRepoSelf(root, errors);
  }

  const htmlFiles = targets.length > 0 ? targets : [
    'example.html',
    'examples/generic-plan/open-points.html',
    'examples/speckit-sso/open-points.html',
    'examples/openspec-webhooks/open-points.html'
  ];
  const summaries = [];

  for (const rel of htmlFiles) {
    const full = path.resolve(root, rel);
    if (!fs.existsSync(full)) {
      errors.push(`Missing HTML file: ${rel}`);
      continue;
    }
    const html = fs.readFileSync(full, 'utf8');
    if (/<script[^>]+src=["']https?:\/\//i.test(html)) {
      errors.push(`${rel}: external <script src="http..."> tag found`);
    }
    if (/<link[^>]+href=["']https?:\/\//i.test(html)) {
      errors.push(`${rel}: external <link href="http..."> tag found`);
    }
    let specData;
    try {
      specData = extractJsonIsland(html, 'spec-data');
    } catch (err) {
      errors.push(`${rel}: invalid #spec-data JSON (${err.message})`);
      continue;
    }
    if (!specData) {
      errors.push(`${rel}: missing <script type="application/json" id="spec-data">`);
      continue;
    }
    try {
      const saved = extractJsonIsland(html, 'saved');
      if (saved === null) errors.push(`${rel}: missing <script type="application/json" id="saved">`);
    } catch (err) {
      errors.push(`${rel}: invalid #saved JSON (${err.message})`);
    }

    const { errs, stats } = validatePayload(specData, rel);
    errors.push(...errs);
    if (errs.length === 0 && stats) {
      const lim = stats.limit !== null ? `${stats.topics}<=${stats.limit}` : `${stats.topics}`;
      summaries.push(`${rel} (${lim} topics, ${stats.questions} Qs, ${stats.proposals} proposals, ${stats.facts} facts)`);
    }
  }

  if (errors.length > 0) {
    for (const e of errors) console.error(`ERROR: ${e}`);
    process.exit(1);
  }

  const prefix = targets.length === 0 ? `version ${version} synced; ` : '';
  console.log(`OK: ${prefix}validated ${summaries.join('; ')}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
