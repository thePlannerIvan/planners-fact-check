#!/usr/bin/env node
/**
 * Zero-dependency seeded property-based test suite for planners-fact-check.
 *
 * Covers Invariant Classes 1–5 (ADR-0019 / Ticket #06):
 *   1. `surface` canonical SHA-256 tamper detection
 *   2. Surface scanning invariance across Emoji surrogate pairs, signed negatives, adjacent years & compound Chinese numerals
 *   3. Derived-calc rounding + relative-error tolerance bounds (exact ops, bounded rounding, no caller tolerance, required reported/recomputed)
 *   4. Concurrent async & cross-process file-lock mutual exclusion & linearizability
 *   5. ESM API (`scripts/api.mjs`) vs CLI subprocess (`scripts/fact-check.mjs`) equivalence
 *
 * Replay any failing seed deterministically via:
 *   PROP_SEED=<int> node --test evals/property.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runFactCheck } from '../scripts/api.mjs';
import { withFileLock } from '../scripts/lib/atomic-io.mjs';
import { verifyDerivedCheck } from '../scripts/lib/derived-calc.mjs';
import { computeIndexSha256 } from '../scripts/lib/json-hash.mjs';
import { parseCjkNumberValue } from '../scripts/lib/surface-core.mjs';
import { assertProperty, assertPropertyAsync, checkProperty, gen } from './prop-engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLI_PATH = path.join(ROOT, 'scripts', 'fact-check.mjs');

const sha256 = (bufOrStr) => createHash('sha256').update(bufOrStr).digest('hex');

function makeValidSourceIndex(dir, sourceText, sourceFileName = 'source.md') {
  const srcPath = path.join(dir, sourceFileName);
  fs.writeFileSync(srcPath, sourceText, 'utf8');
  const idx = {
    contract_version: 'source-index/3.0.0',
    source_root: '.',
    index_sha256: null,
    sources: [{
      source_id: 'src-raw',
      origin: {
        path: sourceFileName,
        sha256: sha256(Buffer.from(sourceText, 'utf8')),
        bytes: Buffer.byteLength(sourceText, 'utf8'),
      },
      kind: 'document',
      provenance: 'source',
      role: '原始测试底稿',
      audit_layer: {
        mode: 'source_file',
        path: null,
        sha256: null,
        derived_from_sha256: null,
        snapshot_sha256: null,
        method: null,
        anchor_marks: null,
      },
      coverage: { status: 'full', read_scope: '全文', reason: null, impact_if_incomplete: null, counts: null },
      anchors: [{ kind: 'section', value: '正文' }],
    }],
    blind_spots: [],
  };
  idx.index_sha256 = computeIndexSha256(idx);
  const idxPath = path.join(dir, 'source-index.json');
  fs.writeFileSync(idxPath, JSON.stringify(idx, null, 2), 'utf8');
  return { idx, idxPath, srcPath };
}

test('Prop Engine: deterministic PROP_SEED replay and minimal counterexample shrinking', () => {
  const r1 = checkProperty(gen.int(0, 1000), (n) => n < 7, { seed: 4242, runs: 80, ignoreEnv: true });
  const r2 = checkProperty(gen.int(0, 1000), (n) => n < 7, { seed: 4242, runs: 80, ignoreEnv: true });
  assert.equal(r1.ok, false);
  assert.equal(r1.counterexample, 7, 'rose-tree shrinker must shrink failing integer to exact minimal boundary 7');
  assert.equal(r1.counterexample, r2.counterexample);
  assert.equal(r1.seed, 4242);
  assert.match(r1.failureMessage, /PROP_SEED=4242/);

  const arrRes = checkProperty(
    gen.array(gen.int(0, 50), { minLength: 1, maxLength: 12 }),
    (arr) => !arr.some((x) => x >= 10),
    { seed: 9001, runs: 80, ignoreEnv: true },
  );
  assert.equal(arrRes.ok, false);
  assert.deepEqual(arrRes.counterexample, [10], 'rose-tree shrinker must shrink failing array to minimal [10]');
});

test('Class 1: surface canonical SHA-256 tamper detection blocks ANY mutation of unmatched_in_sources or counts', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-prop-c1-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const caseGen = gen.record({
    knownNum: gen.int(100, 900),
    orphanNums: gen.uniqueArray(gen.int(1000, 9999), { minLength: 1, maxLength: 4 }),
    mutationKind: gen.constantFrom(
      'empty_unmatched',
      'drop_one_unmatched',
      'mutate_unmatched_surface',
      'mutate_candidates_count',
      'lie_audit_unmatched_count',
      'tamper_surface_source_index_sha',
    ),
  });

  let iter = 0;
  await assertPropertyAsync(caseGen, async ({ knownNum, orphanNums, mutationKind }) => {
    iter += 1;
    const runDir = path.join(tmp, `run-${iter}`);
    fs.mkdirSync(runDir, { recursive: true });
    const { idx, idxPath } = makeValidSourceIndex(runDir, `基准销量 ${knownNum} 台。\n`);
    const draftText = [
      `基准销量 ${knownNum} 台。`,
      ...orphanNums.map((n, i) => `扩展指标第 ${i + 1} 项为 ${n} 万元。`),
    ].join('\n') + '\n';
    const draftPath = path.join(runDir, 'draft.md');
    fs.writeFileSync(draftPath, draftText, 'utf8');

    const surfPath = path.join(runDir, 'surface.json');
    const surfRes = await runFactCheck(['surface', draftPath, '--source-index', idxPath, '--out', surfPath]);
    assert.equal(surfRes.status, 0);
    const surfDoc = JSON.parse(fs.readFileSync(surfPath, 'utf8'));
    assert.ok(surfDoc.unmatched_in_sources.length >= orphanNums.length);

    const auditDoc = {
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'draft.md', sha256: sha256(Buffer.from(draftText, 'utf8')) },
      source_index: { path: 'source-index.json', index_sha256: idx.index_sha256, read_at: '2026-12-09' },
      surface: {
        path: 'surface.json',
        sha256: surfDoc.surface_sha256,
        unmatched_count: surfDoc.unmatched_in_sources.length,
      },
      checker: 'property-test',
      checked_at: '2026-12-09',
      blind_spots: [],
      suspects: surfDoc.unmatched_in_sources.map((u) => ({
        id: u.id,
        surface: u.surface,
        location: { line: u.line },
        kind: 'unsourced',
        class: 'non_factual',
        verdict: 'correct',
        decided_by: 'agent',
        note: '测试占位说明',
      })),
    };

    // Baseline untampered audit MUST pass gate
    const cleanAuditPath = path.join(runDir, 'clean-audit.json');
    fs.writeFileSync(cleanAuditPath, JSON.stringify(auditDoc, null, 2), 'utf8');
    const cleanGate = await runFactCheck(['gate', cleanAuditPath]);
    assert.equal(cleanGate.status, 0, `clean baseline should pass gate: ${JSON.stringify(cleanGate.json)}`);

    // Apply random tamper
    const tamperedSurf = structuredClone(surfDoc);
    const tamperedAudit = structuredClone(auditDoc);
    if (mutationKind === 'empty_unmatched') {
      tamperedSurf.unmatched_in_sources = [];
      tamperedAudit.surface.unmatched_count = 0;
      tamperedAudit.suspects = [];
    } else if (mutationKind === 'drop_one_unmatched') {
      tamperedSurf.unmatched_in_sources.pop();
    } else if (mutationKind === 'mutate_unmatched_surface') {
      tamperedSurf.unmatched_in_sources[0].surface = `${tamperedSurf.unmatched_in_sources[0].surface}9`;
    } else if (mutationKind === 'mutate_candidates_count') {
      tamperedSurf.candidates.push({ id: 'c-fake', line: 1, surface: '999999', matched: ['number'], class_hint: 'quoted', context: 'fake' });
    } else if (mutationKind === 'lie_audit_unmatched_count') {
      tamperedAudit.surface.unmatched_count = Math.max(0, tamperedAudit.surface.unmatched_count - 1);
    } else if (mutationKind === 'tamper_surface_source_index_sha') {
      tamperedSurf.source_index_sha256 = '0'.repeat(64);
    }

    fs.writeFileSync(surfPath, JSON.stringify(tamperedSurf, null, 2), 'utf8');
    const badAuditPath = path.join(runDir, 'tampered-audit.json');
    fs.writeFileSync(badAuditPath, JSON.stringify(tamperedAudit, null, 2), 'utf8');

    const badGate = await runFactCheck(['gate', badAuditPath]);
    assert.notEqual(badGate.status, 0, `tampered surface (${mutationKind}) MUST fail gate`);
    const errCodes = (badGate.json?.errors ?? []).map((e) => e.code);
    if (mutationKind === 'lie_audit_unmatched_count') {
      assert.ok(
        errCodes.includes('surface_unmatched_count_mismatch'),
        `expected surface_unmatched_count_mismatch, got ${JSON.stringify(errCodes)}`,
      );
    } else {
      assert.ok(
        errCodes.includes('surface_sha256_mismatch'),
        `expected surface_sha256_mismatch for ${mutationKind}, got ${JSON.stringify(errCodes)}`,
      );
    }
  }, { name: 'surface_sha256_tamper', runs: 25 });
});

test('Class 2: surface scanning invariance across Emoji surrogate pairs, signed negatives, adjacent years & compound Chinese numerals', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-prop-c2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const EMOJIS = ['😀', '🚀', '📊', '🔥', '🧪', '🎯', '💡', '📈'];
  const CJK_DIGIT = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

  const scanGen = gen.record({
    emojisBefore: gen.array(gen.constantFrom(...EMOJIS), { minLength: 1, maxLength: 5 }),
    emojisMid: gen.array(gen.constantFrom(...EMOJIS), { minLength: 1, maxLength: 4 }),
    codeNum: gen.int(40000, 49999),
    realNum: gen.int(50000, 59999),
    signedMag: gen.int(11, 95),
    yearA: gen.int(1998, 2022),
    yearGap: gen.int(1, 5),
    yiHead: gen.int(1, 9),
    qianWan: gen.int(1, 9),
    wanHead: gen.int(1, 9),
    qianTail: gen.int(1, 9),
    chengBase: gen.int(1, 8),
  });

  let iter = 0;
  await assertPropertyAsync(scanGen, async (tc) => {
    iter += 1;
    const runDir = path.join(tmp, `scan-${iter}`);
    fs.mkdirSync(runDir, { recursive: true });

    const yearB = tc.yearA + tc.yearGap;
    const cjkYiExpr = `${CJK_DIGIT[tc.yiHead]}亿${CJK_DIGIT[tc.qianWan]}千万`;
    const cjkYiVal = tc.yiHead * 1e8 + tc.qianWan * 1e7;
    const cjkWanExpr = `${CJK_DIGIT[tc.wanHead]}万${CJK_DIGIT[tc.qianTail]}千`;
    const cjkWanVal = tc.wanHead * 1e4 + tc.qianTail * 1e3;
    const cjkChengExpr = `${CJK_DIGIT[tc.chengBase]}成半`;
    const cjkChengPct = tc.chengBase * 10 + 5;

    // Direct parser arithmetic invariance for compound Chinese numerals
    assert.equal(parseCjkNumberValue(cjkYiExpr)?.numVal, cjkYiVal, `parseCjkNumberValue(${cjkYiExpr})`);
    assert.equal(parseCjkNumberValue(cjkWanExpr)?.numVal, cjkWanVal, `parseCjkNumberValue(${cjkWanExpr})`);
    assert.equal(parseCjkNumberValue(cjkChengExpr)?.numVal, cjkChengPct, `parseCjkNumberValue(${cjkChengExpr})`);

    // Source has +signedMag% (positive!), matching realNum, matching years, plus a verified_analysis artifact
    // carrying exact Arabic equivalents for the compound Chinese numerals (testing numeric equivalence matching).
    const sourceText = `原始指标：销量 ${tc.realNum} 件，同比变动 +${tc.signedMag}%，覆盖 ${tc.yearA} 与 ${yearB} 年度。\n`;
    const srcPath = path.join(runDir, 'source.md');
    fs.writeFileSync(srcPath, sourceText, 'utf8');
    const resultsJson = JSON.stringify({
      results: {
        m_yi: { value: cjkYiVal, unit: '元' },
        m_wan: { value: cjkWanVal, unit: '家' },
        m_cheng: { value: cjkChengPct, unit: '%' },
      },
    }, null, 2);
    const resultsPath = path.join(runDir, 'analysis-results.json');
    fs.writeFileSync(resultsPath, resultsJson, 'utf8');
    const manifestJson = JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      producer: 'property-test',
      analysis_artifacts: [{ role: 'analysis_results', path: 'analysis-results.json', sha256: sha256(Buffer.from(resultsJson, 'utf8')) }],
    }, null, 2);
    const manifestPath = path.join(runDir, 'verified-analysis.json');
    fs.writeFileSync(manifestPath, manifestJson, 'utf8');
    const idx = {
      contract_version: 'source-index/3.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [
        {
          source_id: 'src-raw',
          origin: { path: 'source.md', sha256: sha256(Buffer.from(sourceText, 'utf8')), bytes: Buffer.byteLength(sourceText, 'utf8') },
          kind: 'document',
          provenance: 'source',
          role: '原始底稿',
          audit_layer: { mode: 'source_file', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null },
          coverage: { status: 'full', read_scope: '全文', reason: null, impact_if_incomplete: null, counts: null },
          anchors: [{ kind: 'section', value: '正文' }],
        },
        {
          source_id: 'src-va',
          origin: { path: 'analysis-results.json', sha256: sha256(Buffer.from(resultsJson, 'utf8')), bytes: Buffer.byteLength(resultsJson, 'utf8') },
          kind: 'other',
          provenance: 'verified_derived',
          role: '结构化核验分析产物',
          audit_layer: {
            mode: 'verified_analysis',
            path: 'verified-analysis.json',
            sha256: sha256(Buffer.from(manifestJson, 'utf8')),
            derived_from_sha256: null,
            snapshot_sha256: null,
            method: 'property-test',
            anchor_marks: null,
            derived_from_sources: ['src-raw'],
            analysis_artifacts: [{ role: 'analysis_results', path: 'analysis-results.json', sha256: sha256(Buffer.from(resultsJson, 'utf8')) }],
          },
          coverage: { status: 'full', read_scope: '全量指标', reason: null, impact_if_incomplete: null, counts: null },
          anchors: [{ kind: 'section', value: '指标' }],
        },
      ],
      blind_spots: [],
    };
    idx.index_sha256 = computeIndexSha256(idx);
    const idxPath = path.join(runDir, 'source-index.json');
    fs.writeFileSync(idxPath, JSON.stringify(idx, null, 2), 'utf8');

    // Draft has:
    // - emojis + inline code `codeNum` (must remain masked!) + realNum after emojis
    // - inverted sign -signedMag% (must be captured with minus sign and flagged unmatched against +signedMag%!)
    // - adjacent years "yearA,yearB" (must NOT merge into 8-digit integer!)
    // - compound Chinese numerals matching source (must be captured AND matched against source pool!)
    const draftText = [
      `${tc.emojisBefore.join('')} 调试编号 \`${tc.codeNum}\` ${tc.emojisMid.join('')} 实测销量 ${tc.realNum} 件。`,
      `${tc.emojisBefore[0]} 报告称同比变化 -${tc.signedMag}%（符号翻转检验）。`,
      `跨年区间 ${tc.yearA},${yearB} 期间表现稳定。`,
      `总计约${cjkYiExpr}，渠道触达${cjkWanExpr}，满意度达${cjkChengExpr}。`,
    ].join('\n') + '\n';
    const draftPath = path.join(runDir, 'draft.md');
    fs.writeFileSync(draftPath, draftText, 'utf8');

    const res = await runFactCheck(['surface', draftPath, '--source-index', idxPath]);
    assert.equal(res.status, 0);
    const candidates = res.json.candidates;
    const surfaces = candidates.map((c) => c.surface);
    const unmatchedSurfaces = res.json.unmatched_in_sources.map((u) => u.surface);

    // 1. Emoji UTF-16 alignment: code span stays masked, realNum is extracted cleanly
    assert.equal(surfaces.includes(String(tc.codeNum)), false, `inline code ${tc.codeNum} must stay masked even after surrogate-pair emojis`);
    assert.equal(surfaces.includes(String(tc.realNum)), true, `real number ${tc.realNum} must be extracted after emojis`);

    // 2. Signed negative preserved and NOT falsely matched by +signedMag
    assert.equal(surfaces.includes(`-${tc.signedMag}`), true, `negative sign -${tc.signedMag} must be preserved`);
    assert.equal(unmatchedSurfaces.includes(`-${tc.signedMag}`), true, `-${tc.signedMag}% must be flagged unmatched against +${tc.signedMag}%`);

    // 3. Adjacent years split cleanly (never glued as yearA+yearB)
    assert.equal(surfaces.includes(String(tc.yearA)), true);
    assert.equal(surfaces.includes(String(yearB)), true);
    assert.equal(surfaces.includes(`${tc.yearA},${yearB}`), false, 'adjacent years must never glue into comma-grouped number');

    // 4. Compound Chinese numerals captured and resolved against exact Arabic equivalents in source
    assert.equal(surfaces.includes(cjkYiExpr), true, `must capture ${cjkYiExpr}`);
    assert.equal(surfaces.includes(cjkWanExpr), true, `must capture ${cjkWanExpr}`);
    assert.equal(surfaces.includes(cjkChengExpr), true, `must capture ${cjkChengExpr}`);
    assert.equal(unmatchedSurfaces.includes(cjkYiExpr), false, `${cjkYiExpr} should match ${cjkYiVal} in source`);
    assert.equal(unmatchedSurfaces.includes(cjkWanExpr), false, `${cjkWanExpr} should match ${cjkWanVal} in source`);
    assert.equal(unmatchedSurfaces.includes(cjkChengExpr), false, `${cjkChengExpr} should match ${cjkChengPct}% in source`);
  }, { name: 'surface_emoji_sign_year_cjk', runs: 30 });
});

test('Class 3: derived-calc rounding + relative-error tolerance bounds, forbidden caller tolerance & required reported/recomputed', () => {
  const runVerify = (check) => {
    const errors = [];
    const warnings = [];
    verifyDerivedCheck(
      { check, verdict: 'correct' },
      'suspect[0]',
      {
        strictCheckRequired: true,
        err: (code, message) => errors.push({ code, message }),
        warn: (code, message) => warnings.push({ code, message }),
      },
    );
    return { errors, warnings, codes: errors.map((e) => e.code) };
  };

  // 3a. Exact ops (sum / diff / product): exact passes, any >= 1e-4 perturbation fails
  const exactGen = gen.record({
    op: gen.constantFrom('sum', 'diff', 'product'),
    a: gen.int(-500, 500),
    b: gen.int(-500, 500),
    delta: gen.constantFrom(1, -1, 0.01, -0.01, 0.001),
  });
  assertProperty(exactGen, ({ op, a, b, delta }) => {
    const exact = op === 'sum' ? a + b : op === 'diff' ? a - b : a * b;
    const ok = runVerify({ op, values: [a, b], reported: exact, recomputed: exact, agrees: true });
    assert.deepEqual(ok.codes, [], `exact ${op}(${a},${b})=${exact} must pass`);

    const badRep = runVerify({ op, values: [a, b], reported: exact + delta, recomputed: exact, agrees: true });
    assert.ok(badRep.codes.includes('derived_mismatch'), `perturbed reported for exact ${op} must fail`);

    const badRec = runVerify({ op, values: [a, b], reported: exact, recomputed: exact + delta, agrees: true });
    assert.ok(badRec.codes.includes('derived_recompute_mismatch'), `perturbed recomputed for exact ${op} must fail`);
  }, { name: 'derived_exact_ops', runs: 60 });

  // 3b. Ratio / pct / growth: genuine rounding within <= 5% relative error passes; > 5% relative error ALWAYS fails even if |diff| <= 0.5
  const ratioGen = gen.record({
    op: gen.constantFrom('pct', 'growth', 'ratio'),
    num: gen.int(20, 500),
    den: gen.int(20, 500),
    decimals: gen.constantFrom(0, 1, 2),
    callerTol: gen.float(0.001, 1e6),
  });
  assertProperty(ratioGen, ({ op, num, den, decimals, callerTol }) => {
    const trueVal = op === 'pct'
      ? (num / den) * 100
      : op === 'growth'
        ? ((num - den) / den) * 100
        : (num / den);
    const fmt = (v, d) => (op === 'ratio' ? v.toFixed(d) : `${v.toFixed(d)}%`);
    const roundedNum = Number(trueVal.toFixed(decimals));
    const relErr = Math.abs(trueVal) > 1e-12 ? Math.abs(trueVal - roundedNum) / Math.abs(trueVal) : Math.abs(trueVal - roundedNum);

    if (relErr <= 0.049) {
      const roundedStr = fmt(trueVal, decimals);
      const ok = runVerify({ op, numerator: num, denominator: den, reported: roundedStr, recomputed: fmt(trueVal, 4), agrees: true });
      assert.deepEqual(ok.codes, [], `genuine rounding ${roundedStr} for true=${trueVal} must pass`);
    }

    // Large relative error (> 15%) must ALWAYS fail even when reported as integer
    const inflated = Math.abs(trueVal) < 1 ? trueVal + 0.4 : trueVal * 1.25;
    const bad = runVerify({ op, numerator: num, denominator: den, reported: fmt(inflated, decimals), recomputed: fmt(trueVal, 4), agrees: true });
    assert.ok(bad.codes.includes('derived_mismatch'), `inflated ${inflated} vs true ${trueVal} MUST fail`);

    // Caller-supplied tolerance is ALWAYS forbidden
    const tolRes = runVerify({
      op,
      numerator: num,
      denominator: den,
      reported: fmt(trueVal, 2),
      recomputed: fmt(trueVal, 4),
      tolerance: callerTol,
      agrees: true,
    });
    assert.ok(tolRes.codes.includes('derived_tolerance_forbidden'), 'caller tolerance MUST be forbidden');

    // Missing reported or recomputed ALWAYS fails
    const noRep = runVerify({ op, numerator: num, denominator: den, recomputed: fmt(trueVal, 4), agrees: true });
    assert.ok(noRep.codes.includes('derived_reported_required'));
    const noRec = runVerify({ op, numerator: num, denominator: den, reported: fmt(trueVal, 2), agrees: true });
    assert.ok(noRec.codes.includes('derived_recomputed_required'));
  }, { name: 'derived_rounding_bounds', runs: 60 });

  // 3c. Explicit small-number 100% relative error (0.5 reported as 1) MUST fail
  const smallGen = gen.record({
    den: gen.int(2, 200),
  });
  assertProperty(smallGen, ({ den }) => {
    const halfRatio = runVerify({ op: 'ratio', numerator: den, denominator: den * 2, reported: '1', recomputed: '0.5', agrees: true });
    assert.ok(halfRatio.codes.includes('derived_mismatch'), '0.5 rounded to 1 (100% relative error) MUST be rejected');
  }, { name: 'derived_small_number_relative_cap', runs: 30 });
});

test('Class 4: concurrent async & cross-process file-lock mutual exclusion and linearizability (zero lost updates, zero deadlock)', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-prop-c4-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 4a. Randomized in-process async contention with jitter
  const asyncGen = gen.record({
    workers: gen.int(4, 8),
    delays: gen.array(gen.int(0, 6), { minLength: 8, maxLength: 8 }),
  });
  let iter = 0;
  await assertPropertyAsync(asyncGen, async ({ workers, delays }) => {
    iter += 1;
    const stateFile = path.join(tmp, `async-counter-${iter}.json`);
    fs.writeFileSync(stateFile, JSON.stringify({ count: 0, log: [] }), 'utf8');
    let inFlight = 0;
    let maxInFlight = 0;

    await Promise.all(Array.from({ length: workers }, (_, w) => withFileLock(stateFile, async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const cur = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      await new Promise((r) => setTimeout(r, delays[w % delays.length]));
      cur.count += 1;
      cur.log.push(w);
      fs.writeFileSync(stateFile, JSON.stringify(cur), 'utf8');
      inFlight -= 1;
    }, { timeoutMs: 10_000 })));

    assert.equal(maxInFlight, 1, 'mutual exclusion violated: >1 worker inside critical section');
    const finalDoc = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(finalDoc.count, workers, 'zero lost updates required');
    assert.equal(new Set(finalDoc.log).size, workers, 'every worker must commit exactly once');
    assert.equal(fs.existsSync(`${stateFile}.lock`), false, 'lock directory must be cleaned up');
  }, { name: 'async_lock_linearizability', runs: 15 });

  // 4b. Cross-process concurrency via real spawned Node child processes
  const procGen = gen.record({
    workers: gen.int(4, 6),
  });
  const atomicIoUrl = new URL('../scripts/lib/atomic-io.mjs', import.meta.url).href;
  const workerScript = `
    import fs from 'node:fs';
    import { withFileLock } from ${JSON.stringify(atomicIoUrl)};
    const [target, id] = process.argv.slice(2);
    await withFileLock(target, async () => {
      const cur = JSON.parse(fs.readFileSync(target, 'utf8'));
      await new Promise((r) => setTimeout(r, 2));
      cur.count += 1;
      cur.ids.push(id);
      fs.writeFileSync(target, JSON.stringify(cur), 'utf8');
    }, { timeoutMs: 15000 });
  `;
  const workerFile = path.join(tmp, 'lock-worker.mjs');
  fs.writeFileSync(workerFile, workerScript, 'utf8');

  let pIter = 0;
  await assertPropertyAsync(procGen, async ({ workers }) => {
    pIter += 1;
    const stateFile = path.join(tmp, `proc-counter-${pIter}.json`);
    fs.writeFileSync(stateFile, JSON.stringify({ count: 0, ids: [] }), 'utf8');
    const procs = Array.from({ length: workers }, (_, w) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [workerFile, stateFile, `w-${w}`], { stdio: 'pipe' });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`worker w-${w} exited ${code}: ${stderr}`));
        else resolve();
      });
    }));
    await Promise.all(procs);
    const finalDoc = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(finalDoc.count, workers, 'cross-process lock lost an update');
    assert.equal(new Set(finalDoc.ids).size, workers);
    assert.equal(fs.existsSync(`${stateFile}.lock`), false, 'cross-process lock directory leaked');
  }, { name: 'cross_process_lock_linearizability', runs: 4 });
});

test('Class 5: ESM API (scripts/api.mjs) vs CLI subprocess (scripts/fact-check.mjs) equivalence across randomized valid/invalid payloads', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-prop-c5-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const payloadGen = gen.record({
    scenario: gen.constantFrom(
      'register_valid_source',
      'register_repaired_and_preserve',
      'register_invalid_legacy_provenance',
      'register_missing_role',
      'register_unread_valid',
      'surface_scan',
      'surface_nested_out',
      'unknown_flag',
    ),
    sourceIdSuffix: gen.string({ minLength: 2, maxLength: 8, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
    numVal: gen.int(10, 9999),
    legacyEnum: gen.constantFrom('primary', 'secondary', 'press', 'summary', 'bogus'),
  });

  let iter = 0;
  await assertPropertyAsync(payloadGen, async ({ scenario, sourceIdSuffix, numVal, legacyEnum }) => {
    iter += 1;
    const esmDir = path.join(tmp, `esm-${iter}`);
    const cliDir = path.join(tmp, `cli-${iter}`);
    fs.mkdirSync(esmDir, { recursive: true });
    fs.mkdirSync(cliDir, { recursive: true });

    const setupPair = (dir) => {
      const rawFile = path.join(dir, 'doc.md');
      fs.writeFileSync(rawFile, `# 数据\n样本规模 ${numVal} 条，增长 12%。\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'dirty.csv'), `id,val\n1,${numVal}\nid,val\n2,12\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'clean.csv'), `id,val\n1,${numVal}\n2,12\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'repair.py'), 'print("ok")\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'repair-log.md'), `# Repair\n- fixed ${numVal}\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'norm.jsonl'), `{"record_id":"1","val":${numVal}}\n`, 'utf8');
      return { rawFile, idxPath: path.join(dir, 'source-index.json') };
    };
    const eSetup = setupPair(esmDir);
    const cSetup = setupPair(cliDir);

    const buildArgv = (s) => {
      const sid = `src-${sourceIdSuffix}`;
      if (scenario === 'register_valid_source') {
        return ['ledger', 'register', s.idxPath, '--id', sid, '--path', 'doc.md', '--kind', 'document', '--provenance', 'source', '--role', '原始文档', '--stamp'];
      }
      if (scenario === 'register_invalid_legacy_provenance') {
        return ['ledger', 'register', s.idxPath, '--id', sid, '--path', 'doc.md', '--kind', 'document', '--provenance', legacyEnum, '--role', '测试'];
      }
      if (scenario === 'register_missing_role') {
        return ['ledger', 'register', s.idxPath, '--id', sid, '--path', 'doc.md', '--kind', 'document', '--provenance', 'source'];
      }
      if (scenario === 'register_unread_valid') {
        return ['ledger', 'register', s.idxPath, '--id', sid, '--path', 'missing.pdf', '--kind', 'document', '--coverage', 'unread', '--reason', '未获取', '--impact', '缺附录数据', '--stamp'];
      }
      if (scenario === 'register_repaired_and_preserve') {
        return [
          'ledger', 'register', s.idxPath, '--id', sid, '--path', 'dirty.csv', '--kind', 'workbook',
          '--provenance', 'source', '--role', '修复表', '--mode', 'normalized_table', '--audit-path', 'norm.jsonl',
          '--audit-method', `quanti-normalize | repaired_from: fix-${numVal}`,
          '--analysis-artifacts', JSON.stringify([
            { role: 'repaired_working_file', path: 'clean.csv' },
            { role: 'repair_script', path: 'repair.py' },
            { role: 'repair_log', path: 'repair-log.md' },
          ]),
          '--stamp', '--strict-files',
        ];
      }
      if (scenario === 'surface_nested_out') {
        return ['surface', eSetup.rawFile, '--out', path.join('sub', `out-${sourceIdSuffix}`, 'surface.json')];
      }
      if (scenario === 'surface_scan') {
        // Read-only scan on identical canonical file path so artifact.path & surface_sha256 match byte-for-byte
        return ['surface', eSetup.rawFile];
      }
      return ['ledger', 'validate', s.idxPath, `--bad-${sourceIdSuffix}`];
    };

    // Init ledgers first for ledger register scenarios
    if (scenario.startsWith('register_')) {
      const initE = await runFactCheck(['ledger', 'init', eSetup.idxPath, '--source-root', '.']);
      const initC = spawnSync(process.execPath, [CLI_PATH, 'ledger', 'init', cSetup.idxPath, '--source-root', '.'], { encoding: 'utf8' });
      assert.equal(initE.status, 0);
      assert.equal(initC.status, 0);
    }

    const eArgv = buildArgv(eSetup);
    const cArgv = buildArgv(cSetup);

    const esmRes = await runFactCheck(eArgv, { cwd: esmDir });
    const cliProc = spawnSync(process.execPath, [CLI_PATH, ...cArgv], { encoding: 'utf8', cwd: cliDir });
    const cliRes = {
      status: cliProc.status ?? 1,
      stdout: cliProc.stdout ?? '',
      stderr: cliProc.stderr ?? '',
    };

    const normalizeDirPaths = (str) => str.split(esmDir).join('<DIR>').split(cliDir).join('<DIR>');
    assert.equal(esmRes.status, cliRes.status, `exit status mismatch on ${scenario}`);
    assert.equal(
      normalizeDirPaths(esmRes.stdout),
      normalizeDirPaths(cliRes.stdout),
      `stdout mismatch on ${scenario}`,
    );
    assert.equal(
      normalizeDirPaths(esmRes.stderr),
      normalizeDirPaths(cliRes.stderr),
      `stderr mismatch on ${scenario}`,
    );

    if (fs.existsSync(eSetup.idxPath) && fs.existsSync(cSetup.idxPath)) {
      assert.equal(
        fs.readFileSync(eSetup.idxPath, 'utf8'),
        fs.readFileSync(cSetup.idxPath, 'utf8'),
        `resulting source-index.json bytes mismatch on ${scenario}`,
      );
    }
  }, { name: 'esm_vs_cli_equivalence', runs: 20 });
});
