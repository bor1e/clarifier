import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function readPackageVersion() {
  const versionPath = path.join(ROOT, 'VERSION');
  return fs.existsSync(versionPath) ? fs.readFileSync(versionPath, 'utf8').trim() : '2.10.0';
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Parses an Atlassian Cloud Jira issue or Confluence page URL.
 * @param {string} rawUrl
 * @returns {{ kind: 'jira', siteOrigin: string, issueKey: string, url: string } | { kind: 'confluence', siteOrigin: string, pageId: string, url: string } | null}
 */
export function parseAtlassianTarget(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !/\.atlassian\.net$/i.test(parsed.hostname)) {
    return null;
  }
  const siteOrigin = parsed.origin;
  const cleanUrl = parsed.href;

  const jiraBrowse = parsed.pathname.match(/^\/(?:browse|issues)\/([A-Z][A-Z0-9_]*-\d+)\/?$/i);
  if (jiraBrowse) {
    return { kind: 'jira', siteOrigin, issueKey: jiraBrowse[1].toUpperCase(), url: cleanUrl };
  }
  const selectedIssue = parsed.searchParams.get('selectedIssue');
  if (selectedIssue && /^[A-Z][A-Z0-9_]*-\d+$/i.test(selectedIssue)) {
    return { kind: 'jira', siteOrigin, issueKey: selectedIssue.toUpperCase(), url: cleanUrl };
  }

  const confPage = parsed.pathname.match(/^\/wiki\/spaces\/[^/]+\/pages\/(\d+)(?:\/|$)/i);
  if (confPage) {
    return { kind: 'confluence', siteOrigin, pageId: confPage[1], url: cleanUrl };
  }

  return null;
}

/**
 * Collects unique Atlassian Cloud targets with their owning scope from a Clarifier spec.
 * @param {object} spec
 */
export function collectAtlassianTargets(spec) {
  const out = [];
  const seen = new Set();

  function addLinks(links, scope, extra = {}) {
    for (const l of links || []) {
      const target = parseAtlassianTarget(l?.url);
      if (!target) continue;
      const dedupeKey = `${target.kind}:${target.siteOrigin}:${target.issueKey || target.pageId}:${scope}:${extra.groupId || ''}:${extra.questionId || ''}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({ target, label: l?.label || target.url, scope, ...extra });
    }
  }

  addLinks(spec?.links, 'spec');
  for (const c of spec?.comparison?.cards || []) {
    addLinks(c?.links, 'spec');
  }
  for (const g of spec?.groups || []) {
    addLinks(g?.links, 'group', { groupId: g.id });
  }
  for (const q of spec?.questions || []) {
    addLinks(q?.links, 'question', { questionId: q.id });
  }
  return out;
}

/**
 * Formats one ultra-short comment line for a resolved decision.
 * @param {string} version
 * @param {{ id: string, by: string, answer: string }} item
 */
export function formatDecisionLine(version, item) {
  const ver = version || readPackageVersion();
  if (item.byFacilitator) {
    return `clarifier v${ver}: clarified by ${item.clarifiedBy || item.by} that: ${item.id} -> ${item.answer}`;
  }
  const byLine = `${item.by}${item.clarifiedBy ? ` (clarified by ${item.clarifiedBy})` : ''}`;
  return `clarifier v${ver}: decided by ${byLine} that: ${item.id} -> ${item.answer}`;
}

/**
 * Groups resolved decisions by Atlassian Cloud Jira/Confluence target.
 * @param {object} spec
 * @param {Array<{ id: string, by: string, answer: string }>} resolved
 * @param {string} [version]
 */
export function buildPublishPlan(spec, resolved, version = readPackageVersion()) {
  if (!Array.isArray(resolved) || resolved.length === 0) return [];
  const resolvedById = new Map(resolved.map((r) => [r.id, r]));
  const groupByQ = new Map((spec?.questions || []).map((q) => [q.id, q.group]));
  const byTarget = new Map();

  for (const entry of collectAtlassianTargets(spec)) {
    const tKey = `${entry.target.kind}:${entry.target.siteOrigin}:${entry.target.issueKey || entry.target.pageId}`;
    if (!byTarget.has(tKey)) {
      byTarget.set(tKey, { target: entry.target, items: new Map() });
    }
    const bucket = byTarget.get(tKey);
    if (entry.scope === 'spec') {
      for (const r of resolved) bucket.items.set(r.id, r);
    } else if (entry.scope === 'group') {
      for (const r of resolved) {
        if (groupByQ.get(r.id) === entry.groupId) bucket.items.set(r.id, r);
      }
    } else if (entry.scope === 'question') {
      const r = resolvedById.get(entry.questionId);
      if (r) bucket.items.set(r.id, r);
    }
  }

  const plan = [];
  for (const bucket of byTarget.values()) {
    if (bucket.items.size === 0) continue;
    const list = [...bucket.items.values()];
    const lines = list.map((item) => formatDecisionLine(version, item));
    plan.push({
      target: bucket.target,
      questionIds: list.map((item) => item.id),
      lines,
      body: lines.join('\n')
    });
  }
  return plan;
}

/**
 * Publishes comment lines to Atlassian Cloud Jira/Confluence targets (or returns dry-run preview).
 * @param {ReturnType<typeof buildPublishPlan>} plan
 * @param {{ email?: string, apiToken?: string, dryRun?: boolean, fetchImpl?: typeof fetch }} opts
 */
export async function publishToAtlassian(plan, opts = {}) {
  const { email = '', apiToken = '', dryRun = false, fetchImpl = globalThis.fetch } = opts;
  if (dryRun) {
    return {
      dryRun: true,
      posted: plan.map((p) => ({ target: p.target, body: p.body }))
    };
  }
  if (!String(email).trim() || !String(apiToken).trim()) {
    throw new Error('Missing ATLASSIAN_EMAIL or ATLASSIAN_API_TOKEN environment variable.');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch API is unavailable in this Node runtime.');
  }

  const auth = Buffer.from(`${email.trim()}:${apiToken.trim()}`, 'utf8').toString('base64');
  const headers = {
    Authorization: `Basic ${auth}`,
    Accept: 'application/json',
    'Content-Type': 'application/json'
  };

  const posted = [];
  for (const entry of plan) {
    const { target, lines } = entry;
    let endpoint = '';
    let payload = null;
    if (target.kind === 'jira') {
      endpoint = `${target.siteOrigin}/rest/api/3/issue/${encodeURIComponent(target.issueKey)}/comment`;
      payload = {
        body: {
          type: 'doc',
          version: 1,
          content: lines.map((line) => ({
            type: 'paragraph',
            content: [{ type: 'text', text: line }]
          }))
        }
      };
    } else {
      endpoint = `${target.siteOrigin}/wiki/api/v2/footer-comments`;
      payload = {
        pageId: target.pageId,
        body: {
          representation: 'storage',
          value: lines.map((line) => `<p>${escapeXml(line)}</p>`).join('')
        }
      };
    }

    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      throw new Error(`Atlassian API error (${res.status}) for ${target.url}`);
    }
    posted.push({ target, body: entry.body, status: res.status });
  }

  return { dryRun: false, posted };
}
