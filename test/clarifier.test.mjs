import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { validatePayload, extractJsonIsland } from '../scripts/validate.mjs';
import { extractRecipients } from '../scripts/recipients.mjs';

const ROOT = process.cwd();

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

describe('extractJsonIsland', () => {
  it('parses both standard and browser-reordered script attributes', () => {
    const standard = '<script type="application/json" id="saved">{"ok":1}</script>';
    const reordered = '<script id="saved" type="application/json">{"ok":2}</script>';
    assert.deepEqual(extractJsonIsland(standard, 'saved'), { ok: 1 });
    assert.deepEqual(extractJsonIsland(reordered, 'saved'), { ok: 2 });
  });
});

describe('validatePayload invariants', () => {
  const baseCtx = {
    lang: 'en',
    parties: [
      { id: 'PO', name: 'Product Owner', short: 'PO', color: '#1c6dd0', role: 'PO', job: 'Decides scope', isPlatform: false },
      { id: 'PLAT', name: 'Platform', short: 'Plat', color: '#5c7a1f', role: 'Platform', job: 'Infra only', isPlatform: true }
    ]
  };
  const baseSpec = {
    id: 't',
    title: 'Test',
    spec: { file: 'plan.md', version: '0.1.0', openCount: 1, unprovableCount: 0 },
    groups: [{ id: 'g', title: 'General' }],
    questions: [
      {
        id: 'Q-1',
        group: 'g',
        title: 'Choice',
        question: 'Which choice?',
        options: ['Direct download', 'Async email'],
        proposal: 0,
        reason: 'Simpler.',
        raci: { PO: 'A', PLAT: 'C' }
      }
    ]
  };

  it('accepts a valid minimal payload', () => {
    const { errs } = validatePayload({ context: baseCtx, spec: baseSpec }, 'valid');
    assert.deepEqual(errs, []);
  });

  it('rejects platform party with A or R', () => {
    const bad = structuredClone(baseSpec);
    bad.questions[0].raci = { PO: 'A', PLAT: 'R' };
    const { errs } = validatePayload({ context: baseCtx, spec: bad }, 'plat');
    assert.ok(errs.some((e) => e.includes('platform party')));
  });

  it('rejects questions without exactly 1 deciding party (A)', () => {
    const bad = structuredClone(baseSpec);
    bad.questions[0].raci = { PO: 'R', PLAT: 'C' };
    const { errs } = validatePayload({ context: baseCtx, spec: bad }, 'no-a');
    assert.ok(errs.some((e) => e.includes('exactly 1 deciding party')));
  });

  it('rejects unknown mootWhen target', () => {
    const bad = structuredClone(baseSpec);
    bad.questions[0].mootWhen = { id: 'MISSING', eq: '0' };
    const { errs } = validatePayload({ context: baseCtx, spec: bad }, 'moot');
    assert.ok(errs.some((e) => e.includes('mootWhen references unknown question')));
  });

  it('rejects placeholder options unless allowDraft is true', () => {
    const draft = structuredClone(baseSpec);
    draft.questions[0].options = ['Option A (replace with concrete choice)', 'Option B (replace with concrete choice)'];
    const { errs } = validatePayload({ context: baseCtx, spec: draft }, 'draft');
    assert.ok(errs.some((e) => e.includes('placeholder text')));
    const { errs: allowed } = validatePayload({ context: baseCtx, spec: draft }, 'draft', { allowDraft: true });
    assert.deepEqual(allowed, []);
  });

  it('enforces schema rules: hex colors, non-empty string options, valid RACI letters, and non-negative openCount', () => {
    const badColor = structuredClone(baseCtx);
    badColor.parties[0].color = '#fff" onload="alert(1)';
    assert.ok(validatePayload({ context: badColor, spec: baseSpec }, 'color').errs.some((e) => e.includes('pattern')));

    const badOpt = structuredClone(baseSpec);
    badOpt.questions[0].options = [123, 'Valid'];
    assert.ok(validatePayload({ context: baseCtx, spec: badOpt }, 'opt').errs.some((e) => e.includes('expected type string')));

    const badRaci = structuredClone(baseSpec);
    badRaci.questions[0].raci = { PO: 'AZ', PLAT: 'C' };
    assert.ok(validatePayload({ context: baseCtx, spec: badRaci }, 'raci').errs.some((e) => e.includes('pattern')));

    const badCount = structuredClone(baseSpec);
    badCount.spec.openCount = -1;
    assert.ok(validatePayload({ context: baseCtx, spec: badCount }, 'count').errs.some((e) => e.includes('minimum 0')));
  });

  it('accepts "Option A (sync)" without --draft, rejects duplicate group IDs, mootWhen cycles, and out-of-range mootWhen indices', () => {
    const realOpt = structuredClone(baseSpec);
    realOpt.questions[0].options = ['Option A (sync)', 'Option B (async)'];
    assert.deepEqual(validatePayload({ context: baseCtx, spec: realOpt }, 'opt-a').errs, []);

    const dupGrp = structuredClone(baseSpec);
    dupGrp.groups.push({ id: 'g', title: 'Duplicate' });
    assert.ok(validatePayload({ context: baseCtx, spec: dupGrp }, 'dup-grp').errs.some((e) => e.includes('duplicate group id')));

    const badIdx = structuredClone(baseSpec);
    badIdx.questions.push({
      id: 'Q-2', group: 'g', title: 'Follow-up', question: 'Which?',
      options: ['One', 'Two'], proposal: null, raci: { PO: 'A' },
      mootWhen: { id: 'Q-1', eq: '5', reason: 'out of range' }
    });
    badIdx.spec.openCount = 2;
    assert.ok(validatePayload({ context: baseCtx, spec: badIdx }, 'bad-idx').errs.some((e) => e.includes('out of range')));

    const cyc = structuredClone(baseSpec);
    cyc.questions[0].mootWhen = { id: 'Q-2', eq: '0' };
    cyc.questions.push({
      id: 'Q-2', group: 'g', title: 'Loop', question: 'Loop?',
      options: ['One', 'Two'], proposal: null, raci: { PO: 'A' },
      mootWhen: { id: 'Q-1', eq: '0' }
    });
    cyc.spec.openCount = 2;
    assert.ok(validatePayload({ context: baseCtx, spec: cyc }, 'cycle').errs.some((e) => e.includes('cycle')));
  });

  it('accepts valid decision-governance fields (principles, defaultRule, consultWhen) and rejects invalid values', () => {
    const goodCtx = structuredClone(baseCtx);
    goodCtx.principles = ['Legal > Data > Sourcing', 'Standard platform over custom'];
    goodCtx.defaultRule = 'Deviations carry burden of proof.';
    goodCtx.parties[1].consultWhen = 'Queues or deployment config change.';
    assert.deepEqual(validatePayload({ context: goodCtx, spec: baseSpec }, 'gov-ok').errs, []);

    const badPrinciplesType = structuredClone(baseCtx);
    badPrinciplesType.principles = 'not-an-array';
    assert.ok(validatePayload({ context: badPrinciplesType, spec: baseSpec }, 'p-arr').errs.some((e) => e.includes('context.principles')));

    const badPrinciplesItem = structuredClone(baseCtx);
    badPrinciplesItem.principles = ['Valid', '   '];
    assert.ok(validatePayload({ context: badPrinciplesItem, spec: baseSpec }, 'p-blank').errs.some((e) => e.includes('context.principles')));

    const badDefault = structuredClone(baseCtx);
    badDefault.defaultRule = '  ';
    assert.ok(validatePayload({ context: badDefault, spec: baseSpec }, 'def').errs.some((e) => e.includes('context.defaultRule')));

    const badConsult = structuredClone(baseCtx);
    badConsult.parties[0].consultWhen = '';
    assert.ok(validatePayload({ context: badConsult, spec: baseSpec }, 'cw').errs.some((e) => e.includes('consultWhen')));
  });

  it('validates a standalone HTML file outside repository root and exits 1 with usage when called with 0 args outside repo', () => {
    const out = execFileSync('node', [
      path.join(ROOT, 'scripts', 'validate.mjs'),
      path.join(ROOT, 'examples', 'generic-plan', 'open-points.html')
    ], { cwd: os.tmpdir(), encoding: 'utf8' });
    assert.ok(out.includes('OK: validated'));

    let exitCode = 0;
    let errTxt = '';
    try {
      execFileSync('node', [path.join(ROOT, 'scripts', 'validate.mjs')], { cwd: os.tmpdir(), stdio: 'pipe' });
    } catch (e) {
      exitCode = e.status;
      errTxt = String(e.stderr);
    }
    assert.equal(exitCode, 1);
    assert.ok(errTxt.includes('Usage: clarifier validate'));
  });
});

