#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
let inputArg = '';
let ctxArg = '';
let outDirArg = '';
let lang = 'en';
let force = false;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--context' || args[i] === '-c') ctxArg = args[++i] || '';
  else if (args[i] === '--out-dir' || args[i] === '-d') outDirArg = args[++i] || '';
  else if (args[i] === '--lang' || args[i] === '-l') lang = args[++i] === 'de' ? 'de' : 'en';
  else if (args[i] === '--force' || args[i] === '-f') force = true;
  else if (!inputArg) inputArg = args[i];
  else {
    console.error(`Unexpected argument: ${args[i]}`);
    process.exit(1);
  }
}

if (!inputArg) {
  console.error('Usage: node scripts/init-case.mjs <plan.md|spec.md|proposal.md> [--context <context.json>] [--out-dir <dir>] [--lang en|de] [--force]');
  process.exit(1);
}

const root = process.cwd();
const inPath = path.resolve(root, inputArg);
const md = fs.readFileSync(inPath, 'utf8');
const outDir = outDirArg ? path.resolve(root, outDirArg) : path.dirname(inPath);
fs.mkdirSync(outDir, { recursive: true });

function normalizeSlug(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'open-points';
}

const titleMatch = md.match(/^#\s+(.+)$/m);
const title = titleMatch ? titleMatch[1].replace(/^(Feature Plan|Specification|Proposal|Change):\s*/i, '').trim() : path.basename(inPath, path.extname(inPath));
const slug = normalizeSlug(title);
const logo = slug.split('-').slice(0, 2).map((w) => w[0]?.toUpperCase() || '').join('') || 'CL';
const verMatch = md.match(/\*\*Version:\*\*\s*([^\s,|]+)/i);
const specVersion = verMatch ? verMatch[1] : '0.1.0';
const relInput = path.relative(root, inPath) || path.basename(inPath);

function extractMdLinks(text) {
  const links = [];
  const seen = new Set();
  const cleaned = String(text || '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
      const cleanLabel = label.trim();
      const cleanUrl = url.trim();
      if (cleanLabel && cleanUrl && !seen.has(cleanUrl)) {
        seen.add(cleanUrl);
        links.push({ label: cleanLabel, url: cleanUrl });
      }
      return cleanLabel;
    })
    .replace(/\s+/g, ' ')
    .trim();
  return { text: cleaned, links };
}

function pushUniqueLinks(target, items) {
  const seen = new Set(target.map((l) => l.url));
  for (const item of items) {
    if (!seen.has(item.url)) {
      seen.add(item.url);
      target.push(item);
    }
  }
}

function defaultRaciForContext(contextFile) {
  if (!contextFile) return { PO: 'A', BIZ: 'C', ARCH: 'C' };
  const ctxPath = path.resolve(root, contextFile);
  if (!fs.existsSync(ctxPath)) {
    console.error(`ERROR: context file not found: ${contextFile}`);
    process.exit(1);
  }
  const ctxObj = JSON.parse(fs.readFileSync(ctxPath, 'utf8'));
  const activeParties = (ctxObj.parties || []).filter((p) => p && !p.isPlatform && p.id);
  if (activeParties.length === 0) {
    console.error(`ERROR: ${contextFile} contains no non-platform party to assign A.`);
    process.exit(1);
  }
  const raci = { [activeParties[0].id]: 'A' };
  for (const p of activeParties.slice(1, 3)) {
    raci[p.id] = 'C';
  }
  return raci;
}

// Extract open points using the 3-rule Markdown contract (ignoring fenced code blocks):
// 1. [NEEDS CLARIFICATION: ...] anywhere
// 2. Explicit OQ-<n>: / Q-<n>: bullets anywhere (never US-x / FR-x / REQ-x)
// 3. Unchecked bullets or numbered items under ## Open Questions / ## Offene Fragen
const extracted = [];
const topLinks = [];
const seenIds = new Set();
function uniqueId(base) {
  let candidate = base;
  let suffix = 2;
  while (seenIds.has(candidate)) {
    candidate = `${base}-${suffix++}`;
  }
  seenIds.add(candidate);
  return candidate;
}

