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
    return;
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
  return /replace with concrete choice|Review with AI\/team|^Option [A-D]\s*\(/i.test(String(s || ''));
}

function validateLinks(links, ctxLabel, errs) {
  if (links === undefined) return;
  if (!Array.isArray(links)) {
    errs.push(`${ctxLabel}: links must be an array`);
    return;
  }
  links.forEach((link, idx) => {
    const loc = `${ctxLabel}.links[${idx}]`;
    if (!link || typeof link !== 'object') return;
    if (typeof link.label !== 'string' || !link.label.trim()) {
      errs.push(`${loc}: label must be a non-empty string`);
    }
    if (typeof link.url !== 'string') {
      errs.push(`${loc}: url must be a string`);
      return;
    }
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

  if (ctx.lang !== undefined && ctx.lang !== 'de' && ctx.lang !== 'en') {
    errs.push(`${label}: context.lang must be "de" or "en", found "${ctx.lang}"`);
  }

  if (ctx.principles !== undefined) {
    if (!Array.isArray(ctx.principles) || ctx.principles.some((x) => typeof x !== 'string' || !x.trim())) {
      errs.push(`${label}: context.principles must be an array of non-empty strings`);
    }
  }

  if (ctx.defaultRule !== undefined) {
    if (typeof ctx.defaultRule !== 'string' || !ctx.defaultRule.trim()) {
      errs.push(`${label}: context.defaultRule must be a non-empty string`);
    }
  }

  if (!Array.isArray(ctx.parties) || ctx.parties.length === 0) {
    errs.push(`${label}: context.parties must be a non-empty array`);
    return { errs, stats: null };
  }

  const partyMap = new Map();
  for (const p of ctx.parties) {
    if (!p || typeof p.id !== 'string' || !p.id.trim()) {
      errs.push(`${label}: party missing id`);
      continue;
    }
    if (partyMap.has(p.id)) {
      errs.push(`${label}: duplicate party id "${p.id}"`);
    }
    partyMap.set(p.id, p);
    for (const field of ['name', 'color', 'role', 'job']) {
      if (typeof p[field] !== 'string' || !p[field].trim()) {
        errs.push(`${label}: party "${p.id}" missing "${field}"`);
      }
    }
    if (typeof p.color === 'string' && !/^#[0-9a-fA-F]{3,8}$/.test(p.color)) {
      errs.push(`${label}: party "${p.id}" color must be hex (#rgb..#rrggbbaa), found "${p.color}"`);
    }
    if (p.consultWhen !== undefined && (typeof p.consultWhen !== 'string' || !p.consultWhen.trim())) {
      errs.push(`${label}: party "${p.id}" consultWhen must be a non-empty string`);
    }
    if (p.contact !== undefined && (typeof p.contact !== 'string' || !p.contact.trim())) {
      errs.push(`${label}: party "${p.id}" contact must be a non-empty string`);
    }
  }

  if (!Array.isArray(spec.groups) || spec.groups.length === 0) {
    errs.push(`${label}: spec.groups must be a non-empty array`);
  }
  const groupIds = new Set((spec.groups || []).map((g) => g?.id).filter(Boolean));

  if (!Array.isArray(spec.questions) || spec.questions.length === 0) {
    errs.push(`${label}: spec.questions must be a non-empty array`);
    return { errs, stats: null };
  }

  const seenQ = new Set();
  const topicIds = new Set();
  let proposalCount = 0;
  let factCount = 0;

  for (const q of spec.questions) {
    if (!q || typeof q.id !== 'string' || !q.id.trim()) {
      errs.push(`${label}: question missing valid id`);
      continue;
    }
    if (seenQ.has(q.id)) {
      errs.push(`${label}: duplicate question id "${q.id}"`);
    }
    seenQ.add(q.id);
    topicIds.add(q.topic || q.id);

    if (typeof q.title !== 'string' || !q.title.trim()) {
      errs.push(`${label}: question "${q.id}" missing title`);
    }
    if (typeof q.question !== 'string' || !q.question.trim()) {
      errs.push(`${label}: question "${q.id}" missing question text`);
    }
    if (!groupIds.has(q.group)) {
      errs.push(`${label}: question "${q.id}" references unknown group "${q.group}"`);
    }
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) {
      errs.push(`${label}: question "${q.id}" must have 2..4 options`);
    } else if (q.options.some((o) => typeof o !== 'string' || !o.trim())) {
      errs.push(`${label}: question "${q.id}" options must all be non-empty strings`);
    } else if (!allowDraft && (q.options.some(isPlaceholderText) || isPlaceholderText(q.reason) || isPlaceholderText(q.title))) {
      errs.push(`${label}: question "${q.id}" contains draft placeholder text — fill concrete choices or pass --draft to preview`);
    }

    if (!q.raci || typeof q.raci !== 'object') {
      errs.push(`${label}: question "${q.id}" missing raci map`);
    } else {
      let deciders = 0;
      for (const [pid, role] of Object.entries(q.raci)) {
        const party = partyMap.get(pid);
        if (!party) {
          errs.push(`${label}: question "${q.id}" references unknown party "${pid}"`);
          continue;
        }
        if (typeof role !== 'string' || !/^[ARCI]+$/.test(role)) {
          errs.push(`${label}: question "${q.id}" has invalid RACI value "${role}" for "${pid}" (must match /^[ARCI]+$/)`);
          continue;
        }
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
      if (!Number.isInteger(q.proposal) || q.proposal < 0 || q.proposal >= (q.options?.length || 0)) {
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
    for (const depId of q.dependsOn || []) {
      if (!seenQ.has(depId)) {
        errs.push(`${label}: question "${q.id}" depends on unknown question "${depId}"`);
      }
    }
    if (q.mootWhen !== undefined && q.mootWhen !== null) {
      const rules = Array.isArray(q.mootWhen) ? q.mootWhen : [q.mootWhen];
      if (!rules.length) {
        errs.push(`${label}: question "${q.id}" mootWhen array must not be empty`);
      }
      for (const rule of rules) {
        if (!rule || typeof rule !== 'object' || typeof rule.id !== 'string' || !seenQ.has(rule.id)) {
          errs.push(`${label}: question "${q.id}" mootWhen references unknown question "${rule?.id}"`);
        } else if (rule.eq === undefined && rule.neq === undefined) {
          errs.push(`${label}: question "${q.id}" mootWhen rule for "${rule.id}" needs eq or neq`);
        }
      }
    }
  }

  if (spec.keystone?.id && !seenQ.has(spec.keystone.id)) {
    errs.push(`${label}: keystone "${spec.keystone.id}" not found in spec.questions`);
  }

  validateLinks(spec.links, `${label}: spec`, errs);
  for (const g of spec.groups || []) {
    if (g && typeof g === 'object') {
      validateLinks(g.links, `${label}: group "${g.id || '?'}"`, errs);
    }
  }
  for (const q of spec.questions) {
    if (q && typeof q === 'object') {
      validateLinks(q.links, `${label}: question "${q.id || '?'}"`, errs);
    }
  }
  if (spec.comparison && Array.isArray(spec.comparison.cards)) {
    spec.comparison.cards.forEach((card, ci) => {
      if (!card || typeof card !== 'object') return;
      validateLinks(card.links, `${label}: comparison.cards[${ci}]`, errs);
      if (card.image !== undefined && card.image !== null && typeof card.image === 'object') {
        if (typeof card.image.src !== 'string' || !/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i.test(card.image.src.trim())) {
          errs.push(`${label}: comparison.cards[${ci}].image.src must be an inlined data:image/...;base64,... URI (or a local image file inlined via build.mjs)`);
        }
      }
    });
  }

  const openCount = spec.spec?.openCount;
  const unprovableCount = spec.spec?.unprovableCount || 0;
  if (openCount !== undefined && (!Number.isInteger(openCount) || openCount < 0)) {
    errs.push(`${label}: spec.openCount must be a non-negative integer`);
  }
  if (spec.spec?.unprovableCount !== undefined && (!Number.isInteger(spec.spec.unprovableCount) || spec.spec.unprovableCount < 0)) {
    errs.push(`${label}: spec.unprovableCount must be a non-negative integer`);
  }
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

function runCli() {
  const root = process.cwd();
  const errors = [];
  const targets = process.argv.slice(2);
  let version = '';

  if (targets.length === 0) {
    const versionPath = path.join(root, 'VERSION');
    const skillPath = path.join(root, 'skills', 'open-points-overview', 'SKILL.md');
    const requiredFiles = [
      'README.md',
      'CHANGELOG.md',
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