describe('build.mjs & init-case.mjs', () => {
  it('builds cleanly even when invoked outside repository root', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-build-'));
    try {
      const outHtml = path.join(tmpDir, 'out.html');
      execFileSync('node', [
        path.join(ROOT, 'scripts', 'build.mjs'),
        path.join(ROOT, 'examples', 'generic-plan', 'context.json'),
        path.join(ROOT, 'examples', 'generic-plan', 'spec.json'),
        '-o',
        outHtml
      ], { cwd: tmpDir, encoding: 'utf8' });
      const html = fs.readFileSync(outHtml, 'utf8');
      assert.ok(html.includes('id="spec-data"'));
      assert.ok(!/<script[^>]+src=["']https?:\/\//i.test(html));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('scaffolds valid spec.json from Spec Kit markers and fails build without --draft', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-init-'));
    try {
      execFileSync('node', [
        path.join(ROOT, 'scripts', 'init-case.mjs'),
        path.join(ROOT, 'examples', 'speckit-sso', 'spec.md'),
        '--out-dir',
        tmpDir
      ], { cwd: ROOT, encoding: 'utf8' });
      const ctx = JSON.parse(fs.readFileSync(path.join(tmpDir, 'context.json'), 'utf8'));
      const spec = JSON.parse(fs.readFileSync(path.join(tmpDir, 'spec.json'), 'utf8'));
      assert.equal(spec.questions.length, 5);
      const { errs } = validatePayload({ context: ctx, spec }, 'scaffolded', { allowDraft: true });
      assert.deepEqual(errs, []);

      let buildFailed = false;
      try {
        execFileSync('node', [
          path.join(ROOT, 'scripts', 'build.mjs'),
          path.join(tmpDir, 'context.json'),
          path.join(tmpDir, 'spec.json'),
          '-o',
          path.join(tmpDir, 'out.html')
        ], { cwd: ROOT, stdio: 'pipe' });
      } catch (e) {
        buildFailed = e.status !== 0 && String(e.stderr).includes('placeholder text');
      }
      assert.ok(buildFailed, 'Expected build without --draft to reject scaffold placeholders');

      execFileSync('node', [
        path.join(ROOT, 'scripts', 'build.mjs'),
        path.join(tmpDir, 'context.json'),
        path.join(tmpDir, 'spec.json'),
        '-o',
        path.join(tmpDir, 'out.html'),
        '--draft'
      ], { cwd: ROOT, stdio: 'pipe' });
      assert.ok(fs.existsSync(path.join(tmpDir, 'out.html')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('extracts plain bullets under ## Open Questions and ignores User Stories (US-1)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-plain-'));
    try {
      const planPath = path.join(tmpDir, 'plan.md');
      fs.writeFileSync(planPath, [
        '# Feature Plan: Invoice Export',
        '',
        '## User Stories',
        '- US-1: As an accountant, I want monthly PDF invoices.',
        '- FR-1: System must support EU VAT rates.',
        '',
        '## Open Questions',
        '- Which VAT rounding mode applies per line or per invoice?',
        '- Should cancelled invoices appear in the export?',
        '- What retention period applies to exported files?'
      ].join('\n'));
      execFileSync('node', [
        path.join(ROOT, 'scripts', 'init-case.mjs'),
        planPath,
        '--out-dir',
        tmpDir
      ], { cwd: ROOT, encoding: 'utf8' });
      const spec = JSON.parse(fs.readFileSync(path.join(tmpDir, 'spec.json'), 'utf8'));
      assert.equal(spec.questions.length, 3);
      assert.ok(spec.questions.every((q) => !q.id.startsWith('US-') && !q.question.includes('accountant')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite existing spec.json unless --force is passed, and extracts multiple markers per line', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-overwrite-'));
    try {
      const mdPath = path.join(tmpDir, 'spec.md');
      fs.writeFileSync(mdPath, '# Multi Marker\n- [NEEDS CLARIFICATION: First?] and [NEEDS CLARIFICATION: Second?]\n');

      execFileSync('node', [path.join(ROOT, 'scripts', 'init-case.mjs'), mdPath, '--out-dir', tmpDir], { cwd: ROOT });
      const spec = JSON.parse(fs.readFileSync(path.join(tmpDir, 'spec.json'), 'utf8'));
      assert.equal(spec.questions.length, 2);

      let overwriteBlocked = false;
      try {
        execFileSync('node', [path.join(ROOT, 'scripts', 'init-case.mjs'), mdPath, '--out-dir', tmpDir], { cwd: ROOT, stdio: 'pipe' });
      } catch (err) {
        overwriteBlocked = err.status === 1 && String(err.stderr).includes('already exists');
      }
      assert.ok(overwriteBlocked);

      execFileSync('node', [path.join(ROOT, 'scripts', 'init-case.mjs'), mdPath, '--out-dir', tmpDir, '--force'], { cwd: ROOT });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('merge-answers.mjs', () => {
  const genericHtml = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
  const ssoHtml = fs.readFileSync(path.join(ROOT, 'examples', 'speckit-sso', 'open-points.html'), 'utf8');

  function withSaved(baseHtml, savedObj) {
    return baseHtml.replace(
      '<script type="application/json" id="saved">{}</script>',
      `<script type="application/json" id="saved">${JSON.stringify(savedObj)}</script>`
    );
  }

  it('enforces single-decider authority: non-deciders only suggest and cannot trigger mootWhen', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-decider-'));
    try {
      // On SSO: SC-1 (A=PO), SC-5 (A=ARCH). Business (BIZ) is NOT the decider for either!
      const bizOnly = path.join(tmpDir, 'biz.html');
      fs.writeFileSync(bizOnly, withSaved(ssoHtml, {
        id: 'b1',
        specId: 'enterprise-sso-login',
        S: { role: 'BIZ', name: 'Bea Business', a: { 'SC-1': { o: '0', t: '', n: '' }, 'SC-5': { o: '0', t: '', n: '' } } }
      }));

      const res1 = JSON.parse(execFileSync('node', [path.join(ROOT, 'scripts', 'merge-answers.mjs'), '--json', bizOnly], { encoding: 'utf8' }));
      assert.equal(res1.summary.resolved, 0);
      assert.equal(res1.summary.suggested, 2);
      assert.equal(res1.summary.moot, 0);

      const prompt = execFileSync('node', [path.join(ROOT, 'scripts', 'merge-answers.mjs'), '--copilot-prompt', bizOnly], { encoding: 'utf8' });
      assert.ok(prompt.includes('Suggested by Non-Deciders (Waiting for Decider — Do NOT Apply Yet)'));
      assert.ok(!prompt.includes('## Moot'));

      // Now PO (the actual decider of SC-1) answers SC-1 = '0' -> SC-1 resolves AND SC-2 becomes moot
      const poReply = path.join(tmpDir, 'po.html');
      fs.writeFileSync(poReply, withSaved(ssoHtml, {
        id: 'p1',
        specId: 'enterprise-sso-login',
        S: { role: 'PO', name: 'Paul PO', a: { 'SC-1': { o: '0', t: '', n: '' } } }
      }));
      const res2 = JSON.parse(execFileSync('node', [path.join(ROOT, 'scripts', 'merge-answers.mjs'), '--json', bizOnly, poReply], { encoding: 'utf8' }));
      assert.equal(res2.summary.resolved, 1);
      assert.equal(res2.resolved[0].id, 'SC-1');
      assert.equal(res2.summary.moot, 1);
      assert.equal(res2.moot[0].id, 'SC-2');
      assert.equal(res2.summary.suggested, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refuses stale answers when option order changed since reply was generated', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-stale-'));
    try {
      const ssoSpec = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', 'speckit-sso', 'spec.json'), 'utf8'));
      const sc3 = ssoSpec.questions.find((q) => q.id === 'SC-3');
      const oldHash = optHash(sc3.options);

      // Swap options of SC-3 and rebuild HTML
      sc3.options = [sc3.options[1], sc3.options[0]];
      const swappedSpecPath = path.join(tmpDir, 'spec.json');
      fs.writeFileSync(swappedSpecPath, JSON.stringify(ssoSpec, null, 2));
      const rebuiltHtml = path.join(tmpDir, 'rebuilt.html');
      execFileSync('node', [
        path.join(ROOT, 'scripts', 'build.mjs'),
        path.join(ROOT, 'examples', 'generic-plan', 'context.json'),
        swappedSpecPath,
        '-o',
        rebuiltHtml
      ], { cwd: ROOT });

      const staleCode = 'CLR1:' + Buffer.from(JSON.stringify({
        v: 1,
        id: 'enterprise-sso-login',
        ver: '0.1.0',
        role: 'BIZ',
        name: 'Bea Business',
        a: { 'SC-3': { o: '0', t: '', n: '', oh: oldHash } }
      }), 'utf8').toString('base64url') + ':CLR';

      let exitCode = 0;
      try {
        execFileSync('node', [path.join(ROOT, 'scripts', 'merge-answers.mjs'), '--json', rebuiltHtml, '--code', staleCode], { encoding: 'utf8', stdio: 'pipe' });
      } catch (err) {
        exitCode = err.status;
        const parsed = JSON.parse(err.stdout);
        assert.equal(parsed.summary.conflicts, 1);
        assert.equal(parsed.summary.resolved, 0);
        assert.ok(parsed.conflicts[0].reason.includes('stale'));
      }
      assert.equal(exitCode, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refuses answer codes from a different spec with non-zero exit', () => {
    const ssoCode = 'CLR1:' + Buffer.from(JSON.stringify({
      v: 1,
      id: 'enterprise-sso-login',
      ver: '0.1.0',
      role: 'BIZ',
      name: 'Bea Business',
      a: { 'SC-3': { o: '0', t: '', n: '' } }
    }), 'utf8').toString('base64url') + ':CLR';

    let exitCode = 0;
    let stderr = '';
    try {
      execFileSync('node', [
        path.join(ROOT, 'scripts', 'merge-answers.mjs'),
        path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
        '--code',
        ssoCode
      ], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      exitCode = err.status;
      stderr = String(err.stderr);
    }
    assert.equal(exitCode, 1);
    assert.ok(stderr.includes('Spec mismatch'));
  });

  it('merges CLR1 paste-back codes from email replies and applies mootWhen when decider votes', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-merge-'));
    try {
      const f1 = path.join(tmpDir, 'arch.html');
      const f2 = path.join(tmpDir, 'biz.html');
      fs.writeFileSync(f1, withSaved(genericHtml, { id: 'a1', specId: 'order-csv-export', S: { role: 'ARCH', name: 'Bob', a: { 'OQ-1': { o: '1', t: '', n: '' }, 'OQ-3': { o: '1', t: '', n: '' } } } }));
      fs.writeFileSync(f2, withSaved(genericHtml, { id: 'b1', specId: 'order-csv-export', S: { role: 'BIZ', name: 'Alice', a: { 'OQ-3': { o: '0', t: '', n: 'GDPR' } } } }));

      const jsonOut = execFileSync('node', [path.join(ROOT, 'scripts', 'merge-answers.mjs'), '--json', f1, f2], { encoding: 'utf8' });
      const res = JSON.parse(jsonOut);
      assert.equal(res.summary.resolved, 2);
      assert.equal(res.summary.moot, 1);
      assert.equal(res.moot[0].id, 'OQ-2');
      assert.equal(res.summary.conflicts, 0);

      const clrPayload = { v: 1, id: 'order-csv-export', ver: '0.1.0', role: 'BIZ', name: 'Alice', a: { 'OQ-4': { o: '0', t: '', n: 'German Excel' } } };
      const clrToken = 'CLR1:' + Buffer.from(JSON.stringify(clrPayload), 'utf8').toString('base64url') + ':CLR';
      const replyTxt = path.join(tmpDir, 'email-reply.txt');
      fs.writeFileSync(replyTxt, `Hi team, here are my answers:\n\n${clrToken}\n\nThanks!`);

      const mergedCode = JSON.parse(execFileSync('node', [
        path.join(ROOT, 'scripts', 'merge-answers.mjs'),
        '--json',
        path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
        replyTxt
      ], { encoding: 'utf8' }));
      assert.equal(mergedCode.summary.resolved, 1);
      assert.equal(mergedCode.resolved[0].id, 'OQ-4');
      assert.equal(mergedCode.resolved[0].note, 'German Excel');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exits with code 2 when non-deciders disagree without decider vote', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-conf-'));
    try {
      const f1 = path.join(tmpDir, 'a.html');
      const f2 = path.join(tmpDir, 'b.html');
      fs.writeFileSync(f1, withSaved(genericHtml, { id: '1', specId: 'order-csv-export', S: { role: 'ARCH', name: 'Bob', a: { 'OQ-4': { o: '0', t: '', n: '' } } } }));
      fs.writeFileSync(f2, withSaved(genericHtml, { id: '2', specId: 'order-csv-export', S: { role: 'PO', name: 'Carol', a: { 'OQ-4': { o: '1', t: '', n: '' } } } }));

      let exitCode = 0;
      try {
        execFileSync('node', [path.join(ROOT, 'scripts', 'merge-answers.mjs'), '--json', f1, f2], { encoding: 'utf8' });
      } catch (err) {
        exitCode = err.status;
        const parsed = JSON.parse(err.stdout);
        assert.equal(parsed.summary.conflicts, 1);
        assert.equal(parsed.conflicts[0].id, 'OQ-4');
      }
      assert.equal(exitCode, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('embeds CLR1 answer code in summaryText and mailto bodies', () => {
    assert.ok(genericHtml.includes('T.codeLabel'));
    assert.ok(genericHtml.includes('answerCode()'));
  });

  it('handles 76-col line-wrapped CLR1 codes and rejects corrupt tokens cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-wrap-'));
    try {
      const clrPayload = { v: 1, id: 'order-csv-export', ver: '0.1.0', role: 'BIZ', name: 'Alice', a: { 'OQ-4': { o: '0', t: '', n: 'Wrapped reply' } } };
      const rawCode = 'CLR1:' + Buffer.from(JSON.stringify(clrPayload), 'utf8').toString('base64url') + ':CLR';
      const wrapped = rawCode.match(/.{1,76}/g).map((line) => `> ${line}`).join('\n');
      const replyPath = path.join(tmpDir, 'wrapped.txt');
      fs.writeFileSync(replyPath, `Forwarded reply:\n\n${wrapped}\n\nBest,\nAlice`);

      const merged = JSON.parse(execFileSync('node', [
        path.join(ROOT, 'scripts', 'merge-answers.mjs'),
        '--json',
        path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
        replyPath
      ], { encoding: 'utf8' }));
      assert.equal(merged.summary.resolved, 1);
      assert.equal(merged.resolved[0].id, 'OQ-4');

      let badExit = 0;
      let badErr = '';
      try {
        execFileSync('node', [
          path.join(ROOT, 'scripts', 'merge-answers.mjs'),
          path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
          '--code',
          'CLR1:!!!not-valid-base64:CLR'
        ], { encoding: 'utf8', stdio: 'pipe' });
      } catch (err) {
        badExit = err.status;
        badErr = String(err.stderr);
      }
      assert.equal(badExit, 1);
      assert.ok(badErr.includes('Invalid or truncated CLR1'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs template JS end-to-end: blocks bulk-accept without role, applies PO proposals + mootWhen, and copies valid CLR1 reply', () => {
    const specData = extractJsonIsland(ssoHtml, 'spec-data');
    const savedData = extractJsonIsland(ssoHtml, 'saved');
    const scripts = [...ssoHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    const appScript = scripts[scripts.length - 1][1];

    const listeners = {};
    const makeEl = (id) => {
      const classes = new Set();
      return {
        id,
        innerHTML: '',
        textContent: id === 'spec-data' ? JSON.stringify(specData) : id === 'saved' ? JSON.stringify(savedData) : '',
        value: '',
        classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) },
        addEventListener: (ev, fn) => { (listeners[`${id}:${ev}`] ||= []).push(fn); },
        querySelector: () => null,
        querySelectorAll: () => []
      };
    };
    const els = { logo: makeEl('logo'), brandName: makeEl('brandName'), brandSub: makeEl('brandSub'), roleLabel: makeEl('roleLabel'), nameLabel: makeEl('nameLabel'), sideName: makeEl('sideName'), btnSave: makeEl('btnSave'), btnCopyReply: makeEl('btnCopyReply'), btnReset: makeEl('btnReset'), btnModeToggle: makeEl('btnModeToggle'), saveState: makeEl('saveState'), role: makeEl('role'), nav: makeEl('nav'), main: makeEl('main'), 'spec-data': makeEl('spec-data'), saved: makeEl('saved') };

    const alerts = [];
    let copied = '';
    const storage = new Map();
    const docListeners = {};
    const context = {
      JSON, String, Number, Boolean, Array, Object, Math, Date, RegExp, Error,
      encodeURIComponent, decodeURIComponent, escape,
      btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
      setTimeout, clearTimeout,
      alert: (m) => alerts.push(m),
      confirm: () => true,
      location: { hash: '#fragen', search: '?solo=1' },
      localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
      navigator: { clipboard: { writeText: (s) => { copied = s; return Promise.resolve(); } } },
      window: null,
      document: {
        getElementById: (id) => els[id] || makeEl(id),
        addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); },
        createElement: () => ({ style: {}, select: () => {}, remove: () => {}, setAttribute: () => {} }),
        body: { appendChild: () => {} },
        documentElement: { cloneNode: () => ({ querySelector: () => ({ innerHTML: '', textContent: '' }), querySelectorAll: () => [], outerHTML: '' }) }
      }
    };
    context.window = { scrollY: 0, scrollTo: () => {}, addEventListener: () => {} };

    vm.runInNewContext(appScript, context);
    assert.ok(els.main.innerHTML.includes('Open questions'));

    // 1. Clicking Accept Proposals in "All roles" view alerts and sets 0 answers
    const makeBtn = (attr, val = '') => ({ closest: (sel) => (sel === 'button' ? makeBtn(attr, val) : null), hasAttribute: (a) => a === attr, getAttribute: (a) => (a === attr ? val : null) });
    listeners['main:click'].forEach((fn) => fn({ target: makeBtn('data-recs') }));
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0].includes('select your role'));

    // 2. Select PO role, click Accept Proposals -> only PO's SC-1 is answered, and copied reply contains CLR1:...:CLR
    els.role.value = 'PO';
    listeners['role:change'].forEach((fn) => fn({ target: els.role }));
    listeners['main:click'].forEach((fn) => fn({ target: makeBtn('data-recs') }));
    listeners['btnCopyReply:click'].forEach((fn) => fn.call(els.btnCopyReply, {}));

    // Switching back to All roles confirms SC-2 renders dimmed as moot
    els.role.value = '';
    listeners['role:change'].forEach((fn) => fn({ target: els.role }));
    assert.ok(els.main.innerHTML.includes('class="q moot" data-q="SC-2"'));

    // 3. Copied reply embeds CLR1:...:CLR and resolves SC-1 + mutes SC-2 in merge-answers.mjs
    const codeMatch = copied.match(/CLR1:[A-Za-z0-9_-]+:CLR/);
    assert.ok(codeMatch, 'expected CLR1:...:CLR token in copied reply');

    const merged = JSON.parse(execFileSync('node', [
      path.join(ROOT, 'scripts', 'merge-answers.mjs'),
      '--json',
      path.join(ROOT, 'examples', 'speckit-sso', 'open-points.html'),
      '--code',
      codeMatch[0]
    ], { encoding: 'utf8' }));
    assert.equal(merged.summary.resolved, 1);
    assert.equal(merged.resolved[0].id, 'SC-1');
    assert.equal(merged.summary.moot, 1);
    assert.equal(merged.moot[0].id, 'SC-2');
  });

  it('renders principles, defaultRule, and escaped consultWhen on #raci without altering question cards', () => {
    const html = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
    const specData = structuredClone(extractJsonIsland(html, 'spec-data'));
    specData.context.principles = ['<script>alert(1)</script> Legal first', 'Data platform second'];
    const savedData = extractJsonIsland(html, 'saved');
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    const appScript = scripts[scripts.length - 1][1];

    const makeEl = (id) => ({
      id,
      innerHTML: '',
      textContent: id === 'spec-data' ? JSON.stringify(specData) : id === 'saved' ? JSON.stringify(savedData) : '',
      value: '',
      classList: { toggle: () => {}, contains: () => false },
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => []
    });
    const els = { logo: makeEl('logo'), brandName: makeEl('brandName'), brandSub: makeEl('brandSub'), roleLabel: makeEl('roleLabel'), nameLabel: makeEl('nameLabel'), sideName: makeEl('sideName'), btnSave: makeEl('btnSave'), btnCopyReply: makeEl('btnCopyReply'), btnReset: makeEl('btnReset'), btnModeToggle: makeEl('btnModeToggle'), saveState: makeEl('saveState'), role: makeEl('role'), nav: makeEl('nav'), main: makeEl('main'), 'spec-data': makeEl('spec-data'), saved: makeEl('saved') };
    const context = {
      JSON, String, Number, Boolean, Array, Object, Math, Date, RegExp, Error,
      encodeURIComponent, decodeURIComponent, escape,
      btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
      setTimeout, clearTimeout,
      alert: () => {},
      confirm: () => true,
      location: { hash: '#raci', search: '' },
      history: { pushState: () => {} },
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: { clipboard: { writeText: () => Promise.resolve() } },
      window: { scrollY: 0, scrollTo: () => {}, addEventListener: () => {} },
      document: {
        getElementById: (id) => els[id] || makeEl(id),
        addEventListener: () => {},
        createElement: () => ({ style: {}, select: () => {}, remove: () => {}, setAttribute: () => {} }),
        body: { appendChild: () => {} },
        documentElement: { cloneNode: () => ({ querySelector: () => ({ innerHTML: '', textContent: '' }), querySelectorAll: () => [], outerHTML: '' }) }
      }
    };

    vm.runInNewContext(appScript, context);
    assert.ok(els.main.innerHTML.includes('Decision principles'));
    assert.ok(els.main.innerHTML.includes('Default / burden-of-proof rule'));
    assert.ok(els.main.innerHTML.includes('Consult when:'));
    assert.ok(els.main.innerHTML.includes('&lt;script&gt;alert(1)&lt;/script&gt; Legal first'));
    assert.ok(!els.main.innerHTML.includes('<script>alert(1)</script>'));
  });

  it('extracts sub-headings under ## Open Questions and ignores ## Decisions in init-case', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-init-nested-'));
    try {
      const planPath = path.join(tmpDir, 'plan.md');
      const outDir = path.join(tmpDir, 'out');
      fs.writeFileSync(planPath, [
        '# Service Plan',
        '',
        '## Decisions',
        '- We use PostgreSQL (decided 2026-11-20)',
        '- Region is eu-central-1 (locked)',
        '',
        '## Open Questions',
        '### Security',
        '- Require MFA for admins?',
        '- Session timeout duration?',
        '',
        '## Implementation Notes',
        '- Refactor worker queue'
      ].join('\n'));
      execFileSync('node', [path.join(ROOT, 'scripts', 'init-case.mjs'), planPath, '--out-dir', outDir], { encoding: 'utf8' });
      const spec = JSON.parse(fs.readFileSync(path.join(outDir, 'spec.json'), 'utf8'));
      const titles = spec.questions.map((q) => q.question);
      assert.equal(spec.questions.length, 2);
      assert.deepEqual(titles, ['Require MFA for admins?', 'Session timeout duration?']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects unschema\'d properties via Draft 2020-12 JSON Schema checks in validatePayload', () => {
    const html = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
    const bad = structuredClone(extractJsonIsland(html, 'spec-data'));
    bad.context.unexpectedCtxField = 'nope';
    bad.spec.questions[0].unexpectedQField = 123;
    const { errs } = validatePayload(bad, 'schema-test');
    assert.ok(errs.some((e) => e.includes('unexpected additional property "unexpectedCtxField"')));
    assert.ok(errs.some((e) => e.includes('unexpected additional property "unexpectedQField"')));
  });

  it('resolves latest reply from the same decider via timestamp while flagging distinct decider conflicts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-latest-'));
    try {
      const encode = (obj) => 'CLR1:' + Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url') + ':CLR';
      const first = encode({ v: 1, id: 'order-csv-export', ver: '0.1.0', role: 'BIZ', name: 'Alice', at: '2026-11-26T10:00:00.000Z', a: { 'OQ-4': { o: '0', t: '', n: 'Initial choice' } } });
      const second = encode({ v: 1, id: 'order-csv-export', ver: '0.1.0', role: 'BIZ', name: 'Alice', at: '2026-11-26T11:00:00.000Z', a: { 'OQ-4': { o: '1', t: '', n: 'Corrected choice' } } });

      const merged = JSON.parse(execFileSync('node', [
        path.join(ROOT, 'scripts', 'merge-answers.mjs'),
        '--json',
        path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
        '--code', first,
        '--code', second
      ], { encoding: 'utf8' }));
      assert.equal(merged.summary.resolved, 1);
      assert.equal(merged.summary.conflicts, 0);
      assert.ok(merged.resolved[0].answer.startsWith('B:'));
      assert.ok(merged.warnings.some((w) => w.includes('superseded') && w.includes('Alice')));

      const rival = encode({ v: 1, id: 'order-csv-export', ver: '0.1.0', role: 'BIZ', name: 'Bob', at: '2026-11-26T12:00:00.000Z', a: { 'OQ-4': { o: '2', t: '', n: 'Different decider' } } });
      let conflictExit = 0;
      let conflictJson = null;
      try {
        execFileSync('node', [
          path.join(ROOT, 'scripts', 'merge-answers.mjs'),
          '--json',
          path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
          '--code', second,
          '--code', rival
        ], { encoding: 'utf8', stdio: 'pipe' });
      } catch (err) {
        conflictExit = err.status;
        conflictJson = JSON.parse(String(err.stdout));
      }
      assert.equal(conflictExit, 2);
      assert.equal(conflictJson.summary.conflicts, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates optional links[] on spec, groups, and questions and rejects unsafe protocols', () => {
    const html = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
    const good = structuredClone(extractJsonIsland(html, 'spec-data'));
    good.spec.links = [{ label: 'Figma Spec', url: 'https://www.figma.com/design/abc' }];
    good.spec.groups[0].links = [{ label: 'Jira Epic', url: 'https://jira.internal.corp/browse/PAY-1', kind: 'jira' }];
    good.spec.questions[0].links = [{ label: 'ADO Repo', url: 'https://dev.azure.com/org/proj/_git/repo' }];
    assert.deepEqual(validatePayload(good, 'links-ok').errs, []);

    const bad = structuredClone(good);
    bad.spec.links = [{ label: 'XSS', url: 'javascript:alert(1)' }];
    bad.spec.questions[0].links = [{ label: '', url: 'https://github.com/org/repo', kind: 'unknown' }];
    const { errs } = validatePayload(bad, 'links-bad');
    assert.ok(errs.some((e) => e.includes('protocol') || e.includes('pattern')));
    assert.ok(errs.some((e) => e.includes('must be one of') || e.includes('minLength')));
  });

  it('renders auto-badged clickable pills for Figma, Jira, Confluence, GitHub, GitLab, and ADO on overview, question footers, and #quellen', () => {
    const html = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
    const specData = structuredClone(extractJsonIsland(html, 'spec-data'));
    specData.spec.links = [
      { label: 'Flow <Wireframe>', url: 'https://www.figma.com/design/xyz' },
      { label: 'PAY-12', url: 'https://acme.atlassian.net/browse/PAY-12' },
      { label: 'Architecture Decision', url: 'https://acme.atlassian.net/wiki/spaces/ENG/pages/99' },
      { label: 'Self-hosted Jira', url: 'https://tracker.internal.example/browse/OPS-3', kind: 'jira' }
    ];
    specData.spec.questions[0].links = [
      { label: 'PR #42', url: 'https://github.com/acme/app/pull/42' },
      { label: 'MR !9', url: 'https://gitlab.com/acme/app/-/merge_requests/9' },
      { label: 'WI #77', url: 'https://dev.azure.com/acme/proj/_workitems/edit/77' },
      { label: 'Blocked', url: 'javascript:alert(1)' }
    ];
    const savedData = extractJsonIsland(html, 'saved');
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    const appScript = scripts[scripts.length - 1][1];

    const makeEl = (id) => ({
      id,
      innerHTML: '',
      textContent: id === 'spec-data' ? JSON.stringify(specData) : id === 'saved' ? JSON.stringify(savedData) : '',
      value: '',
      classList: { toggle: () => {}, contains: () => false },
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => []
    });
    const els = { logo: makeEl('logo'), brandName: makeEl('brandName'), brandSub: makeEl('brandSub'), roleLabel: makeEl('roleLabel'), nameLabel: makeEl('nameLabel'), sideName: makeEl('sideName'), btnSave: makeEl('btnSave'), btnCopyReply: makeEl('btnCopyReply'), btnReset: makeEl('btnReset'), btnFacToggle: makeEl('btnFacToggle'), saveState: makeEl('saveState'), role: makeEl('role'), nav: makeEl('nav'), main: makeEl('main'), 'spec-data': makeEl('spec-data'), saved: makeEl('saved') };
    const context = {
      JSON, String, Number, Boolean, Array, Object, Math, Date, RegExp, Error,
      encodeURIComponent, decodeURIComponent, escape,
      btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
      setTimeout, clearTimeout,
      alert: () => {},
      confirm: () => true,
      location: { hash: '#ueberblick', search: '' },
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: { clipboard: { writeText: () => Promise.resolve() } },
      window: { scrollY: 0, scrollTo: () => {}, addEventListener: () => {} },
      document: {
        getElementById: (id) => els[id] || makeEl(id),
        addEventListener: () => {},
        createElement: () => ({ style: {}, select: () => {}, remove: () => {}, setAttribute: () => {} }),
        body: { appendChild: () => {} },
        documentElement: { cloneNode: () => ({ querySelector: () => ({ innerHTML: '', textContent: '' }), querySelectorAll: () => [], outerHTML: '' }) }
      }
    };

    vm.runInNewContext(appScript, context);
    assert.ok(els.main.innerHTML.includes('>Figma<') && els.main.innerHTML.includes('Flow &lt;Wireframe&gt;'));
    assert.ok(els.main.innerHTML.includes('>Jira<') && els.main.innerHTML.includes('PAY-12'));
    assert.ok(els.main.innerHTML.includes('>Confluence<') && els.main.innerHTML.includes('Self-hosted Jira'));
    assert.ok(els.main.innerHTML.includes('target="_blank" rel="noopener noreferrer"'));

    // Check question footer on #fragen and Linked Resources on #quellen
    const hashSpy = { hash: '#fragen', search: '' };
    context.location = hashSpy;
    vm.runInNewContext(appScript, context);
    assert.ok(els.main.innerHTML.includes('>GitHub<') && els.main.innerHTML.includes('PR #42'));
    assert.ok(els.main.innerHTML.includes('>GitLab<') && els.main.innerHTML.includes('MR !9'));
    assert.ok(els.main.innerHTML.includes('>Azure DevOps<') && els.main.innerHTML.includes('WI #77'));
    assert.ok(!els.main.innerHTML.includes('javascript:alert(1)'));

    context.location = { hash: '#quellen', search: '' };
    vm.runInNewContext(appScript, context);
    assert.ok(els.main.innerHTML.includes('Linked resources'));
    assert.ok(els.main.innerHTML.includes('PR #42') && els.main.innerHTML.includes('Architecture Decision'));
  });

  it('extracts Markdown links cleanly in init-case for questions and top-level references', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-init-links-'));
    try {
      const planPath = path.join(tmpDir, 'plan.md');
      const outDir = path.join(tmpDir, 'out');
      fs.writeFileSync(planPath, [
        '# Checkout Flow',
        '',
        '## References',
        '- [Figma Mockup](https://www.figma.com/design/checkout)',
        '- Jira: [PAY-42](https://acme.atlassian.net/browse/PAY-42)',
        '',
        '## Open Questions',
        '- Should we keep guest checkout per [Design Spec](https://acme.atlassian.net/wiki/spaces/ENG/pages/10)?'
      ].join('\n'));
      execFileSync('node', [path.join(ROOT, 'scripts', 'init-case.mjs'), planPath, '--out-dir', outDir], { encoding: 'utf8' });
      const spec = JSON.parse(fs.readFileSync(path.join(outDir, 'spec.json'), 'utf8'));
      assert.equal(spec.links.length, 2);
      assert.equal(spec.links[0].url, 'https://www.figma.com/design/checkout');
      assert.equal(spec.links[1].url, 'https://acme.atlassian.net/browse/PAY-42');
      assert.equal(spec.questions[0].question, 'Should we keep guest checkout per Design Spec?');
      assert.deepEqual(spec.questions[0].links, [{ label: 'Design Spec', url: 'https://acme.atlassian.net/wiki/spaces/ENG/pages/10' }]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('clears stale localStorage draft answers on changed options even when spec.version is unchanged', () => {
    const html = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
    const specData = structuredClone(extractJsonIsland(html, 'spec-data'));
    const savedData = extractJsonIsland(html, 'saved');
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    const appScript = scripts[scripts.length - 1][1];

    const fnv1a = (str) => {
      let h = 0x811c9dc5;
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
      }
      return h.toString(16).padStart(8, '0');
    };
    const key = `clarifier:${specData.spec.id}:${specData.spec.spec.version}:draft`;
    const storage = new Map();
    const oq1Hash = fnv1a(JSON.stringify(specData.spec.questions[0].options));
    storage.set(key, JSON.stringify({
      role: 'PO',
      name: 'Alice',
      specHash: 'oldhash00',
      a: {
        'OQ-1': { o: '0', t: '', n: 'still valid', oh: oq1Hash },
        'OQ-2': { o: '1', t: '', n: 'stale option', oh: 'deadbeef' }
      }
    }));

    const makeEl = (id) => ({
      id,
      innerHTML: '',
      textContent: id === 'spec-data' ? JSON.stringify(specData) : id === 'saved' ? JSON.stringify(savedData) : '',
      value: '',
      classList: { toggle: () => {}, contains: () => false },
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => []
    });
    const els = { logo: makeEl('logo'), brandName: makeEl('brandName'), brandSub: makeEl('brandSub'), roleLabel: makeEl('roleLabel'), nameLabel: makeEl('nameLabel'), sideName: makeEl('sideName'), btnSave: makeEl('btnSave'), btnCopyReply: makeEl('btnCopyReply'), btnReset: makeEl('btnReset'), btnFacToggle: makeEl('btnFacToggle'), saveState: makeEl('saveState'), role: makeEl('role'), nav: makeEl('nav'), main: makeEl('main'), 'spec-data': makeEl('spec-data'), saved: makeEl('saved') };
    const listeners = {};
    els.btnCopyReply.addEventListener = (ev, fn) => { (listeners[`btnCopyReply:${ev}`] ||= []).push(fn); };
    let copied = '';
    const context = {
      JSON, String, Number, Boolean, Array, Object, Math, Date, RegExp, Error,
      encodeURIComponent, decodeURIComponent, escape,
      btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
      setTimeout, clearTimeout,
      alert: () => {},
      confirm: () => true,
      location: { hash: '#ueberblick', search: '' },
      localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
      navigator: { clipboard: { writeText: (s) => { copied = s; return Promise.resolve(); } } },
      window: { scrollY: 0, scrollTo: () => {}, addEventListener: () => {} },
      document: {
        getElementById: (id) => els[id] || makeEl(id),
        addEventListener: () => {},
        createElement: () => ({ style: {}, select: () => {}, remove: () => {}, setAttribute: () => {} }),
        body: { appendChild: () => {} },
        documentElement: { cloneNode: () => ({ querySelector: () => ({ innerHTML: '', textContent: '' }), querySelectorAll: () => [], outerHTML: '' }) }
      }
    };

    vm.runInNewContext(appScript, context);
    assert.ok(els.main.innerHTML.includes('1 draft answer(s) were cleared'));
    listeners['btnCopyReply:click'].forEach((fn) => fn.call(els.btnCopyReply, {}));
    const token = copied.match(/CLR1:([A-Za-z0-9_-]+):CLR/);
    assert.ok(token);
    const decoded = JSON.parse(Buffer.from(token[1], 'base64url').toString('utf8'));
    assert.ok(decoded.a['OQ-1'], 'valid hashed answer survives');
    assert.equal(decoded.a['OQ-2'], undefined, 'stale option answer is discarded');

    // Legacy draft with no per-answer hashes & missing specHash is also cleared on option edit
    storage.set(key, JSON.stringify({ role: 'PO', name: 'Bob', a: { 'OQ-1': { o: '0', t: '', n: 'legacy' } } }));
    els.main.innerHTML = '';
    vm.runInNewContext(appScript, context);
    assert.ok(els.main.innerHTML.includes('1 draft answer(s) were cleared'));
  });

  it('fails loudly in init-case when non-standard prose matches none of the 3 standard conventions', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-init-strict-'));
    try {
      const planPath = path.join(tmpDir, 'bespoke.md');
      const outDir = path.join(tmpDir, 'out');
      fs.writeFileSync(planPath, [
        '# Feature-Set Steuerbox',
        '',
        '> Version: 0.2.0',
        '',
        '## Offene Stellen',
        '- TODO(new-1): Soll ein Entwurf automatisch verfallen?',
        '**Nicht nachweisbar:** Die bestehende Schnittstelle liefert immer UTF-8.'
      ].join('\n'));
      let exitCode = 0;
      let errMsg = '';
      try {
        execFileSync('node', [path.join(ROOT, 'scripts', 'init-case.mjs'), planPath, '--out-dir', outDir], { encoding: 'utf8', stdio: 'pipe' });
      } catch (err) {
        exitCode = err.status;
        errMsg = String(err.stderr);
      }
      assert.equal(exitCode, 1);
      assert.ok(errMsg.includes('No open points found'));
      assert.ok(errMsg.includes('[NEEDS CLARIFICATION: ...]'));
      assert.ok(errMsg.includes('## Open Questions'));
      assert.ok(!fs.existsSync(path.join(outDir, 'spec.json')), 'must not emit fake placeholder spec.json on 0 matches');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('inlines local comparison card images at build time, validates contact/links/bullets, and renders cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-comp-opt-a-'));
    try {
      const ctx = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'context.json'), 'utf8'));
      ctx.parties[0].contact = 'Clara Compliance <clara@example.com>';
      const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'spec.json'), 'utf8'));
      const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      fs.writeFileSync(path.join(tmpDir, 'mockup.png'), pngBytes);
      spec.comparison = {
        heading: 'Design Options',
        caption: 'Side-by-side summary before sign-off',
        cards: [{
          title: 'Option A · Inline Export',
          summary: 'Direct CSV download with hard row cap.',
          bullets: ['Zero queue infrastructure', 'Sub-500 ms for < 5,000 rows'],
          image: { src: './mockup.png', alt: 'Mockup A', caption: 'Inlined PNG preview' },
          links: [{ label: 'Figma Mockup', url: 'https://www.figma.com/design/abc' }]
        }]
      };
      const ctxPath = path.join(tmpDir, 'context.json');
      const specPath = path.join(tmpDir, 'spec.json');
      const outHtmlPath = path.join(tmpDir, 'out.html');
      fs.writeFileSync(ctxPath, JSON.stringify(ctx, null, 2));
      fs.writeFileSync(specPath, JSON.stringify(spec, null, 2));

      // Reject remote URL and missing local file
      const badRemote = structuredClone({ context: ctx, spec });
      badRemote.spec.comparison.cards[0].image.src = 'https://evil.example/track.png';
      assert.ok(validatePayload(badRemote, 'remote-img').errs.some((e) => e.includes('data:image/')));

      // Build inlines ./mockup.png into out.html without modifying spec.json on disk
      execFileSync('node', [path.join(ROOT, 'scripts', 'build.mjs'), ctxPath, specPath, '-o', outHtmlPath], { encoding: 'utf8' });
      const specOnDisk = JSON.parse(fs.readFileSync(specPath, 'utf8'));
      assert.equal(specOnDisk.comparison.cards[0].image.src, './mockup.png');

      // Validate built HTML standalone
      execFileSync('node', [path.join(ROOT, 'scripts', 'validate.mjs'), outHtmlPath], { encoding: 'utf8' });

      // Reject missing local image cleanly
      const missingSpecPath = path.join(tmpDir, 'missing-spec.json');
      const missingSpec = structuredClone(spec);
      missingSpec.comparison.cards[0].image.src = './does-not-exist.png';
      fs.writeFileSync(missingSpecPath, JSON.stringify(missingSpec, null, 2));
      let missingExit = 0;
      try {
        execFileSync('node', [path.join(ROOT, 'scripts', 'build.mjs'), ctxPath, missingSpecPath, '-o', path.join(tmpDir, 'fail.html')], { stdio: 'pipe' });
      } catch (err) {
        missingExit = err.status;
      }
      assert.equal(missingExit, 1);

      // Render built HTML in node:vm and confirm comparison card + #quellen + #raci contact render
      const builtHtml = fs.readFileSync(outHtmlPath, 'utf8');
      const payload = extractJsonIsland(builtHtml, 'spec-data');
      const savedData = extractJsonIsland(builtHtml, 'saved');
      const scripts = [...builtHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
      const appScript = scripts[scripts.length - 1][1];
      const makeEl = (id) => ({
        id,
        innerHTML: '',
        textContent: id === 'spec-data' ? JSON.stringify(payload) : id === 'saved' ? JSON.stringify(savedData) : '',
        value: '',
        classList: { toggle: () => {}, contains: () => false },
        addEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => []
      });
      const els = { logo: makeEl('logo'), brandName: makeEl('brandName'), brandSub: makeEl('brandSub'), roleLabel: makeEl('roleLabel'), btnSave: makeEl('btnSave'), btnCopyCode: makeEl('btnCopyCode'), saveState: makeEl('saveState'), role: makeEl('role'), nav: makeEl('nav'), main: makeEl('main'), 'spec-data': makeEl('spec-data'), saved: makeEl('saved') };
      const vmCtx = {
        JSON, String, Number, Boolean, Array, Object, Math, Date, RegExp, Error,
        encodeURIComponent, decodeURIComponent, unescape, escape,
        btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
        setTimeout, clearTimeout,
        alert: () => {},
        confirm: () => true,
        location: { hash: '#ueberblick' },
        history: { pushState: () => {} },
        localStorage: { getItem: () => null, setItem: () => {} },
        navigator: { clipboard: { writeText: () => Promise.resolve() } },
        window: { scrollY: 0, scrollTo: () => {}, addEventListener: () => {} },
        document: {
          getElementById: (id) => els[id] || makeEl(id),
          addEventListener: () => {},
          createElement: () => ({ style: {}, select: () => {}, remove: () => {}, setAttribute: () => {} }),
          body: { appendChild: () => {} },
          documentElement: { cloneNode: () => ({ querySelector: () => ({ innerHTML: '', textContent: '' }), querySelectorAll: () => [], outerHTML: '' }) }
        }
      };
      vm.runInNewContext(appScript, vmCtx);
      assert.ok(els.main.innerHTML.includes('Direct CSV download with hard row cap.'));
      assert.ok(els.main.innerHTML.includes('Zero queue infrastructure'));
      assert.ok(els.main.innerHTML.includes('<figure class="wfimg"><img src="data:image/png;base64,'));
      assert.ok(els.main.innerHTML.includes('Inlined PNG preview</figcaption>'));
      assert.ok(els.main.innerHTML.includes('>Figma<') && els.main.innerHTML.includes('Figma Mockup'));

      vmCtx.location = { hash: '#raci' };
      vm.runInNewContext(appScript, vmCtx);
      assert.ok(els.main.innerHTML.includes('Clara Compliance &lt;clara@example.com&gt;'));

      vmCtx.location = { hash: '#quellen' };
      vm.runInNewContext(appScript, vmCtx);
      assert.ok(els.main.innerHTML.includes('Figma Mockup'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('records "Not my decision -> suggest role" in template, excludes it from bulk accept, and keeps it open with warnings in merge-answers', () => {
    const html = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
    const specData = structuredClone(extractJsonIsland(html, 'spec-data'));
    const savedData = extractJsonIsland(html, 'saved');
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    const appScript = scripts[scripts.length - 1][1];

    const listeners = {};
    const makeEl = (id) => ({
      id,
      innerHTML: '',
      textContent: id === 'spec-data' ? JSON.stringify(specData) : id === 'saved' ? JSON.stringify(savedData) : '',
      value: '',
      classList: { toggle: () => {}, contains: () => false },
      addEventListener: (ev, fn) => { (listeners[`${id}:${ev}`] ||= []).push(fn); },
      querySelector: () => null,
      querySelectorAll: () => []
    });
    const els = { logo: makeEl('logo'), brandName: makeEl('brandName'), brandSub: makeEl('brandSub'), roleLabel: makeEl('roleLabel'), nameLabel: makeEl('nameLabel'), sideName: makeEl('sideName'), btnSave: makeEl('btnSave'), btnCopyReply: makeEl('btnCopyReply'), btnReset: makeEl('btnReset'), btnModeToggle: makeEl('btnModeToggle'), saveState: makeEl('saveState'), role: makeEl('role'), nav: makeEl('nav'), main: makeEl('main'), 'spec-data': makeEl('spec-data'), saved: makeEl('saved') };
    let copied = '';
    const storage = new Map();
    const vmCtx = {
      JSON, String, Number, Boolean, Array, Object, Math, Date, RegExp, Error,
      encodeURIComponent, decodeURIComponent, escape,
      btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
      setTimeout, clearTimeout,
      alert: () => {},
      confirm: () => true,
      location: { hash: '#fragen', search: '?solo=1' },
      localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
      navigator: { clipboard: { writeText: (s) => { copied = s; return Promise.resolve(); } } },
      window: { scrollY: 0, scrollTo: () => {}, addEventListener: () => {} },
      document: {
        getElementById: (id) => els[id] || makeEl(id),
        addEventListener: () => {},
        createElement: () => ({ style: {}, select: () => {}, remove: () => {}, setAttribute: () => {} }),
        body: { appendChild: () => {} },
        documentElement: { cloneNode: () => ({ querySelector: () => ({ innerHTML: '', textContent: '' }), querySelectorAll: () => [], outerHTML: '' }) }
      }
    };

    vm.runInNewContext(appScript, vmCtx);
    assert.ok(els.main.innerHTML.includes('data-act="r">Forward</button>'), 'question cards render compact Forward trigger');
    assert.ok(!els.main.innerHTML.match(/<select data-f="ra">[\s\S]*?<option value="PLAT">/), 'platform team must not be selectable as target A');

    // Select PO role and flag OQ-2 (Forward -> suggest ARCH via select[data-f="ra"])
    els.role.value = 'PO';
    listeners['role:change'].forEach((fn) => fn({ target: els.role }));
    const cardStub = {
      getAttribute: (a) => (a === 'data-q' ? 'OQ-2' : null),
      querySelector: (sel) => (sel === '[data-st]' ? { outerHTML: '' } : null),
      querySelectorAll: () => [],
      closest: () => null,
      classList: { toggle: () => {} }
    };
    const selectStub = {
      tagName: 'SELECT',
      type: 'select-one',
      value: 'ARCH',
      closest: (sel) => (sel === '.q' ? cardStub : null),
      getAttribute: (a) => (a === 'data-f' ? 'ra' : null)
    };
    listeners['main:change'].forEach((fn) => fn({ target: selectStub }));

    // Bulk accept proposals for PO: OQ-2 must remain flagged 'r', not overwritten with proposal
    const recBtn = { closest: (sel) => (sel === 'button' ? recBtn : null), hasAttribute: (a) => a === 'data-recs', getAttribute: () => null };
    listeners['main:click'].forEach((fn) => fn({ target: recBtn }));

    listeners['btnCopyReply:click'].forEach((fn) => fn.call(els.btnCopyReply, {}));
    const token = copied.match(/CLR1:([A-Za-z0-9_-]+):CLR/);
    assert.ok(token);
    const decoded = JSON.parse(Buffer.from(token[1], 'base64url').toString('utf8'));
    assert.deepEqual(decoded.a['OQ-2'], { o: 'r', ra: 'ARCH', rk: 'A', n: '', oh: decoded.a['OQ-2'].oh });

    // Reassignment requests stay open in merge-answers.mjs (never resolve or mute) + emit warnings
    const encode = (obj) => 'CLR1:' + Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url') + ':CLR';
    const ksReassign = encode({
      v: 1, id: 'order-csv-export', ver: '0.1.0', role: 'ARCH', name: 'Eva Architect',
      at: '2026-11-26T10:00:00.000Z',
      a: { 'OQ-1': { o: 'r', ra: 'PO', n: 'Product owns sync vs async UX here' } }
    });
    const mergedReassign = JSON.parse(execFileSync('node', [
      path.join(ROOT, 'scripts', 'merge-answers.mjs'),
      '--json',
      path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
      '--code', ksReassign
    ], { encoding: 'utf8' }));
    assert.equal(mergedReassign.summary.resolved, 0);
    assert.equal(mergedReassign.summary.moot, 0, 'keystone reassignment must not trigger mootWhen');
    assert.equal(mergedReassign.summary.open, 4);
    assert.equal(mergedReassign.summary.reassignments, 1);
    assert.equal(mergedReassign.reassignments[0].requests[0].suggestedRole, 'PO');
    assert.ok(mergedReassign.warnings.some((w) => w.includes('Reassignment requested for OQ-1') && w.includes('Product Owner')));

    // Latest-wins: earlier decider vote is superseded by a newer reassignment request from the same decider
    const earlyVote = encode({
      v: 1, id: 'order-csv-export', ver: '0.1.0', role: 'ARCH', name: 'Eva Architect',
      at: '2026-11-26T09:00:00.000Z',
      a: { 'OQ-1': { o: '1', t: '', n: 'Earlier async vote' } }
    });
    const mergedLatest = JSON.parse(execFileSync('node', [
      path.join(ROOT, 'scripts', 'merge-answers.mjs'),
      '--json',
      path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
      '--code', earlyVote,
      '--code', ksReassign
    ], { encoding: 'utf8' }));
    assert.equal(mergedLatest.summary.resolved, 0);
    assert.equal(mergedLatest.summary.moot, 0);
    assert.equal(mergedLatest.summary.reassignments, 1);
    assert.ok(mergedLatest.warnings.some((w) => w.includes('superseded')));
  });

  it('supports single-name Facilitator mode (+ Consulted C, pure filter, cross-role resolution, no anonymous bypass, conflict protection)', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
    const specData = structuredClone(extractJsonIsland(html, 'spec-data'));
    const savedData = extractJsonIsland(html, 'saved');
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    const appScript = scripts[scripts.length - 1][1];

    const listeners = {};
    const makeEl = (id) => ({
      id,
      innerHTML: '',
      textContent: id === 'spec-data' ? JSON.stringify(specData) : id === 'saved' ? JSON.stringify(savedData) : '',
      value: '',
      checked: false,
      hidden: false,
      placeholder: '',
      classList: { toggle: () => {}, contains: () => false },
      addEventListener: (ev, fn) => { (listeners[`${id}:${ev}`] ||= []).push(fn); },
      querySelector: () => null,
      querySelectorAll: () => []
    });
    const els = {
      logo: makeEl('logo'), brandName: makeEl('brandName'), brandSub: makeEl('brandSub'), roleLabel: makeEl('roleLabel'),
      nameLabel: makeEl('nameLabel'), sideName: makeEl('sideName'),
      btnSave: makeEl('btnSave'), btnCopyReply: makeEl('btnCopyReply'), btnReset: makeEl('btnReset'), btnModeToggle: makeEl('btnModeToggle'),
      saveState: makeEl('saveState'), role: makeEl('role'),
      nav: makeEl('nav'), main: makeEl('main'), 'spec-data': makeEl('spec-data'), saved: makeEl('saved')
    };
    let copied = '';
    const storage = new Map();
    const vmCtx = {
      JSON, String, Number, Boolean, Array, Object, Math, Date, RegExp, Error,
      encodeURIComponent, decodeURIComponent, escape,
      btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
      setTimeout, clearTimeout,
      alert: () => {},
      confirm: () => true,
      location: { hash: '#fragen', search: '' },
      localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
      navigator: { clipboard: { writeText: (s) => { copied = s; return Promise.resolve(); } } },
      window: { scrollY: 0, scrollTo: () => {}, addEventListener: () => {} },
      document: {
        getElementById: (id) => els[id] || makeEl(id),
        addEventListener: () => {},
        createElement: () => ({ style: {}, select: () => {}, remove: () => {}, setAttribute: () => {} }),
        body: { appendChild: () => {} },
        documentElement: { cloneNode: () => ({ querySelector: () => ({ innerHTML: '', textContent: '' }), querySelectorAll: () => [], outerHTML: '' }) }
      }
    };

    vm.runInNewContext(appScript, vmCtx);
    assert.ok(!html.includes('id="interviewerName"'), 'single unified sidebar name input only');

    const makeCard = (qid) => ({
      getAttribute: (a) => (a === 'data-q' ? qid : null),
      querySelector: () => ({ checked: false, value: '', getAttribute: () => '' }),
      querySelectorAll: () => [],
      classList: { toggle: () => {} },
      closest: () => null
    });

    // Workshop mode is active by default without Consulted (C) toggle noise
    assert.equal(els.nameLabel.textContent, 'Facilitator');
    assert.ok(!els.main.innerHTML.includes('+ Consulted (C)'));
    assert.ok(els.main.innerHTML.includes('Enter your facilitator name on the left'));

    // Anonymous workshop answer (empty name) even while filtered to ARCH does NOT grant facilitator authority and emits 1 file-level warning
    els.role.value = 'ARCH';
    listeners['role:change'].forEach((fn) => fn({ target: els.role }));
    listeners['main:change'].forEach((fn) => fn({ target: { type: 'radio', value: '0', closest: (s) => (s === '.q' ? makeCard('OQ-1') : null) } }));
    listeners['btnCopyReply:click'].forEach((fn) => fn.call(els.btnCopyReply, {}));
    const anonToken = copied.match(/CLR1:[A-Za-z0-9_-]+:CLR/)[0];
    const anonMerged = JSON.parse(execFileSync('node', [
      path.join(ROOT, 'scripts', 'merge-answers.mjs'),
      '--json',
      path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
      '--code',
      anonToken
    ], { encoding: 'utf8' }));
    assert.equal(anonMerged.summary.resolved, 0);
    assert.equal(anonMerged.summary.suggested, 1);
    assert.equal(anonMerged.warnings.filter((w) => w.includes('facilitator name')).length, 1);

    // Enter Moderator name in unified #sideName AFTER answering OQ-1 -> retroactively backfills fac authority onto OQ-1
    els.sideName.value = 'User XY';
    listeners['sideName:input'].forEach((fn) => fn());
    listeners['sideName:change'].forEach((fn) => fn());
    assert.ok(!els.main.innerHTML.includes('Enter your facilitator name on the left'));

    // Filter stays pure: forward OQ-2 -> BIZ, and answer OQ-3 (A=BIZ) without switching filter
    listeners['main:change'].forEach((fn) => fn({
      target: {
        tagName: 'SELECT',
        value: 'BIZ',
        getAttribute: (a) => (a === 'data-f' ? 'ra' : null),
        closest: (s) => (s === '.q' ? makeCard('OQ-2') : null)
      }
    }));
    listeners['main:change'].forEach((fn) => fn({ target: { type: 'radio', value: '0', closest: (s) => (s === '.q' ? makeCard('OQ-3') : null) } }));

    // Switch filter to PO -> moderator name persists across filter changes; answer OQ-4 (A=BIZ)
    els.role.value = 'PO';
    listeners['role:change'].forEach((fn) => fn());
    assert.equal(els.sideName.value, 'User XY');
    listeners['main:change'].forEach((fn) => fn({ target: { type: 'radio', value: '1', closest: (s) => (s === '.q' ? makeCard('OQ-4') : null) } }));

    listeners['btnCopyReply:click'].forEach((fn) => fn.call(els.btnCopyReply, {}));
    const facCode = copied.match(/CLR1:[A-Za-z0-9_-]+:CLR/)[0];
    const merged = JSON.parse(execFileSync('node', [
      path.join(ROOT, 'scripts', 'merge-answers.mjs'),
      '--json',
      path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
      '--code',
      facCode
    ], { encoding: 'utf8' }));

    // OQ-1 (backfilled!), OQ-3 (A=BIZ), OQ-4 (A=BIZ) all resolve cleanly without per-Q facilitator warning spam; OQ-2 forwards A -> BIZ
    assert.equal(merged.summary.resolved, 3);
    for (const qid of ['OQ-1', 'OQ-3', 'OQ-4']) {
      const r = merged.resolved.find((x) => x.id === qid);
      assert.equal(r.byFacilitator, true);
      assert.equal(r.clarifiedBy, 'User XY');
    }
    assert.ok(!merged.warnings.some((w) => w.includes('closed in facilitator mode')));
    assert.equal(merged.summary.reassignments, 1);
    assert.equal(merged.reassignments[0].requests[0].kind, 'A');
    assert.equal(merged.reassignments[0].requests[0].suggestedRole, 'BIZ');

    const copilotOut = execFileSync('node', [
      path.join(ROOT, 'scripts', 'merge-answers.mjs'),
      '--copilot-prompt',
      path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
      '--code',
      facCode
    ], { encoding: 'utf8' });
    assert.ok(copilotOut.includes('_(clarified by User XY)_'));
    assert.ok(!copilotOut.includes('decided by User XY, clarified by User XY'));

    // Conflict protection: explicit A decider (ARCH -> option 1) vs facilitator (option 0) raises exit 2 conflict
    const { spawnSync } = await import('node:child_process');
    const deciderDisagreeCode = 'CLR1:' + Buffer.from(JSON.stringify({
      v: 1, id: 'order-csv-export', ver: '0.1.0', role: 'ARCH', name: 'Eva Architect', at: '2026-11-29T11:00:00.000Z',
      a: { 'OQ-1': { o: '1', t: '', n: '' } }
    }), 'utf8').toString('base64url') + ':CLR';
    const conflictRun = spawnSync('node', [
      path.join(ROOT, 'scripts', 'merge-answers.mjs'),
      '--json',
      path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
      '--code', facCode,
      '--code', deciderDisagreeCode
    ], { encoding: 'utf8' });
    assert.equal(conflictRun.status, 2);
    const conflictJson = JSON.parse(conflictRun.stdout);
    assert.ok(conflictJson.conflicts.some((c) => c.id === 'OQ-1'));

    // Facilitator closing keystone option 1 triggers mootWhen on OQ-2
    const facKeystoneCode = 'CLR1:' + Buffer.from(JSON.stringify({
      v: 1, id: 'order-csv-export', ver: '0.1.0', iv: true, ivBy: 'User XY', at: '2026-11-29T11:05:00.000Z',
      a: { 'OQ-1': { o: '1', t: '', n: '', fac: 'User XY', by: 'User XY', via: 'User XY' } }
    }), 'utf8').toString('base64url') + ':CLR';
    const mootMerged = JSON.parse(execFileSync('node', [
      path.join(ROOT, 'scripts', 'merge-answers.mjs'),
      '--json',
      path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
      '--code', facKeystoneCode
    ], { encoding: 'utf8' }));
    assert.equal(mootMerged.summary.resolved, 1);
    assert.equal(mootMerged.summary.moot, 1);
    assert.equal(mootMerged.moot[0].id, 'OQ-2');
  });

  it('preserves note-only Consulted (C) comments, "Needs discussion" (o=d), sidebar name, Clear form reset, and --code input listing', () => {
    const html = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
    const specData = structuredClone(extractJsonIsland(html, 'spec-data'));
    const savedData = extractJsonIsland(html, 'saved');
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    const appScript = scripts[scripts.length - 1][1];

    const listeners = {};
    const makeEl = (id) => ({
      id,
      innerHTML: '',
      textContent: id === 'spec-data' ? JSON.stringify(specData) : id === 'saved' ? JSON.stringify(savedData) : '',
      value: '',
      checked: false,
      hidden: false,
      placeholder: '',
      classList: { toggle: () => {}, contains: () => false },
      addEventListener: (ev, fn) => { (listeners[`${id}:${ev}`] ||= []).push(fn); },
      querySelector: () => null,
      querySelectorAll: () => []
    });
    const els = {
      logo: makeEl('logo'), brandName: makeEl('brandName'), brandSub: makeEl('brandSub'), roleLabel: makeEl('roleLabel'),
      nameLabel: makeEl('nameLabel'), sideName: makeEl('sideName'),
      btnSave: makeEl('btnSave'), btnCopyReply: makeEl('btnCopyReply'), btnReset: makeEl('btnReset'), btnModeToggle: makeEl('btnModeToggle'),
      saveState: makeEl('saveState'), role: makeEl('role'),
      nav: makeEl('nav'), main: makeEl('main'), 'spec-data': makeEl('spec-data'), saved: makeEl('saved')
    };
    let copied = '';
    const storage = new Map();
    const vmCtx = {
      JSON, String, Number, Boolean, Array, Object, Math, Date, RegExp, Error,
      encodeURIComponent, decodeURIComponent, escape,
      btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
      setTimeout, clearTimeout,
      alert: () => {},
      confirm: () => true,
      location: { hash: '#fragen', search: '?solo=1' },
      localStorage: {
        getItem: (k) => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k)
      },
      navigator: { clipboard: { writeText: (s) => { copied = s; return Promise.resolve(); } } },
      window: { scrollY: 0, scrollTo: () => {}, addEventListener: () => {} },
      document: {
        getElementById: (id) => els[id] || makeEl(id),
        addEventListener: () => {},
        createElement: () => ({ style: {}, select: () => {}, remove: () => {}, setAttribute: () => {} }),
        body: { appendChild: () => {} },
        documentElement: { cloneNode: () => ({ querySelector: () => ({ innerHTML: '', textContent: '' }), querySelectorAll: () => [], outerHTML: '' }) }
      }
    };

    vm.runInNewContext(appScript, vmCtx);
    assert.ok(!html.includes('btnExportJson'), 'JSON export button removed from stakeholder UI');
    assert.ok(!html.includes('merge-answers.mjs'), 'internal script name not leaked to stakeholder copy');

    // Select PO role + enter name in sidebar
    els.role.value = 'PO';
    listeners['role:change'].forEach((fn) => fn());
    els.sideName.value = 'Paula PO';
    listeners['sideName:input'].forEach((fn) => fn());

    const makeCard = (qid) => ({
      getAttribute: (a) => (a === 'data-q' ? qid : null),
      querySelector: () => ({ checked: false, value: '', getAttribute: () => '' }),
      querySelectorAll: () => [],
      classList: { toggle: () => {} },
      closest: () => null
    });

    // Note-only comment on OQ-1 (without picking a radio option!) + Needs discussion toggle (data-act="d") on OQ-3
    listeners['main:input'].forEach((fn) => fn({
      target: {
        value: 'Depends on EU gateway timeout.',
        getAttribute: (a) => (a === 'data-f' ? 'n' : null),
        closest: (s) => (s === '.q' ? makeCard('OQ-1') : null)
      }
    }));
    const deferBtn = {
      closest: (s) => (s === 'button' ? deferBtn : s === '.q' ? makeCard('OQ-3') : null),
      hasAttribute: (a) => a === 'data-act',
      getAttribute: (a) => (a === 'data-act' ? 'd' : null)
    };
    listeners['main:click'].forEach((fn) => fn({ target: deferBtn }));

    listeners['btnCopyReply:click'].forEach((fn) => fn.call(els.btnCopyReply, {}));
    const replyCode = copied.match(/CLR1:[A-Za-z0-9_-]+:CLR/)[0];

    const merged = JSON.parse(execFileSync('node', [
      path.join(ROOT, 'scripts', 'merge-answers.mjs'),
      '--json',
      path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
      '--code',
      replyCode
    ], { encoding: 'utf8' }));
    assert.ok(merged.mergedFiles.includes('code#1'));
    assert.equal(merged.summary.comments, 1);
    assert.equal(merged.comments[0].id, 'OQ-1');
    assert.equal(merged.comments[0].comments[0].note, 'Depends on EU gateway timeout.');
    assert.equal(merged.comments[0].comments[0].by, 'Paula PO');
    assert.equal(merged.summary.deferred, 1);
    assert.equal(merged.deferred[0].id, 'OQ-3');
    assert.equal(merged.summary.open, 4);

    // Clear form resets state, inputs, and localStorage
    listeners['btnReset:click'].forEach((fn) => fn());
    assert.equal(els.role.value, '');
    assert.equal(els.sideName.value, '');
    assert.equal(storage.size, 0);
  });

  it('carries over Solo-mode name into Workshop mode and renders optional Use Cases only when scenarios exist', () => {
    // 1. Name carry-over on generic-plan (no Use Cases)
    const genHtml = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
    const genSpec = extractJsonIsland(genHtml, 'spec-data');
    const genSaved = extractJsonIsland(genHtml, 'saved');
    const genScript = [...genHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].pop()[1];
    const listeners = {};
    const makeEl = (id, specObj, savedObj) => ({
      id, innerHTML: '', textContent: id === 'spec-data' ? JSON.stringify(specObj) : id === 'saved' ? JSON.stringify(savedObj) : '',
      value: '', hidden: false, placeholder: '',
      classList: { toggle: () => {}, contains: () => false },
      addEventListener: (ev, fn) => { (listeners[`${id}:${ev}`] ||= []).push(fn); },
      querySelector: () => null, querySelectorAll: () => []
    });
    const els = {
      logo: makeEl('logo', genSpec, genSaved), brandName: makeEl('brandName', genSpec, genSaved), brandSub: makeEl('brandSub', genSpec, genSaved),
      roleLabel: makeEl('roleLabel', genSpec, genSaved), nameLabel: makeEl('nameLabel', genSpec, genSaved), sideName: makeEl('sideName', genSpec, genSaved),
      btnSave: makeEl('btnSave', genSpec, genSaved), btnCopyReply: makeEl('btnCopyReply', genSpec, genSaved), btnReset: makeEl('btnReset', genSpec, genSaved),
      btnModeToggle: makeEl('btnModeToggle', genSpec, genSaved), saveState: makeEl('saveState', genSpec, genSaved), role: makeEl('role', genSpec, genSaved),
      nav: makeEl('nav', genSpec, genSaved), main: makeEl('main', genSpec, genSaved),
      'spec-data': makeEl('spec-data', genSpec, genSaved), saved: makeEl('saved', genSpec, genSaved)
    };
    const vmCtx = {
      JSON, String, Number, Boolean, Array, Object, Math, Date, RegExp, Error,
      encodeURIComponent, decodeURIComponent, escape, btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
      setTimeout, clearTimeout, alert: () => {}, confirm: () => true,
      location: { hash: '#ueberblick', search: '?solo=1' },
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: { clipboard: { writeText: () => Promise.resolve() } },
      window: { scrollY: 0, scrollTo: () => {}, addEventListener: () => {} },
      document: {
        getElementById: (id) => els[id] || makeEl(id, genSpec, genSaved),
        addEventListener: () => {},
        createElement: () => ({ style: {}, select: () => {}, remove: () => {}, setAttribute: () => {} }),
        body: { appendChild: () => {} },
        documentElement: { cloneNode: () => ({ querySelector: () => ({ innerHTML: '', textContent: '' }), querySelectorAll: () => [], outerHTML: '' }) }
      }
    };
    vm.runInNewContext(genScript, vmCtx);
    assert.ok(!els.nav.innerHTML.includes('Use Cases'));
    assert.equal(els.nameLabel.textContent, 'Your name');
    els.sideName.value = 'Clara Facilitator';
    listeners['sideName:input'].forEach((fn) => fn());
    listeners['btnModeToggle:click'].forEach((fn) => fn());
    assert.equal(els.sideName.value, 'Clara Facilitator', 'existing name carries over into Workshop mode');
    assert.equal(els.nameLabel.textContent, 'Facilitator');

    // 2. Use Cases render on example.html (steuerbox) in nav, Overview cards, and #uc1 scenario view
    const sbHtml = fs.readFileSync(path.join(ROOT, 'example.html'), 'utf8');
    const sbSpec = extractJsonIsland(sbHtml, 'spec-data');
    const sbSaved = extractJsonIsland(sbHtml, 'saved');
    const sbScript = [...sbHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].pop()[1];
    const sbEls = {
      logo: makeEl('logo', sbSpec, sbSaved), brandName: makeEl('brandName', sbSpec, sbSaved), brandSub: makeEl('brandSub', sbSpec, sbSaved),
      roleLabel: makeEl('roleLabel', sbSpec, sbSaved), nameLabel: makeEl('nameLabel', sbSpec, sbSaved), sideName: makeEl('sideName', sbSpec, sbSaved),
      btnSave: makeEl('btnSave', sbSpec, sbSaved), btnCopyReply: makeEl('btnCopyReply', sbSpec, sbSaved), btnReset: makeEl('btnReset', sbSpec, sbSaved),
      btnModeToggle: makeEl('btnModeToggle', sbSpec, sbSaved), saveState: makeEl('saveState', sbSpec, sbSaved), role: makeEl('role', sbSpec, sbSaved),
      nav: makeEl('nav', sbSpec, sbSaved), main: makeEl('main', sbSpec, sbSaved),
      'spec-data': makeEl('spec-data', sbSpec, sbSaved), saved: makeEl('saved', sbSpec, sbSaved)
    };
    const sbCtx = {
      ...vmCtx,
      location: { hash: '#ueberblick', search: '' },
      document: { ...vmCtx.document, getElementById: (id) => sbEls[id] || makeEl(id, sbSpec, sbSaved) }
    };
    vm.runInNewContext(sbScript, sbCtx);
    assert.ok(sbEls.nav.innerHTML.includes('Use Cases'));
    assert.ok(sbEls.main.innerHTML.includes('class="uc-card" href="#uc1"'));
    assert.ok(sbEls.main.innerHTML.includes('Grundsatzfragen'));

    sbCtx.location = { hash: '#uc1', search: '' };
    vm.runInNewContext(sbScript, sbCtx);
    assert.ok(sbEls.main.innerHTML.includes('Szenarien'));
    assert.ok(sbEls.main.innerHTML.includes('Ausgangslage'));
  });

  it('prevents chained mootWhen when intermediate branch question is itself mooted', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-chain-'));
    try {
      const ctx = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'context.json'), 'utf8'));
      const chainSpec = {
        id: 'chain-test',
        title: 'Chain Test',
        spec: { file: 'plan.md', version: '0.1.0', openCount: 3, unprovableCount: 0 },
        groups: [{ id: 'g', title: 'Core' }],
        questions: [
          { id: 'Q-1', group: 'g', title: 'Root', question: 'Root?', options: ['Skip B', 'Keep B'], proposal: null, raci: { PO: 'A' } },
          { id: 'Q-2', group: 'g', title: 'Mid', question: 'Mid?', options: ['Skip C', 'Keep C'], proposal: null, raci: { PO: 'A' }, mootWhen: { id: 'Q-1', eq: '0', reason: 'skipped by Q-1' } },
          { id: 'Q-3', group: 'g', title: 'Leaf', question: 'Leaf?', options: ['One', 'Two'], proposal: null, raci: { PO: 'A' }, mootWhen: { id: 'Q-2', eq: '0', reason: 'skipped by Q-2' } }
        ]
      };
      const ctxP = path.join(tmpDir, 'ctx.json');
      const specP = path.join(tmpDir, 'spec.json');
      const htmlP = path.join(tmpDir, 'out.html');
      fs.writeFileSync(ctxP, JSON.stringify(ctx));
      fs.writeFileSync(specP, JSON.stringify(chainSpec));
      execFileSync('node', [path.join(ROOT, 'scripts', 'build.mjs'), ctxP, specP, '-o', htmlP]);

      const code = 'CLR1:' + Buffer.from(JSON.stringify({
        v: 1, id: 'chain-test', ver: '0.1.0', role: 'PO', name: 'Paul',
        a: { 'Q-1': { o: '0', t: '', n: '' }, 'Q-2': { o: '0', t: '', n: '' } }
      }), 'utf8').toString('base64url') + ':CLR';

      const merged = JSON.parse(execFileSync('node', [path.join(ROOT, 'scripts', 'merge-answers.mjs'), '--json', htmlP, '--code', code], { encoding: 'utf8' }));
      assert.equal(merged.summary.moot, 1);
      assert.equal(merged.moot[0].id, 'Q-2');
      assert.equal(merged.summary.open, 1);
      assert.equal(merged.open[0].id, 'Q-3', 'Q-3 must stay open when Q-2 is mooted by Q-1');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles init-case --context custom roles, German headings, umlaut slugs, [x] skip, links inside [NEEDS CLARIFICATION], and build image traversal check', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-fixes-'));
    try {
      const ctxP = path.join(tmpDir, 'custom-ctx.json');
      fs.writeFileSync(ctxP, JSON.stringify({
        lang: 'de',
        parties: [
          { id: 'INFRA', name: 'Infra', color: '#555', isPlatform: true },
          { id: 'LEGAL', name: 'Rechtsabteilung', color: '#7b3fb5' },
          { id: 'OPS', name: 'Betrieb', color: '#0e7c86' }
        ]
      }));
      const mdP = path.join(tmpDir, 'plan.md');
      fs.writeFileSync(mdP, [
        '# Überprüfung API-Gateway',
        '',
        '- [NEEDS CLARIFICATION: Welche Rate-Limits gelten laut [API Spec](https://example.com/api)?]',
        '',
        '## Offene Fragen',
        '- [x] Bereits geklärtes Item ignorieren',
        '- [ ] Wie lange werden Logs gespeichert?'
      ].join('\n'));
      const outDir = path.join(tmpDir, 'case');
      execFileSync('node', [path.join(ROOT, 'scripts', 'init-case.mjs'), mdP, '--context', ctxP, '--lang', 'de', '--out-dir', outDir]);
      const spec = JSON.parse(fs.readFileSync(path.join(outDir, 'spec.json'), 'utf8'));
      assert.equal(spec.id, 'ueberpruefung-api-gateway');
      assert.equal(spec.questions.length, 2);
      assert.deepEqual(spec.questions[0].raci, { LEGAL: 'A', OPS: 'C' });
      assert.deepEqual(spec.questions[0].links, [{ label: 'API Spec', url: 'https://example.com/api' }]);
      assert.equal(spec.questions[1].question, 'Wie lange werden Logs gespeichert?');

      // Reject ../ traversal in comparison image path
      spec.comparison = {
        heading: 'Preview',
        cards: [{ title: 'Card', image: { src: '../../../etc/passwd.png' } }]
      };
      const badSpecP = path.join(outDir, 'bad-spec.json');
      fs.writeFileSync(badSpecP, JSON.stringify(spec));
      let travExit = 0;
      try {
        execFileSync('node', [path.join(ROOT, 'scripts', 'build.mjs'), ctxP, badSpecP, '-o', path.join(tmpDir, 'fail.html')], { cwd: outDir, stdio: 'pipe' });
      } catch (e) {
        travExit = e.status;
      }
      assert.equal(travExit, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports Workshop accept-all count/execution, role-scoped fact count, ad-hoc Forward text, and single anonymous workshop warning', () => {
    const genHtml = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
    const genSpec = extractJsonIsland(genHtml, 'spec-data');
    const genSaved = extractJsonIsland(genHtml, 'saved');
    const genScript = [...genHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].pop()[1];
    const listeners = {};
    const makeEl = (id) => ({
      id, innerHTML: '', textContent: id === 'spec-data' ? JSON.stringify(genSpec) : id === 'saved' ? JSON.stringify(genSaved) : '',
      value: '', hidden: false, placeholder: '',
      classList: { toggle: () => {}, contains: () => false },
      addEventListener: (ev, fn) => { (listeners[`${id}:${ev}`] ||= []).push(fn); },
      querySelector: () => null, querySelectorAll: () => []
    });
    const els = {
      logo: makeEl('logo'), brandName: makeEl('brandName'), brandSub: makeEl('brandSub'),
      roleLabel: makeEl('roleLabel'), nameLabel: makeEl('nameLabel'), sideName: makeEl('sideName'),
      btnSave: makeEl('btnSave'), btnCopyReply: makeEl('btnCopyReply'), btnReset: makeEl('btnReset'),
      btnModeToggle: makeEl('btnModeToggle'), saveState: makeEl('saveState'), role: makeEl('role'),
      nav: makeEl('nav'), main: makeEl('main'), 'spec-data': makeEl('spec-data'), saved: makeEl('saved')
    };
    let copied = '';
    const alerts = [];
    const vmCtx = {
      JSON, String, Number, Boolean, Array, Object, Math, Date, RegExp, Error,
      encodeURIComponent, decodeURIComponent, escape, btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
      setTimeout, clearTimeout, alert: (m) => { alerts.push(m); }, confirm: () => true,
      location: { hash: '#fragen', search: '' },
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: { clipboard: { writeText: (s) => { copied = s; return Promise.resolve(); } } },
      window: { scrollY: 0, scrollTo: () => {}, addEventListener: () => {} },
      document: {
        getElementById: (id) => els[id] || makeEl(id),
        addEventListener: () => {},
        createElement: () => ({ style: {}, select: () => {}, remove: () => {}, setAttribute: () => {} }),
        body: { appendChild: () => {} },
        documentElement: { cloneNode: () => ({ querySelector: () => ({ innerHTML: '', textContent: '' }), querySelectorAll: () => [], outerHTML: '' }) }
      }
    };
    vm.runInNewContext(genScript, vmCtx);

    // 1. In Workshop mode with F.p === '', Accept proposals shows real proposal count (3) and Fact questions only shows (1)
    assert.ok(els.main.innerHTML.includes('Accept 3 proposals'));
    assert.ok(els.main.innerHTML.includes('Fact questions only (1)'));

    // Switching role filter to PO (0 fact questions) scopes Fact questions only count to (0)
    els.role.value = 'PO';
    listeners['role:change'].forEach((fn) => fn());
    assert.ok(els.main.innerHTML.includes('Fact questions only (0)'));

    // Back to All: bulk-accept without facilitator name alerts and does not bulk-set anonymously
    els.role.value = '';
    listeners['role:change'].forEach((fn) => fn());
    const recBtn = { closest: (s) => (s === 'button' ? recBtn : null), hasAttribute: (a) => a === 'data-recs', getAttribute: () => null };
    listeners['main:click'].forEach((fn) => fn({ target: recBtn }));
    assert.equal(alerts.length, 1);

    // Pick options on OQ-1 & OQ-4 without facilitator name + ad-hoc Forward on OQ-3
    const makeCard = (qid) => ({
      getAttribute: (a) => (a === 'data-q' ? qid : null),
      querySelector: () => ({ checked: false, value: '', getAttribute: () => '' }),
      querySelectorAll: () => [], classList: { toggle: () => {} }, closest: () => null
    });
    listeners['main:change'].forEach((fn) => fn({ target: { type: 'radio', value: '0', closest: (s) => (s === '.q' ? makeCard('OQ-1') : null) } }));
    listeners['main:change'].forEach((fn) => fn({ target: { type: 'radio', value: '0', closest: (s) => (s === '.q' ? makeCard('OQ-4') : null) } }));
    listeners['main:change'].forEach((fn) => fn({
      target: {
        tagName: 'SELECT', value: '__other__',
        getAttribute: (a) => (a === 'data-f' ? 'ra' : null),
        closest: (s) => (s === '.q' ? makeCard('OQ-3') : null)
      }
    }));
    listeners['main:input'].forEach((fn) => fn({
      target: {
        value: 'Legal Counsel',
        getAttribute: (a) => (a === 'data-f' ? 'raText' : null),
        closest: (s) => (s === '.q' ? makeCard('OQ-3') : null)
      }
    }));

    // Verify anonymous copy produces 1 warning in merge-answers while keeping ad-hoc forward
    listeners['btnCopyReply:click'].forEach((fn) => fn.call(els.btnCopyReply, {}));
    const anonCode = copied.match(/CLR1:[A-Za-z0-9_-]+:CLR/)[0];
    const anonMerged = JSON.parse(execFileSync('node', [
      path.join(ROOT, 'scripts', 'merge-answers.mjs'),
      '--json',
      path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
      '--code', anonCode
    ], { encoding: 'utf8' }));
    assert.equal(anonMerged.warnings.filter((w) => w.includes('facilitator name')).length, 1);
    assert.equal(anonMerged.summary.reassignments, 1);
    assert.equal(anonMerged.reassignments[0].requests[0].suggestedRole, 'Legal Counsel');
    assert.equal(anonMerged.summary.suggested, 2);

    // Enter moderator name -> backfills OQ-1 and OQ-4 -> resolves 2 + allows bulk Accept remaining proposals cleanly
    els.sideName.value = 'Sam Interviewer';
    listeners['sideName:input'].forEach((fn) => fn());
    listeners['btnCopyReply:click'].forEach((fn) => fn.call(els.btnCopyReply, {}));
    const namedCode = copied.match(/CLR1:[A-Za-z0-9_-]+:CLR/)[0];
    const namedMerged = JSON.parse(execFileSync('node', [
      path.join(ROOT, 'scripts', 'merge-answers.mjs'),
      '--json',
      path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'),
      '--code', namedCode
    ], { encoding: 'utf8' }));
    assert.equal(namedMerged.summary.resolved, 2);
    assert.equal(namedMerged.resolved[0].clarifiedBy, 'Sam Interviewer');
  });
});

describe('Spec Kit extension manifest', () => {
  it('defines schema_version 1.0, after_clarify hook, and existing command/config files matching VERSION', () => {
    const version = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
    const yml = fs.readFileSync(path.join(ROOT, 'extension.yml'), 'utf8');
    assert.match(yml, /^schema_version:\s*["']?1\.0["']?\s*$/m);
    assert.match(yml, /^\s*id:\s*["']?clarifier["']?\s*$/m);
    assert.match(yml, new RegExp(`^\\s*version:\\s*["']?${version.replace(/\./g, '\\.')}["']?\\s*$`, 'm'));
    assert.match(yml, /after_clarify:[\s\S]*?command:\s*["']?speckit\.clarifier\.page["']?/m);
    for (const rel of [
      'config-template.yml',
      'commands/speckit.clarifier.page.md',
      'commands/speckit.clarifier.merge.md'
    ]) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8').trim();
      assert.ok(content.length > 20, `${rel} must be non-empty`);
    }
  });

  it('bump-version.sh passes bash syntax check and --dry-run cleanly', () => {
    const scriptPath = path.join(ROOT, 'scripts', 'bump-version.sh');
    execFileSync('bash', ['-n', scriptPath], { encoding: 'utf8' });
    const dryRun = execFileSync('bash', [scriptPath, '--dry-run'], { encoding: 'utf8' }).trim();
    assert.match(dryRun, /^\d+\.\d+\.\d+\s*->\s*\d+\.\d+\.\d+$/);
  });
});

describe('RACI party emails & recipients.mjs', () => {
  const baseCtx = {
    lang: 'en',
    parties: [
      { id: 'PO', name: 'Product Owner', short: 'PO', color: '#1c6dd0', role: 'PO', job: 'Decides scope', emails: ['po@example.com'], isPlatform: false },
      { id: 'BIZ', name: 'Business', short: 'Biz', color: '#7b3fb5', role: 'Biz', job: 'Domain', emails: ['biz1@example.com', 'biz2@example.com'], isPlatform: false },
      { id: 'ARCH', name: 'Architect', short: 'Arch', color: '#0e7c86', role: 'Arch', job: 'Tech', isPlatform: false },
      { id: 'PLAT', name: 'Platform', short: 'Plat', color: '#5c7a1f', role: 'Plat', job: 'Infra', emails: ['po@example.com'], isPlatform: true }
    ]
  };
  const baseSpec = {
    id: 'email-test',
    title: 'Email Test',
    spec: { file: 'plan.md', version: '0.1.0', openCount: 2, unprovableCount: 0 },
    groups: [{ id: 'g', title: 'General' }],
    questions: [
      {
        id: 'Q-1',
        group: 'g',
        title: 'Scope',
        question: 'Which scope?',
        options: ['Minimal', 'Full'],
        proposal: 0,
        reason: 'Simpler.',
        raci: { PO: 'A', BIZ: 'C' }
      },
      {
        id: 'Q-2',
        group: 'g',
        title: 'Compliance fact',
        question: 'Which rule?',
        options: ['Rule A', 'Rule B'],
        proposal: null,
        raci: { BIZ: 'A', PO: 'I' }
      }
    ]
  };

  it('validates parties[].emails: accepts valid/shared emails and rejects empty, malformed, unsafe, and per-party duplicates', () => {
    assert.deepEqual(validatePayload({ context: baseCtx, spec: baseSpec }, 'emails-ok').errs, []);

    const emptyArr = structuredClone(baseCtx);
    emptyArr.parties[0].emails = [];
    assert.ok(validatePayload({ context: emptyArr, spec: baseSpec }, 'empty').errs.some((e) => e.includes('at least 1 items')));

    const badType = structuredClone(baseCtx);
    badType.parties[0].emails = 'po@example.com';
    assert.ok(validatePayload({ context: badType, spec: baseSpec }, 'type').errs.some((e) => e.includes('expected type array')));

    for (const badVal of [
      'not-an-email',
      'Alice <alice@example.com>',
      'mailto:alice@example.com',
      'alice@example.com\nBcc:evil@example.com',
      'alice@localhost'
    ]) {
      const badFmt = structuredClone(baseCtx);
      badFmt.parties[0].emails = [badVal];
      const { errs } = validatePayload({ context: badFmt, spec: baseSpec }, 'fmt');
      assert.ok(errs.some((e) => e.includes('pattern')), `Expected pattern rejection for ${JSON.stringify(badVal)}`);
    }

    const dupSameParty = structuredClone(baseCtx);
    dupSameParty.parties[0].emails = ['PO@example.com', 'po@example.com'];
    assert.ok(validatePayload({ context: dupSameParty, spec: baseSpec }, 'dup').errs.some((e) => e.includes('duplicate email')));
  });

  it('renders safe mailto: links on #raci, ignores unsafe emails, and omits wrapper when unset', () => {
    const html = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
    const specData = structuredClone(extractJsonIsland(html, 'spec-data'));
    specData.context.parties[0].emails = ['biz@example.com', 'evil" onclick="alert(1)@example.com', 'mailto:nope@example.com'];
    specData.context.parties[1].emails = ['po@example.com'];
    delete specData.context.parties[2].emails;
    delete specData.context.parties[3].emails;

    const savedData = extractJsonIsland(html, 'saved');
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    const appScript = scripts[scripts.length - 1][1];
    const makeEl = (id) => ({
      id,
      innerHTML: '',
      textContent: id === 'spec-data' ? JSON.stringify(specData) : id === 'saved' ? JSON.stringify(savedData) : '',
      value: '',
      classList: { toggle: () => {}, contains: () => false },
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => []
    });
    const els = { logo: makeEl('logo'), brandName: makeEl('brandName'), brandSub: makeEl('brandSub'), roleLabel: makeEl('roleLabel'), nameLabel: makeEl('nameLabel'), sideName: makeEl('sideName'), btnSave: makeEl('btnSave'), btnCopyReply: makeEl('btnCopyReply'), btnReset: makeEl('btnReset'), btnModeToggle: makeEl('btnModeToggle'), saveState: makeEl('saveState'), role: makeEl('role'), nav: makeEl('nav'), main: makeEl('main'), 'spec-data': makeEl('spec-data'), saved: makeEl('saved') };
    const vmCtx = {
      JSON, String, Number, Boolean, Array, Object, Math, Date, RegExp, Error,
      encodeURIComponent, decodeURIComponent, escape,
      btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
      setTimeout, clearTimeout,
      alert: () => {},
      confirm: () => true,
      location: { hash: '#raci', search: '' },
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: { clipboard: { writeText: () => Promise.resolve() } },
      window: { scrollY: 0, scrollTo: () => {}, addEventListener: () => {} },
      document: {
        getElementById: (id) => els[id] || makeEl(id),
        addEventListener: () => {},
        createElement: () => ({ style: {}, select: () => {}, remove: () => {}, setAttribute: () => {} }),
        body: { appendChild: () => {} },
        documentElement: { cloneNode: () => ({ querySelector: () => ({ innerHTML: '', textContent: '' }), querySelectorAll: () => [], outerHTML: '' }) }
      }
    };

    vm.runInNewContext(appScript, vmCtx);
    assert.ok(els.main.innerHTML.includes('<a href="mailto:biz@example.com">biz@example.com</a>'));
    assert.ok(els.main.innerHTML.includes('<a href="mailto:po@example.com">po@example.com</a>'));
    assert.ok(!els.main.innerHTML.includes('onclick="alert(1)'));
    assert.ok(!els.main.innerHTML.includes('mailto:mailto:'));
    assert.ok(!els.main.innerHTML.includes('<div class="small"></div>'));
  });

  it('extracts relevant RACI recipients, supports --roles/--all, and works via HTML, JSON pair, and cli.mjs', () => {
    const allAssigned = extractRecipients({ context: baseCtx, spec: baseSpec });
    assert.deepEqual(allAssigned.recipients.map((r) => r.id), ['PO', 'BIZ']);
    assert.deepEqual(allAssigned.missingEmails, []);
    assert.deepEqual(allAssigned.recipients[0].counts, { A: 1, R: 0, C: 0, I: 1 });
    assert.deepEqual(allAssigned.recipients[1].factQuestions, ['Q-2']);
    assert.equal(allAssigned.recipients[1].soloQuery, '?role=BIZ');

    const withMissing = structuredClone({ context: baseCtx, spec: baseSpec });
    withMissing.spec.questions[0].raci.ARCH = 'R';
    const resArch = extractRecipients(withMissing, { roles: ['A', 'R'] });
    assert.deepEqual(resArch.recipients.map((r) => r.id), ['PO', 'BIZ', 'ARCH']);
    assert.deepEqual(resArch.missingEmails, ['ARCH']);

    const includeAll = extractRecipients({ context: baseCtx, spec: baseSpec }, { includeAll: true });
    assert.deepEqual(includeAll.recipients.map((r) => r.id), ['PO', 'BIZ', 'ARCH', 'PLAT']);

    // CLI via cli.mjs on built HTML and JSON pair
    const ssoJsonOut = JSON.parse(execFileSync('node', [
      path.join(ROOT, 'scripts', 'cli.mjs'),
      'recipients',
      '--json',
      '--roles', 'A',
      path.join(ROOT, 'examples', 'speckit-sso', 'open-points.html')
    ], { encoding: 'utf8' }));
    assert.deepEqual(ssoJsonOut.recipients.map((r) => r.id), ['BIZ', 'PO', 'ARCH']);
    assert.deepEqual(ssoJsonOut.recipients.find((r) => r.id === 'BIZ').emails, ['business@example.com']);

    const pairJsonOut = JSON.parse(execFileSync('node', [
      path.join(ROOT, 'scripts', 'recipients.mjs'),
      '--json',
      path.join(ROOT, 'examples', 'generic-plan', 'context.json'),
      path.join(ROOT, 'examples', 'generic-plan', 'spec.json')
    ], { encoding: 'utf8' }));
    assert.deepEqual(pairJsonOut.recipients.map((r) => r.id), ['BIZ', 'PO', 'ARCH', 'PLAT']);

    // Markdown output warns on missing emails
    const steuerMd = execFileSync('node', [
      path.join(ROOT, 'scripts', 'recipients.mjs'),
      path.join(ROOT, 'example.html')
    ], { encoding: 'utf8' });
    assert.ok(steuerMd.includes('## Missing Emails'));
    assert.ok(steuerMd.includes('_(missing)_'));

    // Invalid role letter exits 1
    let badRoleExit = 0;
    try {
      execFileSync('node', [
        path.join(ROOT, 'scripts', 'recipients.mjs'),
        '--roles', 'Z',
        path.join(ROOT, 'examples', 'generic-plan', 'open-points.html')
      ], { stdio: 'pipe' });
    } catch (err) {
      badRoleExit = err.status;
    }
    assert.equal(badRoleExit, 1);
  });

  it('surfaces deciderEmails and suggestedEmails in merge-answers JSON and Markdown when present', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-merge-email-'));
    try {
      const genericHtml = fs.readFileSync(path.join(ROOT, 'examples', 'generic-plan', 'open-points.html'), 'utf8');
      const f1 = path.join(tmpDir, 'po.html');
      const savedObj = {
        id: 'p1',
        specId: 'order-csv-export',
        S: {
          role: 'PO',
          name: 'Paul PO',
          a: {
            'OQ-1': { o: '0', t: '', n: '' },
            'OQ-3': { o: 'r', ra: 'ARCH', rk: 'A', n: 'Ask architect' }
          }
        }
      };
      fs.writeFileSync(f1, genericHtml.replace(
        '<script type="application/json" id="saved">{}</script>',
        `<script type="application/json" id="saved">${JSON.stringify(savedObj)}</script>`
      ));

      const jsonRes = JSON.parse(execFileSync('node', [
        path.join(ROOT, 'scripts', 'merge-answers.mjs'),
        '--json',
        f1
      ], { encoding: 'utf8' }));

      assert.deepEqual(jsonRes.suggested[0].deciderEmails, ['architect@example.com']);
      assert.deepEqual(jsonRes.open.find((o) => o.id === 'OQ-2').deciderEmails, ['po@example.com']);
      assert.deepEqual(jsonRes.reassignments[0].currentDeciderEmails, ['business@example.com']);
      assert.deepEqual(jsonRes.reassignments[0].requests[0].suggestedEmails, ['architect@example.com']);

      const mdRes = execFileSync('node', [
        path.join(ROOT, 'scripts', 'merge-answers.mjs'),
        '--copilot-prompt',
        f1
      ], { encoding: 'utf8' });
      assert.ok(mdRes.includes('waiting for **Architect <architect@example.com>**'));
      assert.ok(mdRes.includes('A=Product Owner <po@example.com>'));

      // Unset emails (steuerbox example.html) omit <...> cleanly
      const steuerMd = execFileSync('node', [
        path.join(ROOT, 'scripts', 'merge-answers.mjs'),
        path.join(ROOT, 'example.html')
      ], { encoding: 'utf8' });
      assert.ok(!steuerMd.includes('<>'));
      assert.ok(!steuerMd.includes('@example.com'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