let idx = 1;
let openSectionLevel = 0;
let linkSectionLevel = 0;
let inCodeFence = false;
const OPEN_HEADING_RE = /\b(open\s+questions?|offene\s+(?:fragen|punkte))\b/i;
const LINKS_HEADING_RE = /\b(links?|references?|sources?|quellen|verweise)\b/i;

for (const line of md.split(/\r?\n/)) {
  if (/^\s*(?:```|~~~)/.test(line)) {
    inCodeFence = !inCodeFence;
    continue;
  }
  if (inCodeFence) continue;

  const heading = line.match(/^(#{1,6})\s+(.+)$/);
  if (heading) {
    const level = heading[1].length;
    if (OPEN_HEADING_RE.test(heading[2])) {
      openSectionLevel = level;
    } else if (openSectionLevel > 0 && level <= openSectionLevel) {
      openSectionLevel = 0;
    }
    if (LINKS_HEADING_RE.test(heading[2])) {
      linkSectionLevel = level;
    } else if (linkSectionLevel > 0 && level <= linkSectionLevel) {
      linkSectionLevel = 0;
    }
    continue;
  }
  const inOpenSection = openSectionLevel > 0;

  const ncMatches = [...line.matchAll(/\[NEEDS CLARIFICATION:\s*((?:[^[\]]|\[[^\]]*\]\([^)]+\))+)\]/gi)];
  if (ncMatches.length > 0) {
    for (const nc of ncMatches) {
      const parsed = extractMdLinks(nc[1]);
      extracted.push({ id: uniqueId(`Q-${idx++}`), text: parsed.text, ref: `[NEEDS CLARIFICATION]`, links: parsed.links });
    }
    continue;
  }

  const tagged = line.match(/^\s*[-*]\s+`?((?:OQ|Q)-\d+)`?(?:\s*\([^)]*\))?:\s*(.+)$/i);
  if (tagged) {
    const parsed = extractMdLinks(tagged[2]);
    const rawId = tagged[1].toUpperCase();
    extracted.push({ id: uniqueId(rawId), text: parsed.text, ref: rawId, links: parsed.links });
    continue;
  }

  if (inOpenSection) {
    if (/^\s*(?:[-*]|\d+[.)])\s+\[[xX]\]\s+/.test(line)) {
      continue;
    }
    const item = line.match(/^\s*(?:[-*]|\d+[.)])\s+(?:\[\s\]\s+)?(.+)$/);
    if (item) {
      let rawText = item[1].trim();
      let baseId = `Q-${idx++}`;
      let ref = baseId;
      const prefix = rawText.match(/^(?:`|\*\*)?((?!US-|FR-|REQ-)[A-Z]{1,4}-?\d+)(?:`|\*\*)?:\s*(.+)$/);
      if (prefix) {
        baseId = prefix[1];
        ref = prefix[1];
        rawText = prefix[2].trim();
      }
      const parsed = extractMdLinks(rawText);
      extracted.push({ id: uniqueId(baseId), text: parsed.text, ref, links: parsed.links });
      continue;
    }
  }

  if (linkSectionLevel > 0 || /^\s*(?:[-*]\s*)?(?:figma|jira|confluence|github|gitlab|azure\s*devops|ado|spec|prd|design)\s*:\s*/i.test(line)) {
    const parsed = extractMdLinks(line);
    if (parsed.links.length > 0) pushUniqueLinks(topLinks, parsed.links);
  }
}

if (extracted.length === 0) {
  console.error([
    `ERROR: No open points found in "${relInput}".`,
    'init-case.mjs expects one of the 3 standard Markdown conventions:',
    '  1. [NEEDS CLARIFICATION: ...]',
    '  2. Unchecked bullets or numbered items under "## Open Questions" / "## Offene Fragen"',
    '  3. Explicit "- OQ-1: ..." or "- Q-1: ..." items',
    'For non-standard prose specs, use skills/open-points-overview/SKILL.md to generate spec.json directly.'
  ].join('\n'));
  process.exit(1);
}

const defaultRaci = defaultRaciForContext(ctxArg);

const spec = {
  id: slug,
  logo,
  brand: title.slice(0, 24),
  subtitle: `From ${path.basename(inPath)}`,
  title,
  lead: `Open points extracted from ${path.basename(inPath)}. Replace placeholder options and RACI before sharing.`,
  spec: {
    file: relInput,
    version: specVersion,
    date: new Date().toISOString().slice(0, 10),
    openCount: extracted.length,
    unprovableCount: 0
  },
  ...(topLinks.length > 0 ? { links: topLinks } : {}),
  groups: [{ id: 'open', title: lang === 'de' ? 'Offene Punkte' : 'Open Points' }],
  topics: {},
  questions: extracted.map((item) => ({
    id: item.id,
    group: 'open',
    topic: null,
    title: item.text.length > 72 ? `${item.text.slice(0, 69)}...` : item.text,
    question: item.text,
    context: `Extracted from ${path.basename(inPath)} (${item.ref}).`,
    options: ['Option A (replace with concrete choice)', 'Option B (replace with concrete choice)'],
    proposal: null,
    reason: 'Review with AI/team: add proposal + reason, or keep null if fact question.',
    raci: { ...defaultRaci },
    ref: item.ref,
    ...(item.links && item.links.length > 0 ? { links: item.links } : {}),
    dependsOn: []
  })),
  sources: [relInput]
};

const specOut = path.join(outDir, 'spec.json');
const ctxOut = path.join(outDir, 'context.json');

if (!force) {
  if (fs.existsSync(specOut)) {
    console.error(`ERROR: ${path.relative(root, specOut)} already exists. Pass --force to overwrite.`);
    process.exit(1);
  }
  if (!ctxArg && fs.existsSync(ctxOut)) {
    console.error(`ERROR: ${path.relative(root, ctxOut)} already exists. Pass --force or --context.`);
    process.exit(1);
  }
}

fs.writeFileSync(specOut, JSON.stringify(spec, null, 2) + '\n', 'utf8');

let ctxRelForCmd = ctxArg;
if (!ctxArg) {
  const defaultCtx = {
    lang,
    org: 'Delivery Team',
    assignmentNote: 'Proposed default team roles. Adjust once and reuse across specs.',
    constraints: [
      'An AI coding agent implements after sign-off — ambiguities must be closed beforehand.',
      'Platform team receives no product requirement questions (consulted only on infra/deploy changes).'
    ],
    parties: [
      { id: 'BIZ', name: lang === 'de' ? 'Fachbereich' : 'Business', short: 'Biz', color: '#7b3fb5', role: 'Business & Compliance', job: 'Decides domain rules and supplies facts.', isPlatform: false },
      { id: 'PO', name: 'Product Owner', short: 'PO', color: '#1c6dd0', role: 'Product Management', job: 'Decides UX defaults and scope trade-offs.', isPlatform: false },
      { id: 'ARCH', name: lang === 'de' ? 'Architekt' : 'Architect', short: 'Arch', color: '#0e7c86', role: 'Software Architect', job: 'Decides interfaces, data flows, and bounds.', isPlatform: false },
      { id: 'PLAT', name: lang === 'de' ? 'Plattform-Team' : 'Platform Team', short: 'Plat', color: '#5c7a1f', role: 'Central Platform / Ops', job: 'Consulted only when build or deployment infra changes.', isPlatform: true }
    ]
  };
  fs.writeFileSync(ctxOut, JSON.stringify(defaultCtx, null, 2) + '\n', 'utf8');
  ctxRelForCmd = path.relative(root, ctxOut);
}

const specRelForCmd = path.relative(root, specOut);
const htmlRelForCmd = path.relative(root, path.join(outDir, 'open-points.html'));
console.log(`Scaffolded ${specRelForCmd} (${extracted.length} starter questions).`);
console.log(`Next:\n  1. Refine options, proposals, and RACI in ${specRelForCmd} (see skills/open-points-overview/SKILL.md)\n  2. node scripts/build.mjs ${ctxRelForCmd} ${specRelForCmd} -o ${htmlRelForCmd}`);
