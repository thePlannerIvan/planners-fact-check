#!/usr/bin/env node
/**
 * Zero-dependency seeded property-based test suite for planners-fact-check.
 *
 * Covers Invariant Classes 1–5 (ADR-0019 / ADR-0004):
 *   1. `surface` (`fact-surface/2.0.0`) canonical SHA-256 tamper detection
 *   2. Surface scanning invariance across UTF-16 Emoji masking, signed negatives, alphanumeric boundary immunity, adjacent years, companion marker masking & symmetric scale normalization
 *   3. Derived-calc exact ops, <10 valid rounding vs wrong-direction/sub-unit distortion, unified % scaling, ^ exponentiation & forbidden caller tolerance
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
import { assertProperty, assertPropertyAsync, checkProperty, gen } from './prop-engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLI_PATH = path.join(ROOT, 'scripts', 'fact-check.mjs');

const sha256 = (bufOrStr) => createHash('sha256').update(bufOrStr).digest('hex');

function makeValidSourceIndex(dir, sourceText, sourceFileName = 'source.md') {
  const srcPath = path.join(dir, sourceFileName);
  fs.writeFileSync(srcPath, sourceText, 'utf8');
  const idx = {
    contract_version: 'source-index/4.0.0',
    source_root: '.',
    index_sha256: null,
    sources: [{
      source_id: 'src-raw',
      origin: {
        path: sourceFileName,
        sha256: sha256(Buffer.from(sourceText, 'utf8')),
        bytes: Buffer.byteLength(sourceText, 'utf8'),
      },
      provenance: 'source',
      audit_layer: {
        mode: 'source_file',
        path: null,
        sha256: null,
        derived_from_sha256: null,
        snapshot_sha256: null,
        method: null,
        anchor_marks: null,
      },
      coverage: { status: 'full', read_scope: '全文', reason: null, impact_if_incomplete: null },
      meta: { kind: 'document', role: '原始测试底稿', anchors: [{ kind: 'section', value: '正文' }] },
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
      'mutate_numbers_scanned',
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
    assert.equal(surfDoc.contract_version, 'fact-surface/2.0.0');
    assert.equal(surfDoc.candidates, undefined);
    assert.ok(surfDoc.unmatched_in_sources.length >= orphanNums.length);

    const auditDoc = {
      contract_version: 'fact-audit/2.0.0',
      artifact: { path: 'draft.md', sha256: sha256(Buffer.from(draftText, 'utf8')) },
      source_index: { path: 'source-index.json', index_sha256: idx.index_sha256, read_at: '2026-12-14T00:00:00Z' },
      surface: {
        path: 'surface.json',
        sha256: surfDoc.surface_sha256,
        unmatched_count: surfDoc.unmatched_in_sources.length,
      },
      checker: 'property-test',
      checked_at: '2026-12-14T00:00:00Z',
      findings: [],
      orphan_notes: surfDoc.unmatched_in_sources.map((u) => ({
        surface_id: u.id,
        surface: u.surface,
        line: u.line,
        category: 'non_factual',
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
      tamperedAudit.orphan_notes = [];
    } else if (mutationKind === 'drop_one_unmatched') {
      tamperedSurf.unmatched_in_sources.pop();
    } else if (mutationKind === 'mutate_unmatched_surface') {
      tamperedSurf.unmatched_in_sources[0].surface = `${tamperedSurf.unmatched_in_sources[0].surface}9`;
    } else if (mutationKind === 'mutate_numbers_scanned') {
      tamperedSurf.counts.numbers_scanned += 1;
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

test('Class 2: surface scanning invariance across UTF-16 Emoji masking, signed negatives, alphanumeric immunity, adjacent years, companion markers & symmetric scale normalization', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-prop-c2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const EMOJIS = ['😀', '🚀', '📊', '🔥', '🧪', '🎯', '💡', '📈'];
  const IDIOMS = ['一成不变', '千万不要', '几万家门店', '百分之百重视'];
  const ALPHANUM_FIXED = ['B2B', '5G', 'Q3', 'P07', 'H1', 'v2', 'SKU01', 'GPT-4', 'COVID-19', 'ISO-9001'];

  const scanGen = gen.record({
    emojisBefore: gen.array(gen.constantFrom(...EMOJIS), { minLength: 1, maxLength: 5 }),
    emojisMid: gen.array(gen.constantFrom(...EMOJIS), { minLength: 1, maxLength: 4 }),
    codeNum: gen.int(40000, 49999),
    realNum: gen.int(50000, 59999),
    signedMag: gen.int(11, 95),
    yearA: gen.int(1998, 2022),
    yearGap: gen.int(1, 5),
    pageMarkerNum: gen.int(201, 299),
    pctBase: gen.int(15, 85),
    pctFrac: gen.int(1, 4),
    wanTenths: gen.int(11, 89),
    yiTenths: gen.int(11, 49),
    driftInt: gen.int(310, 390),
    alphanumId: gen.int(10, 99),
    idiom: gen.constantFrom(...IDIOMS),
    fixedToken: gen.constantFrom(...ALPHANUM_FIXED),
  });

  let iter = 0;
  await assertPropertyAsync(scanGen, async (tc) => {
    iter += 1;
    const runDir = path.join(tmp, `scan-${iter}`);
    fs.mkdirSync(runDir, { recursive: true });

    const yearB = tc.yearA + tc.yearGap;
    const shareDecimal = ((tc.pctBase * 10 + tc.pctFrac) / 1000).toFixed(3); // e.g. 0.654 -> 65% & 65.4%
    const sharePctExact = (tc.pctBase + tc.pctFrac / 10).toFixed(1);
    const wanExact = tc.wanTenths * 1000; // e.g. 12000 <-> 1.2万
    const wanShort = (tc.wanTenths / 10).toFixed(1);
    const yiExact = tc.yiTenths * 10_000_000; // e.g. 150000000 <-> 1.5亿
    const yiShort = (tc.yiTenths / 10).toFixed(1);

    // Ordinary readable sources (source_file + audit_companion) carry unscaled & scaled figures + === PAGE n === marker
    const sourceText = [
      `原始指标：销量 ${tc.realNum} 件，同比变动 +${tc.signedMag}%，覆盖 ${tc.yearA} 与 ${yearB} 年度。`,
      `占比 ${shareDecimal}，客单 ${wanExact} 元，总盘 ${yiShort}亿，基线 ${tc.driftInt} 家。`,
    ].join('\n') + '\n';
    const srcPath = path.join(runDir, 'source.md');
    fs.writeFileSync(srcPath, sourceText, 'utf8');

    const pdfPath = path.join(runDir, 'deck.pdf');
    fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4\x00binary'));
    const companionText = `=== PAGE ${tc.pageMarkerNum} ===\n=== DOCUMENT ===\n附注无额外数字。\n`;
    const companionPath = path.join(runDir, 'deck.txt');
    fs.writeFileSync(companionPath, companionText, 'utf8');

    const idx = {
      contract_version: 'source-index/4.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [
        {
          source_id: 'src-raw',
          origin: { path: 'source.md', sha256: sha256(Buffer.from(sourceText, 'utf8')), bytes: Buffer.byteLength(sourceText, 'utf8') },
          provenance: 'source',
          audit_layer: { mode: 'source_file', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null },
          coverage: { status: 'full', read_scope: '全文', reason: null, impact_if_incomplete: null },
        },
        {
          source_id: 'src-comp',
          origin: { path: 'deck.pdf', sha256: sha256(fs.readFileSync(pdfPath)), bytes: fs.statSync(pdfPath).size },
          provenance: 'source',
          audit_layer: {
            mode: 'audit_companion',
            path: 'deck.txt',
            sha256: sha256(Buffer.from(companionText, 'utf8')),
            derived_from_sha256: sha256(fs.readFileSync(pdfPath)),
            snapshot_sha256: null,
            method: 'pdftotext-layout',
            anchor_marks: '=== PAGE n ===',
          },
          coverage: { status: 'full', read_scope: '全文', reason: null, impact_if_incomplete: null },
        },
      ],
      blind_spots: [],
    };
    idx.index_sha256 = computeIndexSha256(idx);
    const idxPath = path.join(runDir, 'source-index.json');
    fs.writeFileSync(idxPath, JSON.stringify(idx, null, 2), 'utf8');

    const draftText = [
      `${tc.emojisBefore.join('')} 调试编号 \`${tc.codeNum}\` ${tc.emojisMid.join('')} 实测销量 ${tc.realNum} 件。`,
      `${tc.emojisBefore[0]} 报告称同比变化 -${tc.signedMag}%（符号翻转检验）。`,
      `跨年区间 ${tc.yearA},${yearB} 与范围 ${tc.yearA}-${yearB} 期间表现稳定。`,
      `标识 ${tc.fixedToken}、SKU${tc.alphanumId}、ISO-${tc.alphanumId} 与习惯用语${tc.idiom}不应产生孤儿。`,
      `对称归一：占比 ${tc.pctBase}%（精确 ${sharePctExact}%），客单 ${wanShort}万，总盘 ${yiExact.toLocaleString('en-US')} 元。`,
      `必须拦下：页码幻觉 ${tc.pageMarkerNum}，整数漂移 ${tc.driftInt + 1}。`,
    ].join('\n') + '\n';
    const draftPath = path.join(runDir, 'draft.md');
    fs.writeFileSync(draftPath, draftText, 'utf8');

    const standalone = await runFactCheck(['surface', draftPath]);
    assert.equal(standalone.status, 0);
    assert.equal(standalone.json.contract_version, 'fact-surface/2.0.0');
    assert.equal(standalone.json.candidates, undefined);
    const surfaces = standalone.json.numbers.map((n) => n.surface);

    const res = await runFactCheck(['surface', draftPath, '--source-index', idxPath]);
    assert.equal(res.status, 0);
    assert.equal(res.json.contract_version, 'fact-surface/2.0.0');
    const unmatchedSurfaces = res.json.unmatched_in_sources.map((u) => u.surface);

    // 1. Emoji UTF-16 alignment: code span stays masked, realNum is extracted cleanly
    assert.equal(surfaces.includes(String(tc.codeNum)), false, `inline code ${tc.codeNum} must stay masked after emojis`);
    assert.equal(surfaces.includes(String(tc.realNum)), true, `real number ${tc.realNum} must be extracted after emojis`);

    // 2. Signed negative preserved and NOT falsely matched by +signedMag
    assert.equal(surfaces.includes(`-${tc.signedMag}`), true, `negative sign -${tc.signedMag} must be preserved`);
    assert.equal(unmatchedSurfaces.includes(`-${tc.signedMag}`), true, `-${tc.signedMag}% must be flagged unmatched against +${tc.signedMag}%`);

    // 3. Adjacent years & range split cleanly
    assert.equal(surfaces.includes(String(tc.yearA)), true);
    assert.equal(surfaces.includes(String(yearB)), true);
    assert.equal(surfaces.includes(`${tc.yearA},${yearB}`), false, 'adjacent years must never glue');
    assert.equal(surfaces.includes(`-${yearB}`), false, 'range endpoint must stay positive');

    // 4. Alphanumeric boundary & Chinese idiom immunity (line 4 produces zero numbers)
    const line4Nums = standalone.json.numbers.filter((n) => n.line === 4);
    assert.deepEqual(line4Nums, [], `alphanumeric identifiers & idioms must not leak: ${JSON.stringify(line4Nums)}`);

    // 5. Symmetric scale & rounding normalization on ordinary source_file (line 5 produces zero orphans)
    const line5Orphans = res.json.unmatched_in_sources.filter((u) => u.line === 5);
    assert.deepEqual(line5Orphans, [], `ordinary source symmetric normalization failed: ${JSON.stringify(line5Orphans)}`);

    // 6. Companion page-marker stripping & integer drift rejection (line 6 catches both)
    assert.equal(unmatchedSurfaces.includes(String(tc.pageMarkerNum)), true, `=== PAGE ${tc.pageMarkerNum} === must NOT mask fabricated ${tc.pageMarkerNum}`);
    assert.equal(unmatchedSurfaces.includes(String(tc.driftInt + 1)), true, `integer drift ${tc.driftInt} -> ${tc.driftInt + 1} must be flagged`);
  }, { name: 'surface_v2_invariants', runs: 30 });
});

test('Class 3: derived-calc exact ops, <10 valid rounding vs wrong-direction/sub-unit distortion, unified % scaling, ^ exponentiation & forbidden tolerance', () => {
  const runVerify = (check) => {
    const errors = [];
    const warnings = [];
    verifyDerivedCheck(
      { surface_id: 'u1', surface: 'test', line: 1, category: 'derived', check },
      'orphan_notes[0](u1)',
      {
        mode: 'orphan',
        strictCheckRequired: true,
        err: (code, message) => errors.push({ code, message }),
        warn: (code, message) => warnings.push({ code, message }),
      },
    );
    return { errors, warnings, codes: errors.map((e) => e.code) };
  };

  // 3a. Exact ops (sum / diff / product): exact passes without recomputed/agrees, any >= 1e-3 perturbation fails
  const exactGen = gen.record({
    op: gen.constantFrom('sum', 'diff', 'product'),
    a: gen.int(-500, 500),
    b: gen.int(-500, 500),
    delta: gen.constantFrom(1, -1, 0.01, -0.01, 0.001),
  });
  assertProperty(exactGen, ({ op, a, b, delta }) => {
    const exact = op === 'sum' ? a + b : op === 'diff' ? a - b : a * b;
    const ok = runVerify({ op, values: [a, b], reported: exact });
    assert.deepEqual(ok.codes, [], `exact ${op}(${a},${b})=${exact} must pass without recomputed/agrees`);

    const badRep = runVerify({ op, values: [a, b], reported: exact + delta });
    assert.ok(badRep.codes.includes('derived_mismatch'), `perturbed reported for exact ${op} must fail`);
  }, { name: 'derived_exact_ops', runs: 60 });

  // 3b. Ratio / pct / growth & equivalent formula: true half-ULP + leading-digit floor, unified % scaling, forbidden tolerance
  const ratioGen = gen.record({
    op: gen.constantFrom('pct', 'growth', 'ratio'),
    num: gen.int(20, 500),
    den: gen.int(20, 500),
    decimals: gen.constantFrom(0, 1, 2),
    callerTol: gen.float(0.001, 1e6),
  });
  assertProperty(ratioGen, ({ op, num, den, decimals, callerTol }) => {
    const mathVal = op === 'pct'
      ? num / den
      : op === 'growth'
        ? (num - den) / den
        : num / den;
    const dispVal = op === 'ratio' ? mathVal : mathVal * 100;
    const fmt = (v, d) => (op === 'ratio' ? v.toFixed(d) : `${v.toFixed(d)}%`);
    const ulpOnDisp = 10 ** (-decimals);
    const roundedStr = fmt(dispVal, decimals);
    const equivFormula = op === 'growth' ? `(${num} - ${den}) / ${den}` : `${num} / ${den}`;

    if (Math.abs(dispVal) >= ulpOnDisp || Math.abs(dispVal - Number(dispVal.toFixed(decimals))) <= 1e-9) {
      const okOp = runVerify({ op, numerator: num, denominator: den, reported: roundedStr });
      assert.deepEqual(okOp.codes, [], `genuine rounding ${roundedStr} for ${op}(${num},${den})=${dispVal} must pass`);
      const okFormula = runVerify({ formula: equivFormula, reported: roundedStr });
      assert.deepEqual(okFormula.codes, [], `formula ${equivFormula} -> ${roundedStr} must match op=${op} identically`);
    }

    // Wrong-direction / off-by-1 ULP rounding MUST ALWAYS fail
    const roundedNum = Number(dispVal.toFixed(decimals));
    const wrongDir = roundedNum >= dispVal
      ? roundedNum + ulpOnDisp
      : roundedNum - ulpOnDisp;
    const bad = runVerify({ op, numerator: num, denominator: den, reported: fmt(wrongDir, decimals) });
    assert.ok(bad.codes.includes('derived_mismatch'), `off-by-ULP ${wrongDir} vs ${dispVal} MUST fail`);

    // Caller-supplied tolerance is ALWAYS forbidden
    const tolRes = runVerify({
      op,
      numerator: num,
      denominator: den,
      reported: fmt(dispVal, 2),
      tolerance: callerTol,
    });
    assert.ok(tolRes.codes.includes('derived_tolerance_forbidden'), 'caller tolerance MUST be forbidden');

    // Missing reported ALWAYS fails
    const noRep = runVerify({ op, numerator: num, denominator: den });
    assert.ok(noRep.codes.includes('derived_reported_required'));
  }, { name: 'derived_rounding_bounds', runs: 60 });

  // 3c. < 10% nearest-unit rounding passes; wrong-direction & sub-unit distortion (0.5 -> 1, 0.5% -> 1%) fail
  const smallPctGen = gen.record({
    intPct: gen.int(1, 9),
    tenths: gen.int(1, 4),
    den: gen.int(2, 200),
  });
  assertProperty(smallPctGen, ({ intPct, tenths, den }) => {
    const num = intPct * 10 + tenths; // e.g. 74 / 1000 = 7.4%
    const okOp = runVerify({ op: 'pct', numerator: num, denominator: 1000, reported: `${intPct}%` });
    assert.deepEqual(okOp.codes, [], `${num}/1000 -> ${intPct}% must pass`);
    const okFormula = runVerify({ formula: `${num} / 1000`, reported: `${intPct}%` });
    assert.deepEqual(okFormula.codes, [], `formula ${num}/1000 -> ${intPct}% must pass`);

    const badDir = runVerify({ op: 'pct', numerator: num, denominator: 1000, reported: `${intPct + 1}%` });
    assert.ok(badDir.codes.includes('derived_mismatch'), `${num}/1000 -> ${intPct + 1}% wrong-direction MUST fail`);

    const halfRatio = runVerify({ op: 'ratio', numerator: den, denominator: den * 2, reported: '1' });
    assert.ok(halfRatio.codes.includes('derived_mismatch'), '0.5 -> 1 sub-unit distortion MUST fail');
    const halfPct = runVerify({ op: 'pct', numerator: den, denominator: den * 200, reported: '1%' });
    assert.ok(halfPct.codes.includes('derived_mismatch'), '0.5% -> 1% sub-unit distortion MUST fail');
  }, { name: 'derived_small_pct_and_subunit', runs: 40 });

  // 3d. Exponentiation (^) CAGR & compounding deterministic verification
  const cagrGen = gen.record({
    start: gen.int(50, 500),
    endMultTenths: gen.int(12, 45),
    years: gen.int(2, 6),
    ratePct: gen.int(3, 25),
  });
  assertProperty(cagrGen, ({ start, endMultTenths, years, ratePct }) => {
    const end = Math.round(start * (endMultTenths / 10));
    const cagr = ((end / start) ** (1 / years)) - 1;
    const cagrStr = `${(cagr * 100).toFixed(1)}%`;
    const okCagr = runVerify({ formula: `(${end} / ${start}) ^ (1 / ${years}) - 1`, reported: cagrStr });
    assert.deepEqual(okCagr.codes, [], `CAGR (${end}/${start})^(1/${years})-1 -> ${cagrStr} must pass`);

    const compounded = start * ((1 + ratePct / 100) ** years);
    const compStr = compounded.toFixed(1);
    const okComp = runVerify({ formula: `${start} * (1 + ${ratePct}%) ^ ${years}`, reported: compStr });
    assert.deepEqual(okComp.codes, [], `compounding ${start}*(1+${ratePct}%)^${years} -> ${compStr} must pass`);
  }, { name: 'derived_exponentiation_cagr', runs: 40 });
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

test('Class 5: ESM API (scripts/api.mjs) vs CLI subprocess (scripts/fact-check.mjs) equivalence across randomized v4.0 valid/invalid payloads', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-prop-c5-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const payloadGen = gen.record({
    scenario: gen.constantFrom(
      'register_valid_flat',
      'register_json_artifacts_and_meta',
      'register_json_replaces',
      'register_invalid_legacy_provenance',
      'register_invalid_legacy_dialect',
      'register_unread_valid',
      'remove_valid_entry',
      'surface_scan',
      'surface_nested_out',
      'audit_init_scaffold',
      'gate_v2_derived',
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
      fs.writeFileSync(path.join(dir, 'check.log'), `# Log\n- checked ${numVal}\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'norm.jsonl'), `{"record_id":"1","val":${numVal}}\n`, 'utf8');
      return { rawFile, idxPath: path.join(dir, 'source-index.json') };
    };
    const eSetup = setupPair(esmDir);
    const cSetup = setupPair(cliDir);

    const sid = `src-${sourceIdSuffix}`;
    let stdinPayload;
    const buildArgv = (s) => {
      if (scenario === 'register_valid_flat') {
        return ['ledger', 'register', s.idxPath, '--id', sid, '--path', 'doc.md', '--provenance', 'source', '--stamp'];
      }
      if (scenario === 'register_invalid_legacy_provenance') {
        return ['ledger', 'register', s.idxPath, '--id', sid, '--path', 'doc.md', '--provenance', legacyEnum];
      }
      if (scenario === 'register_invalid_legacy_dialect') {
        stdinPayload = JSON.stringify({ id: sid, path: 'doc.md', kind: 'document', role: '旧方言', provenance: 'source' });
        return ['ledger', 'register', s.idxPath, '--json-stdin'];
      }
      if (scenario === 'register_unread_valid') {
        return ['ledger', 'register', s.idxPath, '--id', sid, '--path', 'missing.pdf', '--coverage', 'unread', '--reason', '未获取', '--impact', '缺附录数据', '--stamp'];
      }
      if (scenario === 'register_json_artifacts_and_meta') {
        stdinPayload = JSON.stringify({
          source_id: sid,
          origin: { path: 'dirty.csv' },
          provenance: 'source',
          audit_layer: {
            mode: 'normalized_table',
            path: 'norm.jsonl',
            method: `custom-norm/v4-${numVal}`,
            artifacts: [
              { path: 'clean.csv', role: 'working_copy' },
              { path: 'check.log', non_empty: true, role: 'log' },
            ],
          },
          meta: { kind: 'workbook', role: '通用关联产物测试', seq: numVal },
        });
        return ['ledger', 'register', s.idxPath, '--json-stdin', '--stamp', '--strict-files'];
      }
      if (scenario === 'register_json_replaces') {
        stdinPayload = JSON.stringify({
          source_id: `${sid}-new`,
          origin: { path: 'doc.md' },
          provenance: 'source',
          replaces: ['src-seed'],
        });
        return ['ledger', 'register', s.idxPath, '--json-stdin', '--stamp'];
      }
      if (scenario === 'remove_valid_entry') {
        return ['ledger', 'remove', s.idxPath, '--id', 'src-seed'];
      }
      if (scenario === 'surface_nested_out') {
        return ['surface', s.rawFile, '--out', path.join('sub', `out-${sourceIdSuffix}`, 'surface.json')];
      }
      if (scenario === 'surface_scan') {
        return ['surface', s.rawFile];
      }
      if (scenario === 'audit_init_scaffold') {
        return ['audit', 'init', 'draft.md', '--source-index', 'source-index.json', '--surface', 'surface.json', '--out', 'fact-audit.json', '--checker', `chk-${sourceIdSuffix}`];
      }
      if (scenario === 'gate_v2_derived') {
        return ['gate', 'fact-audit.json'];
      }
      return ['ledger', 'validate', s.idxPath, `--bad-${sourceIdSuffix}`];
    };

    if (scenario.startsWith('register_') || scenario === 'remove_valid_entry' || scenario === 'audit_init_scaffold' || scenario === 'gate_v2_derived') {
      const initE = await runFactCheck(['ledger', 'init', eSetup.idxPath, '--source-root', '.']);
      const initC = spawnSync(process.execPath, [CLI_PATH, 'ledger', 'init', cSetup.idxPath, '--source-root', '.'], { encoding: 'utf8' });
      assert.equal(initE.status, 0);
      assert.equal(initC.status, 0);
      if (scenario === 'register_json_replaces' || scenario === 'remove_valid_entry') {
        assert.equal((await runFactCheck(['ledger', 'register', eSetup.idxPath, '--id', 'src-seed', '--path', 'doc.md', '--provenance', 'source'])).status, 0);
        assert.equal(spawnSync(process.execPath, [CLI_PATH, 'ledger', 'register', cSetup.idxPath, '--id', 'src-seed', '--path', 'doc.md', '--provenance', 'source'], { encoding: 'utf8' }).status, 0);
      }
      if (scenario === 'audit_init_scaffold' || scenario === 'gate_v2_derived') {
        const draftText = `样本规模 ${numVal} 条，增长 12%，复购 7%，目标 ${numVal + 5}。\n`;
        for (const [d, s] of [[esmDir, eSetup], [cliDir, cSetup]]) {
          fs.writeFileSync(path.join(d, 'draft.md'), draftText, 'utf8');
          assert.equal((await runFactCheck(['ledger', 'register', s.idxPath, '--id', 'src-doc', '--path', 'doc.md', '--provenance', 'source', '--stamp'])).status, 0);
          const sf = await runFactCheck(['surface', 'draft.md', '--source-index', 'source-index.json', '--out', 'surface.json'], { cwd: d });
          assert.equal(sf.status, 0);
          if (scenario === 'gate_v2_derived') {
            const initA = await runFactCheck(['audit', 'init', 'draft.md', '--source-index', 'source-index.json', '--surface', 'surface.json', '--out', 'fact-audit.json'], { cwd: d });
            assert.equal(initA.status, 0);
            const aud = JSON.parse(fs.readFileSync(path.join(d, 'fact-audit.json'), 'utf8'));
            aud.orphan_notes = aud.orphan_notes.map((n) => (
              n.surface === '7'
                ? { ...n, category: 'derived', check: { op: 'pct', numerator: 74, denominator: 1000, reported: '7%' }, note: '74/1000=7.4%→7%' }
                : { ...n, category: 'planned', note: '方案目标值' }
            ));
            fs.writeFileSync(path.join(d, 'fact-audit.json'), JSON.stringify(aud, null, 2) + '\n', 'utf8');
          }
        }
      }
    }

    const eArgv = buildArgv(eSetup);
    const cArgv = buildArgv(cSetup);

    const esmRes = await runFactCheck(eArgv, { cwd: esmDir, ...(stdinPayload !== undefined ? { stdin: stdinPayload } : {}) });
    const cliProc = spawnSync(process.execPath, [CLI_PATH, ...cArgv], {
      encoding: 'utf8',
      cwd: cliDir,
      ...(stdinPayload !== undefined ? { input: stdinPayload } : {}),
    });
    const cliRes = {
      status: cliProc.status ?? 1,
      stdout: cliProc.stdout ?? '',
      stderr: cliProc.stderr ?? '',
    };

    const normalizeDirPaths = (str) => {
      let out = str.split(esmDir).join('<DIR>').split(cliDir).join('<DIR>');
      if (scenario === 'surface_scan' || scenario === 'surface_nested_out' || scenario === 'audit_init_scaffold') {
        out = out.replace(/("surface_sha256":\s*")[a-f0-9]{64}(")/g, '$1<SURFACE_SHA>$2');
      }
      return out;
    };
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
  }, { name: 'esm_vs_cli_equivalence', runs: 25 });
});
