import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFactCheck as runFactCheckApi } from '../scripts/api.mjs';
import { withFileLock, withFileLockSync } from '../scripts/lib/atomic-io.mjs';
import { verifyDerivedCheck } from '../scripts/lib/derived-calc.mjs';
import { computeIndexSha256 } from '../scripts/lib/json-hash.mjs';
import { computeProvenanceCeiling, validateSourceIndexDoc } from '../scripts/lib/source-index-core.mjs';
import { parseCjkNumberValue } from '../scripts/lib/surface-core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ATOMIC_IO_URL = new URL('../scripts/lib/atomic-io.mjs', import.meta.url).href;

async function runFactCheck(args, { input } = {}) {
  const r = await runFactCheckApi(args, {
    ...(input !== undefined ? { stdin: input } : {}),
  });
  return { code: r.status, out: r.json, stdout: r.stdout, stderr: r.stderr };
}

function runChild(scriptPath) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [scriptPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

test('Slice 1: withFileLock does not deadlock concurrent async callers in the same process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-lock-async-'));
  try {
    const target = join(dir, 'counter.json');
    writeFileSync(target, JSON.stringify({ count: 0 }), 'utf8');
    let activeInCritical = 0;
    let maxOverlap = 0;

    const workers = Array.from({ length: 6 }, (_, idx) =>
      withFileLock(
        target,
        async () => {
          activeInCritical += 1;
          maxOverlap = Math.max(maxOverlap, activeInCritical);
          const cur = JSON.parse(readFileSync(target, 'utf8'));
          // Async yield while holding lock: Atomics.wait would deadlock the event loop here!
          await new Promise((r) => setTimeout(r, 15 + (idx % 3) * 5));
          writeFileSync(target, JSON.stringify({ count: cur.count + 1 }), 'utf8');
          activeInCritical -= 1;
          return cur.count + 1;
        },
        { timeoutMs: 2500 },
      ),
    );

    const results = await Promise.all(workers);
    const finalDoc = JSON.parse(readFileSync(target, 'utf8'));
    assert.equal(finalDoc.count, 6, 'all 6 in-process async increments must persist without lost updates');
    assert.equal(maxOverlap, 1, 'critical section must enforce strict mutual exclusion');
    assert.deepEqual([...results].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
    const leftovers = readdirSync(dir).filter((f) => f.includes('.lock'));
    assert.deepEqual(leftovers, [], `no leftover lock/staging dirs expected, found ${JSON.stringify(leftovers)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 1: stale-lock reclamation across 8 racing processes never steals a fresh lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-lock-stale-race-'));
  try {
    const target = join(dir, 'shared.json');
    const lockDir = `${target}.lock`;
    writeFileSync(target, JSON.stringify({ count: 0, log: [] }), 'utf8');
    // Seed a stale lock belonging to a dead PID
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, 'owner.json'),
      JSON.stringify({ pid: 999999, created_at: Date.now() - 120_000, nonce: 'deadbeef' }),
      'utf8',
    );

    const workerScript = join(dir, 'worker.mjs');
    writeFileSync(
      workerScript,
      `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { withFileLock } from ${JSON.stringify(ATOMIC_IO_URL)};
      const target = ${JSON.stringify(target)};
      await withFileLock(target, async () => {
        const doc = JSON.parse(readFileSync(target, 'utf8'));
        const enter = Date.now();
        await new Promise((r) => setTimeout(r, 25));
        const exit = Date.now();
        doc.count += 1;
        doc.log.push({ pid: process.pid, enter, exit });
        writeFileSync(target, JSON.stringify(doc), 'utf8');
      }, { timeoutMs: 10000 });
      `,
      'utf8',
    );

    const children = await Promise.all(Array.from({ length: 8 }, () => runChild(workerScript)));
    for (const c of children) {
      assert.equal(c.code, 0, `worker failed: stderr=${c.stderr}`);
    }
    const finalDoc = JSON.parse(readFileSync(target, 'utf8'));
    assert.equal(finalDoc.count, 8, `expected 8 serialized increments, got ${finalDoc.count}`);
    assert.equal(finalDoc.log.length, 8);
    // Verify no intervals overlapped (strict serialization)
    const sorted = [...finalDoc.log].sort((a, b) => a.enter - b.enter);
    for (let i = 1; i < sorted.length; i += 1) {
      assert.ok(
        sorted[i].enter >= sorted[i - 1].exit,
        `lock overlap detected between ${JSON.stringify(sorted[i - 1])} and ${JSON.stringify(sorted[i])}`,
      );
    }
    assert.equal(existsSync(lockDir), false, 'lock directory must be cleaned up');
    const leftovers = readdirSync(dir).filter((f) => f.includes('.lock'));
    assert.deepEqual(leftovers, [], `no leftover lock/reclaim/staging dirs expected, found ${JSON.stringify(leftovers)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 1: withFileLockSync refuses same-process async lock re-entry and orphan dir waits for staleOrphanMs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-lock-edge-'));
  try {
    const target = join(dir, 'doc.json');
    writeFileSync(target, '{}', 'utf8');

    await withFileLock(target, async () => {
      assert.throws(
        () => withFileLockSync(target, () => 'should-fail', { timeoutMs: 200 }),
        /异步写锁已占用/,
      );
    });

    // Fresh empty orphan lock dir must wait staleOrphanMs before reclamation
    const lockDir = `${target}.lock`;
    mkdirSync(lockDir);
    const start = Date.now();
    const val = await withFileLock(target, async () => 'reclaimed', { timeoutMs: 2000, staleOrphanMs: 80 });
    const elapsed = Date.now() - start;
    assert.equal(val, 'reclaimed');
    assert.ok(elapsed >= 70, `expected wait >= 70ms for fresh orphan lock, got ${elapsed}ms`);
    assert.equal(existsSync(lockDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 2: surface scanner preserves exact UTF-16 mask offsets when lines contain Emoji surrogate pairs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-surf-emoji-'));
  try {
    const md = join(dir, 'emoji.md');
    writeFileSync(
      md,
      '🔥🎉🚀👨‍👩‍👧‍👦 重点 `code_1111` 8888 元 <!-- note 9999 --> [链接](https://example.com/2025.pdf) 7777 台。\n',
      'utf8',
    );
    const res = await runFactCheck(['surface', md]);
    assert.equal(res.code, 0, res.stderr);
    const surfaces = (res.out?.candidates || []).map((c) => c.surface);
    assert.ok(surfaces.includes('8888'), `expected 8888 intact, got ${JSON.stringify(surfaces)}`);
    assert.ok(surfaces.includes('7777'), `expected 7777 intact, got ${JSON.stringify(surfaces)}`);
    assert.ok(!surfaces.includes('1111'), `inline code 1111 leaked: ${JSON.stringify(surfaces)}`);
    assert.ok(!surfaces.includes('9999'), `html comment 9999 leaked: ${JSON.stringify(surfaces)}`);
    assert.ok(!surfaces.includes('2025'), `link url 2025 leaked: ${JSON.stringify(surfaces)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 2: surface scanner preserves leading minus signs and catches sign flips (+15% vs -15%) without corrupting dates/ranges', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-surf-neg-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'src.md'), '同比增速 +15%，毛利率下降 -3.5%，用户增长 22.5%。\n', 'utf8');
    const idxPath = join(dir, 'source-index.json');
    writeFileSync(idxPath, JSON.stringify({
      contract_version: 'source-index/3.0.0',
      source_root: 'raw',
      index_sha256: null,
      sources: [{
        source_id: 'src-1',
        origin: { path: 'src.md', sha256: null },
        kind: 'document',
        role: '数据源',
        provenance: 'source',
        audit_layer: { mode: 'source_file' },
        coverage: { status: 'full' },
      }],
      blind_spots: [],
    }), 'utf8');

    const md = join(dir, 'draft.md');
    writeFileSync(
      md,
      [
        '同比增速 -15%，毛利率变化 −3.5%，用户增速 −22.5%。',
        '日期 2024-05-12，第 6-20 页，区间 15%-20%，图 fig-03。',
        '- 15% 列表项不应变负。',
      ].join('\n') + '\n',
      'utf8',
    );

    const res = await runFactCheck(['surface', md, '--source-index', idxPath]);
    assert.equal(res.code, 0, res.stderr);
    const cands = (res.out?.candidates || []).map((c) => c.surface);
    const orphans = (res.out?.unmatched_in_sources || []).map((u) => u.surface);

    assert.ok(cands.includes('-15'), `expected -15 in candidates: ${JSON.stringify(cands)}`);
    assert.ok(orphans.includes('-15'), `sign flip +15% -> -15% MUST be caught as orphan: ${JSON.stringify(orphans)}`);
    assert.ok(
      orphans.includes('−22.5') || orphans.includes('-22.5'),
      `sign flip +22.5% -> −22.5% MUST be caught as orphan: ${JSON.stringify(orphans)}`,
    );
    assert.ok(
      !orphans.includes('−3.5') && !orphans.includes('-3.5'),
      `matched negative −3.5 <-> -3.5 should NOT be orphan: ${JSON.stringify(orphans)}`,
    );
    for (const bogus of ['-05', '-12', '-20', '-03']) {
      assert.ok(!cands.includes(bogus), `hyphenated token wrongly captured as negative ${bogus}: ${JSON.stringify(cands)}`);
    }
    const line3 = (res.out?.candidates || []).filter((c) => c.location.line === 3).map((c) => c.surface);
    assert.ok(line3.includes('15') && !line3.includes('-15'), `bullet "- 15%" must stay positive 15: ${JSON.stringify(line3)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 2: surface scanner only groups exact 3-digit thousand separators and splits 2024,2025', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-surf-comma-'));
  try {
    const md = join(dir, 'commas.md');
    writeFileSync(
      md,
      '2024,2025 年对比；样本 202,2025 与 10,20,30；总额 1,200 元与 1,188,000.50 元。\n',
      'utf8',
    );
    const res = await runFactCheck(['surface', md]);
    assert.equal(res.code, 0, res.stderr);
    const surfaces = (res.out?.candidates || []).map((c) => c.surface);
    for (const expected of ['2024', '2025', '202', '10', '20', '30', '1,200', '1,188,000.50']) {
      assert.ok(surfaces.includes(expected), `missing ${expected} in ${JSON.stringify(surfaces)}`);
    }
    for (const bad of ['2024,2025', '202,202', '10,20,30']) {
      assert.ok(!surfaces.includes(bad), `wrongly concatenated ${bad} in ${JSON.stringify(surfaces)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 2: parseCjkNumberValue & surface accurately scan and parse compound Chinese numbers', async () => {
  const cases = [
    ['三亿五千万', 350_000_000, 'none'],
    ['一万五千', 15_000, 'none'],
    ['两百五十万', 2_500_000, 'none'],
    ['一成半', 15, 'pct'],
    ['三成五', 35, 'pct'],
    ['半成', 5, 'pct'],
    ['三亿零五百万', 305_000_000, 'none'],
    ['十万零五百', 100_500, 'none'],
    ['一万零五', 10_005, 'none'],
    ['三点五亿', 350_000_000, 'none'],
    ['两倍半', 2.5, 'none'],
  ];
  for (const [literal, expVal, expUnit] of cases) {
    const parsed = parseCjkNumberValue(literal);
    assert.ok(parsed, `parseCjkNumberValue(${JSON.stringify(literal)}) returned null`);
    assert.equal(parsed.unit, expUnit, `${literal}: expected unit ${expUnit}, got ${parsed.unit}`);
    assert.ok(Math.abs(parsed.numVal - expVal) <= 1e-6, `${literal}: expected ${expVal}, got ${parsed.numVal}`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'fc-surf-cjk-'));
  try {
    writeFileSync(
      join(dir, 'results.json'),
      JSON.stringify({ values: [350_000_000, 15_000, 2_500_000, 0.15, 0.35, 0.05] }),
      'utf8',
    );
    const idxPath = join(dir, 'source-index.json');
    writeFileSync(idxPath, JSON.stringify({
      contract_version: 'source-index/3.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [{
        source_id: 'va-1',
        origin: { path: 'results.json', sha256: null },
        kind: 'document',
        role: '分析结果',
        provenance: 'verified_derived',
        audit_layer: { mode: 'verified_analysis', analysis_artifacts: ['results.json'], derived_from_sources: ['raw-1'] },
        coverage: { status: 'full' },
      }],
      blind_spots: [],
    }), 'utf8');

    const md = join(dir, 'cjk.md');
    writeFileSync(
      md,
      '大盘三亿五千万，单店一万五千，会员两百五十万，复购占一成半，转化三成五，流失半成；另有四成五无来源，五万二季度再复盘。\n',
      'utf8',
    );
    const res = await runFactCheck(['surface', md, '--source-index', idxPath]);
    assert.equal(res.code, 0, res.stderr);
    const cands = (res.out?.candidates || []).map((c) => c.surface);
    const orphans = (res.out?.unmatched_in_sources || []).map((u) => u.surface);

    for (const tok of ['三亿五千万', '一万五千', '两百五十万', '一成半', '三成五', '半成', '四成五', '五万']) {
      assert.ok(cands.includes(tok), `expected CJK candidate ${tok}, got ${JSON.stringify(cands)}`);
    }
    assert.ok(!cands.includes('五万二'), `must not swallow 二 from 二季度: ${JSON.stringify(cands)}`);
    for (const matched of ['三亿五千万', '一万五千', '两百五十万', '一成半', '三成五', '半成']) {
      assert.ok(!orphans.includes(matched), `verified compound CJK ${matched} should match pool: orphans=${JSON.stringify(orphans)}`);
    }
    assert.ok(orphans.includes('四成五'), `unverified 四成五 must remain orphan: ${JSON.stringify(orphans)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runDerivedDirect(check, { verdict = 'correct', strictCheckRequired = true } = {}) {
  const errors = [];
  const warnings = [];
  verifyDerivedCheck(
    { id: 's1', surface: 'test', kind: 'miscalc', class: 'derived', verdict, check },
    'suspects[0](s1)',
    {
      strictCheckRequired,
      err: (code, message) => errors.push({ code, message }),
      warn: (code, message) => warnings.push({ code, message }),
    },
  );
  return { errors, warnings, codes: errors.map((e) => e.code) };
}

test('Slice 3: derived check requires parseable reported & recomputed and blocks caller-supplied tolerance bypass', async () => {
  // Missing reported
  const noReported = runDerivedDirect({ op: 'pct', numerator: 78, denominator: 120, recomputed: '65%', agrees: true });
  assert.ok(noReported.errors.length > 0, 'omitting reported MUST be a hard error');

  // Missing recomputed
  const noRecomputed = runDerivedDirect({ op: 'pct', numerator: 78, denominator: 120, reported: '65%', agrees: true });
  assert.ok(noRecomputed.errors.length > 0, 'omitting recomputed MUST be a hard error');

  // Null reported / recomputed
  const nullReported = runDerivedDirect({ op: 'pct', numerator: 78, denominator: 120, reported: null, recomputed: '65%', agrees: true });
  assert.ok(nullReported.errors.length > 0, 'null reported MUST be a hard error');

  // Huge caller-supplied tolerance=1000000 bypass MUST be strictly blocked
  const hugeTol = runDerivedDirect({
    op: 'pct',
    numerator: 78,
    denominator: 120,
    reported: '99%',
    recomputed: '99%',
    tolerance: 1000000,
    agrees: true,
  });
  assert.ok(hugeTol.errors.length > 0, 'tolerance=1000000 bypass MUST be rejected');
  assert.ok(
    hugeTol.codes.includes('derived_tolerance_forbidden') || hugeTol.codes.includes('derived_recompute_mismatch'),
    `unexpected error codes: ${JSON.stringify(hugeTol.codes)}`,
  );

  // Even a small caller-supplied tolerance field must be rejected in CLI schema & validator
  const smallTol = runDerivedDirect({
    op: 'ratio',
    numerator: 2,
    denominator: 3,
    reported: '0.67',
    recomputed: '0.67',
    tolerance: 0.01,
    agrees: true,
  });
  assert.ok(smallTol.codes.includes('derived_tolerance_forbidden'), `expected derived_tolerance_forbidden, got ${JSON.stringify(smallTol.codes)}`);
});

test('Slice 3: derived check uses bounded half-ULP + relative error cap across rounding edge cases', async () => {
  // Legitimate rounding PASSES
  assert.deepEqual(
    runDerivedDirect({ op: 'pct', numerator: 999, denominator: 1000, reported: '100%', recomputed: '99.9%', agrees: true }).codes,
    [],
    '99.9% reported as 100% must PASS',
  );
  assert.deepEqual(
    runDerivedDirect({ op: 'ratio', numerator: 2, denominator: 3, reported: '0.67', recomputed: '0.67', agrees: true }).codes,
    [],
    '2/3 reported as 0.67 without tolerance must PASS',
  );
  assert.deepEqual(
    runDerivedDirect({ op: 'pct', numerator: 124, denominator: 1000, reported: '12%', recomputed: '12.4%', agrees: true }).codes,
    [],
    '12.4% reported as 12% must PASS',
  );
  assert.deepEqual(
    runDerivedDirect({ op: 'ratio', numerator: 0, denominator: 100, reported: 0, recomputed: 0, agrees: true }).codes,
    [],
    '0 vs 0 must PASS',
  );
  assert.deepEqual(
    runDerivedDirect({ op: 'sum', values: [10, 20], reported: 30, recomputed: 30, agrees: true }).codes,
    [],
    'exact sum 10+20=30 must PASS',
  );

  // Gross distortions FAIL (relative error cap blocks naive ±0.5 ULP loophole)
  const doubleErr = runDerivedDirect({ op: 'ratio', numerator: 100, denominator: 200, reported: 1, recomputed: 0.5, agrees: true });
  assert.ok(doubleErr.codes.includes('derived_mismatch'), `0.5 reported as 1 (100% rel error) MUST FAIL, got ${JSON.stringify(doubleErr.codes)}`);

  const tinyVsPoint4 = runDerivedDirect({ op: 'ratio', numerator: 1, denominator: 10_000_000, reported: 0.4, recomputed: 0.0000001, agrees: true });
  assert.ok(tinyVsPoint4.codes.includes('derived_mismatch'), `1e-7 reported as 0.4 MUST FAIL, got ${JSON.stringify(tinyVsPoint4.codes)}`);

  const zeroVsPoint4 = runDerivedDirect({ op: 'ratio', numerator: 0, denominator: 100, reported: 0.4, recomputed: 0, agrees: true });
  assert.ok(zeroVsPoint4.codes.includes('derived_mismatch'), `0 reported as 0.4 MUST FAIL, got ${JSON.stringify(zeroVsPoint4.codes)}`);

  const small400Pct = runDerivedDirect({ op: 'ratio', numerator: 1, denominator: 100, reported: '0.05', recomputed: '0.01', agrees: true });
  assert.ok(small400Pct.codes.includes('derived_mismatch'), `0.01 reported as 0.05 MUST FAIL, got ${JSON.stringify(small400Pct.codes)}`);

  const exactSumDrift = runDerivedDirect({ op: 'sum', values: [10, 20], reported: 30.1, recomputed: 30, agrees: true });
  assert.ok(exactSumDrift.codes.includes('derived_mismatch'), `exact sum 30 reported as 30.1 MUST FAIL, got ${JSON.stringify(exactSumDrift.codes)}`);
});

test('Slice 4: audit & gate recompute canonical surface_sha256 and block tampered surface.json (hand-emptied unmatched_in_sources)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-surf-tamper-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'src.md'), '2024 年销量 1200 台。\n', 'utf8');
    const idxPath = join(dir, 'source-index.json');
    await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
    const reg = await runFactCheck([
      'ledger', 'register', idxPath, '--id', 'src-1', '--path', 'src.md',
      '--kind', 'document', '--role', '主数据', '--provenance', 'source', '--stamp',
    ]);
    assert.equal(reg.code, 0, reg.stderr);
    const idxDoc = JSON.parse(readFileSync(idxPath, 'utf8'));

    const artPath = join(dir, 'draft.md');
    writeFileSync(artPath, '2024 年销量 1200 台，虚构预测 5000 台。\n', 'utf8');
    const surfPath = join(dir, 'surface.json');
    const surfRes = await runFactCheck(['surface', artPath, '--source-index', idxPath, '--out', surfPath]);
    assert.equal(surfRes.code, 0, surfRes.stderr);
    const origSurf = JSON.parse(readFileSync(surfPath, 'utf8'));
    assert.ok(origSurf.unmatched_in_sources.some((u) => u.surface === '5000'));

    // Tamper surface.json: erase unmatched_in_sources while keeping surface_sha256 string intact!
    const tamperedSurf = {
      ...origSurf,
      counts: { ...origSurf.counts, unmatched_in_sources: 0 },
      unmatched_in_sources: [],
    };
    writeFileSync(surfPath, JSON.stringify(tamperedSurf, null, 2), 'utf8');

    const auditPath = join(dir, 'fact-audit.json');
    writeFileSync(auditPath, JSON.stringify({
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'draft.md', sha256: origSurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-09' },
      surface: { path: 'surface.json', sha256: origSurf.surface_sha256, unmatched_count: 0 },
      checker: 'hardening.test',
      checked_at: '2026-12-09',
      blind_spots: [],
      suspects: [],
    }, null, 2), 'utf8');

    const auditRes = await runFactCheck(['audit', auditPath]);
    const gateRes = await runFactCheck(['gate', auditPath]);
    assert.notEqual(auditRes.code, 0, 'audit MUST reject tampered surface.json');
    assert.ok(
      (auditRes.out?.errors || []).some((e) => e.code === 'surface_sha256_mismatch'),
      `expected surface_sha256_mismatch in audit, got ${JSON.stringify(auditRes.out?.errors)}`,
    );
    assert.notEqual(gateRes.code, 0, 'gate MUST reject tampered surface.json');
    assert.ok(
      (gateRes.out?.errors || []).some((e) => e.code === 'surface_sha256_mismatch'),
      `expected surface_sha256_mismatch in gate, got ${JSON.stringify(gateRes.out?.errors)}`,
    );

    // Also verify CLI gate blocks check.tolerance and missing reported via schema
    writeFileSync(surfPath, JSON.stringify(origSurf, null, 2), 'utf8');
    const tolAuditPath = join(dir, 'tol-audit.json');
    writeFileSync(tolAuditPath, JSON.stringify({
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'draft.md', sha256: origSurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-09' },
      surface: { path: 'surface.json', sha256: origSurf.surface_sha256, unmatched_count: origSurf.unmatched_in_sources.length },
      checker: 'hardening.test',
      checked_at: '2026-12-09',
      blind_spots: [],
      suspects: [{
        id: origSurf.unmatched_in_sources[0].id,
        surface: '5000',
        location: { line: 1 },
        kind: 'miscalc',
        class: 'derived',
        check: { op: 'pct', numerator: 78, denominator: 120, reported: '99%', recomputed: '99%', tolerance: 1000000, agrees: true },
        verdict: 'correct',
      }],
    }, null, 2), 'utf8');
    const tolGateRes = await runFactCheck(['gate', tolAuditPath]);
    assert.notEqual(tolGateRes.code, 0, 'CLI gate MUST reject check.tolerance=1000000');

    const missingRepPath = join(dir, 'missing-rep-audit.json');
    writeFileSync(missingRepPath, JSON.stringify({
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'draft.md', sha256: origSurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-09' },
      surface: { path: 'surface.json', sha256: origSurf.surface_sha256, unmatched_count: origSurf.unmatched_in_sources.length },
      checker: 'hardening.test',
      checked_at: '2026-12-09',
      blind_spots: [],
      suspects: [{
        id: origSurf.unmatched_in_sources[0].id,
        surface: '5000',
        location: { line: 1 },
        kind: 'miscalc',
        class: 'derived',
        check: { op: 'pct', numerator: 78, denominator: 120, recomputed: '65%', agrees: true },
        verdict: 'correct',
      }],
    }, null, 2), 'utf8');
    const missRepRes = await runFactCheck(['gate', missingRepPath]);
    assert.notEqual(missRepRes.code, 0, 'CLI gate MUST reject derived check missing reported');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5.1: source-index/3.0.0 write version & strict 3-value provenance enum on CLI writers and validator', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-v3-enum-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'a.md'), '2024 年销量 1200 台。\n', 'utf8');
    const idxPath = join(dir, 'source-index.json');
    const initRes = await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
    assert.equal(initRes.code, 0, initRes.stderr);
    const initDoc = JSON.parse(readFileSync(idxPath, 'utf8'));
    assert.equal(initDoc.contract_version, 'source-index/3.0.0', 'ledger init must emit source-index/3.0.0');

    // Legacy 2.1.0 enums MUST be rejected by CLI writers
    for (const legacy of ['primary', 'secondary', 'press', 'summary']) {
      const r = await runFactCheck([
        'ledger', 'register', idxPath, '--id', `bad-${legacy}`, '--path', 'a.md',
        '--kind', 'document', '--role', '测试', '--provenance', legacy,
      ]);
      assert.notEqual(r.code, 0, `register MUST reject legacy provenance ${legacy}`);
    }

    // verified_derived on non-verified_analysis MUST be rejected
    const badVd = await runFactCheck([
      'ledger', 'register', idxPath, '--id', 'bad-vd', '--path', 'a.md',
      '--kind', 'document', '--role', '非分析层误标', '--provenance', 'verified_derived',
    ]);
    assert.notEqual(badVd.code, 0, 'register MUST reject verified_derived on mode=source_file');

    // register-batch MUST reject legacy provenance atomically
    const badBatch = await runFactCheck(
      ['ledger', 'register-batch', idxPath, '--stamp'],
      { input: JSON.stringify([{ id: 'src-leg', path: 'a.md', kind: 'document', role: '旧枚举', provenance: 'primary' }]) },
    );
    assert.notEqual(badBatch.code, 0, 'register-batch MUST reject legacy provenance primary');

    // Valid 3.0.0 registration succeeds
    const goodReg = await runFactCheck([
      'ledger', 'register', idxPath, '--id', 'src-a', '--path', 'a.md',
      '--kind', 'document', '--role', '原始报告', '--provenance', 'source', '--stamp',
    ]);
    assert.equal(goodReg.code, 0, `${goodReg.stderr} ${goodReg.stdout}`);
    const afterGood = JSON.parse(readFileSync(idxPath, 'utf8'));
    assert.equal(afterGood.contract_version, 'source-index/3.0.0');
    assert.equal(afterGood.sources[0].provenance, 'source');

    // Hand-written source-index/3.0.0 with legacy provenance MUST fail validate
    const badDoc = JSON.parse(JSON.stringify(afterGood));
    badDoc.sources[0].provenance = 'primary';
    badDoc.index_sha256 = computeIndexSha256(badDoc);
    const badIdxPath = join(dir, 'bad-v3.json');
    writeFileSync(badIdxPath, JSON.stringify(badDoc, null, 2), 'utf8');
    const badVal = await runFactCheck(['ledger', 'validate', badIdxPath]);
    assert.notEqual(badVal.code, 0, 'source-index/3.0.0 with legacy provenance=primary MUST fail validate');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5.2: source-index/2.1.0 read-compat normalizes enums in-memory and emits deprecated_provenance_enum across validate/surface/audit/gate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-v21-compat-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    const pText = '2024 年销量 1200 台。\n';
    const sText = '复购率 65%。\n';
    const prText = '门店 80 家。\n';
    const sumText = '摘要称市场规模 9999 亿。\n';
    writeFileSync(join(dir, 'raw', 'p.md'), pText, 'utf8');
    writeFileSync(join(dir, 'raw', 's.md'), sText, 'utf8');
    writeFileSync(join(dir, 'raw', 'pr.md'), prText, 'utf8');
    writeFileSync(join(dir, 'raw', 'sum.md'), sumText, 'utf8');

    const legacyDoc = {
      contract_version: 'source-index/2.1.0',
      source_root: 'raw',
      index_sha256: null,
      sources: [
        {
          source_id: 'src-p',
          origin: { path: 'p.md', sha256: 'a'.repeat(64) },
          kind: 'document',
          role: '一手资料',
          provenance: 'primary',
          audit_layer: { mode: 'source_file', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null },
          coverage: { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null, counts: null },
        },
        {
          source_id: 'src-s',
          origin: { path: 's.md', sha256: 'a'.repeat(64) },
          kind: 'document',
          role: '二手分析',
          provenance: 'secondary',
          audit_layer: { mode: 'source_file', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null },
          coverage: { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null, counts: null },
        },
        {
          source_id: 'src-pr',
          origin: { path: 'pr.md', sha256: 'a'.repeat(64) },
          kind: 'document',
          role: '媒体报道',
          provenance: 'press',
          audit_layer: { mode: 'source_file', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null },
          coverage: { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null, counts: null },
        },
        {
          source_id: 'src-sum',
          origin: { path: 'sum.md', sha256: 'a'.repeat(64) },
          kind: 'document',
          role: 'AI摘要',
          provenance: 'summary',
          audit_layer: { mode: 'source_file', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null },
          coverage: { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null, counts: null },
        },
      ],
      blind_spots: [],
    };
    // Fill exact file sha256s using surface artifact sha256
    for (const s of legacyDoc.sources) {
      const sf = await runFactCheck(['surface', join(dir, 'raw', s.origin.path)]);
      s.origin.sha256 = sf.out.artifact.sha256;
    }
    legacyDoc.index_sha256 = computeIndexSha256(legacyDoc);
    const idxPath = join(dir, 'source-index.json');
    writeFileSync(idxPath, JSON.stringify(legacyDoc, null, 2), 'utf8');

    // 1. validate passes with deprecated_provenance_enum warning
    const valRes = await runFactCheck(['ledger', 'validate', '--strict-files', idxPath]);
    assert.equal(valRes.code, 0, `${valRes.stdout} ${valRes.stderr}`);
    assert.equal(valRes.out?.valid, true);
    assert.ok(
      (valRes.out?.warnings || []).some((w) => w.code === 'deprecated_provenance_enum'),
      `expected deprecated_provenance_enum warning in validate, got ${JSON.stringify(valRes.out?.warnings)}`,
    );

    // 2. surface accepts primary/secondary/press as source, excludes summary (9999 becomes orphan), and reports deprecated warning
    const mdPath = join(dir, 'deliverable.md');
    writeFileSync(mdPath, '2024 年销量 1200 台，复购率 65%，门店 80 家；摘要 9999 亿。\n', 'utf8');
    const surfPath = join(dir, 'surface.json');
    const surfRes = await runFactCheck(['surface', mdPath, '--source-index', idxPath, '--out', surfPath]);
    assert.equal(surfRes.code, 0, surfRes.stderr);
    const orphans = (surfRes.out?.unmatched_in_sources || []).map((u) => u.surface);
    assert.deepEqual(orphans, ['9999'], `primary/secondary/press must match and summary must be excluded; got ${JSON.stringify(orphans)}`);
    assert.ok(
      (surfRes.out?.source_index?.warnings || []).some((w) => w.code === 'deprecated_provenance_enum'),
      `expected deprecated_provenance_enum warning in surface, got ${JSON.stringify(surfRes.out?.source_index)}`,
    );

    // 3. gate passes clean deliverable with deprecated_provenance_enum warning, and still blocks citing summary
    const cleanMd = join(dir, 'clean.md');
    writeFileSync(cleanMd, '2024 年销量 1200 台，复购率 65%，门店 80 家。\n', 'utf8');
    const cleanSurfPath = join(dir, 'clean-surface.json');
    const cleanSurf = (await runFactCheck(['surface', cleanMd, '--source-index', idxPath, '--out', cleanSurfPath])).out;
    const cleanAuditPath = join(dir, 'clean-audit.json');
    writeFileSync(cleanAuditPath, JSON.stringify({
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'clean.md', sha256: cleanSurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: legacyDoc.index_sha256, read_at: '2026-12-09' },
      surface: { path: 'clean-surface.json', sha256: cleanSurf.surface_sha256, unmatched_count: 0 },
      checker: 'hardening.test',
      checked_at: '2026-12-09',
      blind_spots: [],
      suspects: [],
    }, null, 2), 'utf8');
    const gateRes = await runFactCheck(['gate', cleanAuditPath]);
    assert.equal(gateRes.code, 0, `${gateRes.stdout} ${gateRes.stderr}`);
    assert.ok(
      (gateRes.out?.warnings || []).some((w) => w.code === 'deprecated_provenance_enum'),
      `expected deprecated_provenance_enum warning in gate, got ${JSON.stringify(gateRes.out?.warnings)}`,
    );

    // Citing legacy summary source as evidence MUST still fail gate
    const badCitePath = join(dir, 'bad-cite.json');
    writeFileSync(badCitePath, JSON.stringify({
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'clean.md', sha256: cleanSurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: legacyDoc.index_sha256, read_at: '2026-12-09' },
      surface: { path: 'clean-surface.json', sha256: cleanSurf.surface_sha256, unmatched_count: 0 },
      checker: 'hardening.test',
      checked_at: '2026-12-09',
      blind_spots: [],
      suspects: [{
        id: 's1',
        surface: '1200',
        kind: 'unsourced',
        class: 'quoted',
        verdict: 'correct',
        evidence: { source_id: 'src-sum', anchor: { kind: 'line', value: '1' } },
      }],
    }, null, 2), 'utf8');
    const badCiteGate = await runFactCheck(['gate', badCitePath]);
    assert.notEqual(badCiteGate.code, 0);
    assert.ok((badCiteGate.out?.errors || []).some((e) => e.code === 'summary_cited_as_evidence'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5.3: weakest-link anti-laundering blocks mixing source + unverified_summary into verified_derived', async () => {
  // Pure function check
  assert.equal(computeProvenanceCeiling(['source']), 'verified_derived');
  assert.equal(computeProvenanceCeiling(['source', 'verified_derived']), 'verified_derived');
  assert.equal(computeProvenanceCeiling(['source', 'unverified_summary']), 'unverified_summary');
  assert.equal(computeProvenanceCeiling(['verified_derived', 'unverified_summary']), 'unverified_summary');
  assert.equal(computeProvenanceCeiling(['unverified_summary']), 'unverified_summary');
  assert.equal(computeProvenanceCeiling([]), null);

  const dir = mkdtempSync(join(tmpdir(), 'fc-anti-launder-'));
  try {
    mkdirSync(join(dir, 'run', 'raw'), { recursive: true });
    mkdirSync(join(dir, 'downstream', 'raw'), { recursive: true });
    writeFileSync(join(dir, 'run', 'raw', 'good.md'), '销量 1200 台。\n', 'utf8');
    writeFileSync(join(dir, 'run', 'raw', 'sum.md'), '摘要 9999 台。\n', 'utf8');
    writeFileSync(join(dir, 'run', 'report.md'), '综合结论 888 台。\n', 'utf8');
    writeFileSync(join(dir, 'run', 'results.json'), JSON.stringify({ metric: 888 }), 'utf8');

    const upIdx = join(dir, 'run', 'source-index.json');
    await runFactCheck(['ledger', 'init', upIdx, '--source-root', 'raw']);
    await runFactCheck(['ledger', 'register', upIdx, '--id', 'src-good', '--path', 'good.md', '--kind', 'document', '--role', '原件', '--provenance', 'source']);
    await runFactCheck(['ledger', 'register', upIdx, '--id', 'src-sum', '--path', 'sum.md', '--kind', 'document', '--role', '无原件摘要', '--provenance', 'unverified_summary', '--stamp']);

    // Mixing source + unverified_summary and claiming verified_derived MUST FAIL
    const launderRes = await runFactCheck([
      'ledger', 'register', upIdx, '--id', 'va-mixed', '--path', '../report.md',
      '--kind', 'document', '--role', '混源分析', '--provenance', 'verified_derived',
      '--mode', 'verified_analysis', '--audit-method', 'test-box/v1',
      '--analysis-artifacts', '["results.json"]',
      '--derived-from-sources', '["src-good","src-sum"]', '--stamp',
    ]);
    assert.notEqual(launderRes.code, 0, 'mixed source + unverified_summary MUST NOT be allowed to register as verified_derived');
    assert.ok(
      (launderRes.out?.errors || []).some((e) => e.code === 'verified_analysis_provenance_laundered')
        || launderRes.stderr.includes('verified_analysis_provenance_laundered'),
      `expected verified_analysis_provenance_laundered, got stdout=${launderRes.stdout} stderr=${launderRes.stderr}`,
    );

    // Trying to register verified_analysis as provenance=source MUST ALSO FAIL
    const asSourceRes = await runFactCheck([
      'ledger', 'register', upIdx, '--id', 'va-as-src', '--path', '../report.md',
      '--kind', 'document', '--role', '冒充原始输入', '--provenance', 'source',
      '--mode', 'verified_analysis', '--audit-method', 'test-box/v1',
      '--analysis-artifacts', '["results.json"]',
      '--derived-from-sources', '["src-good"]', '--stamp',
    ]);
    assert.notEqual(asSourceRes.code, 0, 'verified_analysis MUST NOT be allowed to claim provenance=source');

    // Cross-project import-analysis on mixed manifest MUST downgrade to unverified_summary and reject --provenance verified_derived
    const manifestPath = join(dir, 'run', 'verified-analysis.json');
    writeFileSync(manifestPath, JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'va-mixed-imp',
      report_path: 'report.md',
      kind: 'document',
      role: '混源导入',
      method: 'test-box/v1',
      source_index: 'source-index.json',
      derived_from_sources: ['src-good', 'src-sum'],
      analysis_artifacts: ['results.json'],
    }, null, 2), 'utf8');

    const downIdx = join(dir, 'downstream', 'source-index.json');
    await runFactCheck(['ledger', 'init', downIdx, '--source-root', 'raw']);
    const impLaunder = await runFactCheck([
      'ledger', 'import-analysis', downIdx, '--from-analysis', join(dir, 'run'),
      '--provenance', 'verified_derived', '--stamp',
    ]);
    assert.notEqual(impLaunder.code, 0, 'import-analysis MUST block laundering mixed sources to verified_derived');

    const impDowngraded = await runFactCheck([
      'ledger', 'import-analysis', downIdx, '--from-analysis', join(dir, 'run'), '--stamp',
    ]);
    assert.equal(impDowngraded.code, 0, `${impDowngraded.stderr} ${impDowngraded.stdout}`);
    assert.equal(impDowngraded.out?.provenance, 'unverified_summary', 'mixed import-analysis must default to weakest-link unverified_summary');

    // Verify downgraded unverified_summary analysis is excluded from downstream surface pool
    const checkMd = join(dir, 'downstream', 'deck.md');
    writeFileSync(checkMd, '结论数字 888 台。\n', 'utf8');
    const surf = await runFactCheck(['surface', checkMd, '--source-index', downIdx]);
    assert.ok(
      (surf.out?.unmatched_in_sources || []).some((u) => u.surface === '888'),
      'mixed-source unverified_summary analysis must be excluded from downstream surface number pool',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5.4: strictly forbids unread & excluded sources as evidence in audit/gate AND as inputs in verified_analysis', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-skip-ban-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'good.md'), '销量 1200 台。\n', 'utf8');
    writeFileSync(join(dir, 'raw', 'results.json'), JSON.stringify({ sales: 1200 }), 'utf8');

    const idxPath = join(dir, 'source-index.json');
    await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-good', '--path', 'good.md', '--kind', 'document', '--role', '有效原件', '--provenance', 'source']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-unread', '--path', 'missing.mp4', '--kind', 'media', '--coverage', 'unread', '--reason', '未转写', '--impact', '缺访谈']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-excl', '--path', 'out.csv', '--kind', 'workbook', '--coverage', 'excluded', '--reason', '口径不符', '--impact', '缺海外', '--stamp']);

    // 1. verified_analysis referencing unread OR excluded (even alongside src-good!) MUST FAIL
    const vaWithUnread = await runFactCheck([
      'ledger', 'register', idxPath, '--id', 'va-bad-unread', '--path', 'good.md',
      '--kind', 'document', '--role', '含未读输入', '--provenance', 'verified_derived',
      '--mode', 'verified_analysis', '--audit-method', 'test-box/v1',
      '--analysis-artifacts', '["raw/results.json"]',
      '--derived-from-sources', '["src-good","src-unread"]', '--stamp',
    ]);
    assert.notEqual(vaWithUnread.code, 0, 'verified_analysis with unread upstream MUST fail');
    assert.ok(
      (vaWithUnread.out?.errors || []).some((e) => e.code === 'verified_analysis_skipped_upstream'),
      `expected verified_analysis_skipped_upstream, got ${vaWithUnread.stdout} ${vaWithUnread.stderr}`,
    );

    const vaWithExcl = await runFactCheck([
      'ledger', 'register', idxPath, '--id', 'va-bad-excl', '--path', 'good.md',
      '--kind', 'document', '--role', '含排除输入', '--provenance', 'verified_derived',
      '--mode', 'verified_analysis', '--audit-method', 'test-box/v1',
      '--analysis-artifacts', '["raw/results.json"]',
      '--derived-from-sources', '["src-good","src-excl"]', '--stamp',
    ]);
    assert.notEqual(vaWithExcl.code, 0, 'verified_analysis with excluded upstream MUST fail');
    assert.ok(
      (vaWithExcl.out?.errors || []).some((e) => e.code === 'verified_analysis_skipped_upstream'),
      `expected verified_analysis_skipped_upstream, got ${vaWithExcl.stdout} ${vaWithExcl.stderr}`,
    );

    // 2. Citing unread OR excluded as evidence in audit / gate MUST FAIL
    const idxDoc = JSON.parse(readFileSync(idxPath, 'utf8'));
    const mdPath = join(dir, 'deliverable.md');
    writeFileSync(mdPath, '销量 1200 台。\n', 'utf8');
    const surfPath = join(dir, 'surface.json');
    const surf = (await runFactCheck(['surface', mdPath, '--source-index', idxPath, '--out', surfPath])).out;

    for (const badSrcId of ['src-unread', 'src-excl']) {
      const auditPath = join(dir, `audit-${badSrcId}.json`);
      writeFileSync(auditPath, JSON.stringify({
        contract_version: 'fact-audit/1.1.0',
        artifact: { path: 'deliverable.md', sha256: surf.artifact.sha256 },
        source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-09' },
        surface: { path: 'surface.json', sha256: surf.surface_sha256, unmatched_count: 0 },
        checker: 'hardening.test',
        checked_at: '2026-12-09',
        blind_spots: [],
        suspects: [{
          id: 's1',
          surface: '1200',
          kind: 'unsourced',
          class: 'quoted',
          verdict: 'correct',
          evidence: { source_id: badSrcId, anchor: { kind: 'line', value: '1' } },
        }],
      }, null, 2), 'utf8');

      const aRes = await runFactCheck(['audit', auditPath]);
      const gRes = await runFactCheck(['gate', auditPath]);
      assert.notEqual(aRes.code, 0, `audit MUST reject citing ${badSrcId} as evidence`);
      assert.ok(
        (aRes.out?.errors || []).some((e) => e.code === 'skipped_source_cited_as_evidence'),
        `expected skipped_source_cited_as_evidence in audit for ${badSrcId}, got ${JSON.stringify(aRes.out?.errors)}`,
      );
      assert.notEqual(gRes.code, 0, `gate MUST reject citing ${badSrcId} as evidence`);
      assert.ok(
        (gRes.out?.errors || []).some((e) => e.code === 'skipped_source_cited_as_evidence'),
        `expected skipped_source_cited_as_evidence in gate for ${badSrcId}, got ${JSON.stringify(gRes.out?.errors)}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5.5: recursive multi-hop upstream_source_index blind_spots propagation, cycle protection & diamond DAG', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-multihop-'));
  try {
    const hop0 = join(dir, 'hop0-quali');
    const hop1 = join(dir, 'hop1-quanti');
    const hop2 = join(dir, 'hop2-bypage');
    mkdirSync(join(hop0, 'raw'), { recursive: true });
    mkdirSync(join(hop1, 'raw'), { recursive: true });
    mkdirSync(join(hop2, 'raw'), { recursive: true });

    // Hop 0 (Quali): raw interviews with partial coverage & BS_HOP0
    writeFileSync(join(hop0, 'raw', 'interviews.csv'), 'id,text\n1,续航满意\n', 'utf8');
    writeFileSync(join(hop0, 'quali-report.md'), '# 定性报告\n\n续航提及 20 次。\n', 'utf8');
    writeFileSync(join(hop0, 'metrics.json'), JSON.stringify({ count: 20 }), 'utf8');
    const idx0 = join(hop0, 'source-index.json');
    await runFactCheck(['ledger', 'init', idx0, '--source-root', 'raw']);
    const r0 = await runFactCheck([
      'ledger', 'register', idx0, '--id', 'src-interviews', '--path', 'interviews.csv',
      '--kind', 'corpus', '--role', '原始访谈', '--provenance', 'source',
      '--coverage', 'partial', '--read-scope', '华东 20 份',
      '--gap-scope', '华南 15 份未访谈', '--reason', '排期不足', '--impact', '华南结论不可外推', '--stamp',
    ]);
    assert.equal(r0.code, 0, r0.stderr);
    writeFileSync(join(hop0, 'verified-analysis.json'), JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'va-quali',
      report_path: 'quali-report.md',
      kind: 'document',
      role: '定性分析产物',
      method: 'planners-quali-box/v3',
      source_index: 'source-index.json',
      derived_from_sources: ['src-interviews'],
      analysis_artifacts: ['metrics.json'],
    }, null, 2), 'utf8');

    // Hop 1 (Quanti): imports va-quali AND registers its own partial sales table (BS_HOP1),
    // AND ALSO registers an in-ledger va-quanti referencing [va-quali, src-sales]
    writeFileSync(join(hop1, 'raw', 'sales.csv'), 'm,v\n1,100\n', 'utf8');
    writeFileSync(join(hop1, 'quanti-report.md'), '# 定量报告\n\n销量 100，提及 20。\n', 'utf8');
    writeFileSync(join(hop1, 'results.json'), JSON.stringify({ sales: 100 }), 'utf8');
    const idx1 = join(hop1, 'source-index.json');
    await runFactCheck(['ledger', 'init', idx1, '--source-root', 'raw']);
    const imp1 = await runFactCheck(['ledger', 'import-analysis', idx1, '--from-analysis', hop0, '--stamp']);
    assert.equal(imp1.code, 0, `${imp1.stderr} ${imp1.stdout}`);
    const regSales = await runFactCheck([
      'ledger', 'register', idx1, '--id', 'src-sales', '--path', 'sales.csv',
      '--kind', 'workbook', '--role', '销售台账', '--provenance', 'source',
      '--coverage', 'partial', '--read-scope', 'Q1-Q3',
      '--gap-scope', 'Q4 未出数', '--reason', '财年未结', '--impact', '全年同比不可外推', '--stamp',
    ]);
    assert.equal(regSales.code, 0, regSales.stderr);

    // Keep hop1's blind spot tagged with original upstream source_id ('src-interviews') to test transitive lookup!
    const doc1 = JSON.parse(readFileSync(idx1, 'utf8'));
    const hop0BsIn1 = doc1.blind_spots.find((b) => b.gap_scope === '华南 15 份未访谈');
    assert.ok(hop0BsIn1, 'hop1 must inherit BS_HOP0');
    hop0BsIn1.source_id = 'src-interviews';
    doc1.index_sha256 = computeIndexSha256(doc1);
    writeFileSync(idx1, JSON.stringify(doc1, null, 2), 'utf8');
    const val1 = await runFactCheck(['ledger', 'validate', '--strict-files', idx1]);
    assert.equal(val1.code, 0, `hop1 with transitive source_id blind_spot should validate: ${val1.stdout}`);

    writeFileSync(join(hop1, 'verified-analysis.json'), JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'va-quanti',
      report_path: 'quanti-report.md',
      kind: 'document',
      role: '定量分析产物',
      method: 'planners-quanti-box/v3',
      source_index: 'source-index.json',
      derived_from_sources: ['va-quali', 'src-sales'],
      analysis_artifacts: ['results.json'],
    }, null, 2), 'utf8');

    // Hop 2 (Bypage): imports va-quanti from hop1 -> MUST recursively inherit BOTH BS_HOP0 (2 hops away!) and BS_HOP1!
    const idx2 = join(hop2, 'source-index.json');
    await runFactCheck(['ledger', 'init', idx2, '--source-root', 'raw']);
    const imp2 = await runFactCheck(['ledger', 'import-analysis', idx2, '--from-analysis', hop1, '--stamp', '--strict-files']);
    assert.equal(imp2.code, 0, `${imp2.stderr} ${imp2.stdout}`);
    const doc2 = JSON.parse(readFileSync(idx2, 'utf8'));
    const scopes2 = doc2.blind_spots.map((b) => b.gap_scope);
    assert.ok(scopes2.includes('华南 15 份未访谈'), `hop2 MUST recursively inherit hop0 blind_spot; got ${JSON.stringify(scopes2)}`);
    assert.ok(scopes2.includes('Q4 未出数'), `hop2 MUST inherit hop1 blind_spot; got ${JSON.stringify(scopes2)}`);

    // Dropping hop0 blind_spot from hop2 MUST fail validation with verified_analysis_blind_spot_missing!
    const droppedHop0 = JSON.parse(JSON.stringify(doc2));
    droppedHop0.blind_spots = droppedHop0.blind_spots.filter((b) => b.gap_scope !== '华南 15 份未访谈');
    droppedHop0.index_sha256 = null;
    const droppedPath = join(hop2, 'dropped-hop0.json');
    writeFileSync(droppedPath, JSON.stringify(droppedHop0, null, 2), 'utf8');
    const dropVal = await runFactCheck(['ledger', 'validate', droppedPath]);
    assert.notEqual(dropVal.code, 0, 'dropping 2-hops-removed blind_spot MUST fail validation');
    assert.ok(
      (dropVal.out?.errors || []).some((e) => e.code === 'verified_analysis_blind_spot_missing'),
      `expected verified_analysis_blind_spot_missing, got ${JSON.stringify(dropVal.out?.errors)}`,
    );

    // Cross-file cycle A -> B -> A MUST be cleanly detected as verified_analysis_cycle (no infinite loop)
    const cycA = join(dir, 'cycA');
    const cycB = join(dir, 'cycB');
    mkdirSync(cycA, { recursive: true });
    mkdirSync(cycB, { recursive: true });
    writeFileSync(join(cycA, 'a.json'), '{"x":1}', 'utf8');
    writeFileSync(join(cycB, 'b.json'), '{"y":2}', 'utf8');
    const shaA = (await runFactCheck(['surface', join(cycA, 'a.json')])).out.artifact.sha256;
    const shaB = (await runFactCheck(['surface', join(cycB, 'b.json')])).out.artifact.sha256;
    writeFileSync(join(cycA, 'source-index.json'), JSON.stringify({
      contract_version: 'source-index/3.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [{
        source_id: 'va-a',
        origin: { path: 'a.json', sha256: shaA },
        kind: 'document',
        role: '循环A',
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          method: 'cyc',
          analysis_artifacts: ['a.json'],
          derived_from_sources: ['va-b'],
          upstream_source_index: '../cycB/source-index.json',
        },
        coverage: { status: 'full' },
      }],
      blind_spots: [],
    }, null, 2), 'utf8');
    writeFileSync(join(cycB, 'source-index.json'), JSON.stringify({
      contract_version: 'source-index/3.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [{
        source_id: 'va-b',
        origin: { path: 'b.json', sha256: shaB },
        kind: 'document',
        role: '循环B',
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          method: 'cyc',
          analysis_artifacts: ['b.json'],
          derived_from_sources: ['va-a'],
          upstream_source_index: '../cycA/source-index.json',
        },
        coverage: { status: 'full' },
      }],
      blind_spots: [],
    }, null, 2), 'utf8');
    const cycVal = await runFactCheck(['ledger', 'validate', join(cycA, 'source-index.json')]);
    assert.notEqual(cycVal.code, 0, 'cross-file cycle MUST fail validation');
    assert.ok(
      (cycVal.out?.errors || []).some((e) => e.code === 'verified_analysis_cycle' || e.message.includes('verified_analysis_cycle')),
      `expected verified_analysis_cycle, got ${JSON.stringify(cycVal.out?.errors)}`,
    );

    // Diamond DAG (top -> left, right -> base) MUST pass without false cycle error
    const diamond = join(dir, 'diamond');
    mkdirSync(diamond, { recursive: true });
    writeFileSync(join(diamond, 'base.md'), '销量 100。\n', 'utf8');
    writeFileSync(join(diamond, 'res.json'), '{"v":100}', 'utf8');
    const idxD = join(diamond, 'source-index.json');
    await runFactCheck(['ledger', 'init', idxD, '--source-root', '.']);
    await runFactCheck(['ledger', 'register', idxD, '--id', 'src-base', '--path', 'base.md', '--kind', 'document', '--role', '基源', '--provenance', 'source']);
    await runFactCheck(['ledger', 'register', idxD, '--id', 'va-left', '--path', 'res.json', '--kind', 'document', '--role', '左支', '--provenance', 'verified_derived', '--mode', 'verified_analysis', '--audit-method', 'm', '--analysis-artifacts', '["res.json"]', '--derived-from-sources', '["src-base"]']);
    await runFactCheck(['ledger', 'register', idxD, '--id', 'va-right', '--path', 'res.json', '--kind', 'document', '--role', '右支', '--provenance', 'verified_derived', '--mode', 'verified_analysis', '--audit-method', 'm', '--analysis-artifacts', '["res.json"]', '--derived-from-sources', '["src-base"]']);
    const topRes = await runFactCheck(['ledger', 'register', idxD, '--id', 'va-top', '--path', 'res.json', '--kind', 'document', '--role', '汇合', '--provenance', 'verified_derived', '--mode', 'verified_analysis', '--audit-method', 'm', '--analysis-artifacts', '["res.json"]', '--derived-from-sources', '["va-left","va-right"]', '--stamp']);
    assert.equal(topRes.code, 0, `diamond DAG must pass cleanly: ${topRes.stdout} ${topRes.stderr}`);

    // Same-ledger 2-node cycle (va-1 -> va-2 -> va-1) MUST be detected as verified_analysis_cycle
    const sameCycDoc = JSON.parse(readFileSync(idxD, 'utf8'));
    sameCycDoc.index_sha256 = null;
    sameCycDoc.sources.find((s) => s.source_id === 'va-left').audit_layer.derived_from_sources = ['va-right'];
    sameCycDoc.sources.find((s) => s.source_id === 'va-right').audit_layer.derived_from_sources = ['va-left'];
    const sameCycVal = await validateSourceIndexDoc(sameCycDoc, diamond, { strictFiles: true });
    assert.equal(sameCycVal.valid, false, 'same-ledger 2-node cycle MUST fail validation');
    assert.ok(
      sameCycVal.errors.some((e) => e.code === 'verified_analysis_cycle'),
      `expected verified_analysis_cycle on same-ledger cycle, got ${JSON.stringify(sameCycVal.errors)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5.6: import-analysis bridges legacy 2.1.0 upstream into 3.0.0 downstream & propagates 3-hop unverified_summary taint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-bridge-taint-'));
  try {
    // 1. Legacy 2.1.0 upstream run imported into fresh 3.0.0 downstream ledger
    const legacyRun = join(dir, 'legacy-21-run');
    const target30 = join(dir, 'target-30');
    mkdirSync(join(legacyRun, 'raw'), { recursive: true });
    mkdirSync(join(target30, 'raw'), { recursive: true });
    writeFileSync(join(legacyRun, 'raw', 'sec.md'), '销量 500 台。\n', 'utf8');
    writeFileSync(join(legacyRun, 'report.md'), '汇总 500 台。\n', 'utf8');
    writeFileSync(join(legacyRun, 'res.json'), '{"sales":500}', 'utf8');
    const secSha = (await runFactCheck(['surface', join(legacyRun, 'raw', 'sec.md')])).out.artifact.sha256;
    const legacyIdx = {
      contract_version: 'source-index/2.1.0',
      source_root: 'raw',
      index_sha256: null,
      sources: [{
        source_id: 'src-sec',
        origin: { path: 'sec.md', sha256: secSha },
        kind: 'document',
        role: '旧版二手研报',
        provenance: 'secondary',
        audit_layer: { mode: 'source_file', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null },
        coverage: { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null, counts: null },
      }],
      blind_spots: [],
    };
    legacyIdx.index_sha256 = computeIndexSha256(legacyIdx);
    writeFileSync(join(legacyRun, 'source-index.json'), JSON.stringify(legacyIdx, null, 2), 'utf8');
    writeFileSync(join(legacyRun, 'verified-analysis.json'), JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'va-from-21',
      report_path: 'report.md',
      kind: 'document',
      role: '跨版本导入分析',
      method: 'legacy-box/v2',
      source_index: 'source-index.json',
      derived_from_sources: ['src-sec'],
      analysis_artifacts: ['res.json'],
    }, null, 2), 'utf8');

    const idx30 = join(target30, 'source-index.json');
    await runFactCheck(['ledger', 'init', idx30, '--source-root', 'raw']);
    const imp = await runFactCheck(['ledger', 'import-analysis', idx30, '--from-analysis', legacyRun, '--stamp', '--strict-files']);
    assert.equal(imp.code, 0, `${imp.stderr} ${imp.stdout}`);
    const doc30 = JSON.parse(readFileSync(idx30, 'utf8'));
    assert.equal(doc30.contract_version, 'source-index/3.0.0');
    assert.equal(doc30.sources[0].provenance, 'verified_derived');
    assert.deepEqual(doc30.sources[0].audit_layer.upstream_provenance, ['source']);

    // 2. 3-hop unverified_summary taint propagation: hop0(unverified_summary) -> hop1(va1) -> hop2(va2) cannot claim verified_derived
    const t0 = join(dir, 'taint0');
    const t1 = join(dir, 'taint1');
    const t2 = join(dir, 'taint2');
    mkdirSync(join(t0, 'raw'), { recursive: true });
    mkdirSync(join(t1, 'raw'), { recursive: true });
    mkdirSync(join(t2, 'raw'), { recursive: true });
    writeFileSync(join(t0, 'raw', 'sum.md'), '摘要 100。\n', 'utf8');
    writeFileSync(join(t0, 'r0.md'), 'r0\n', 'utf8');
    writeFileSync(join(t0, 'a0.json'), '{"v":100}', 'utf8');
    const i0 = join(t0, 'source-index.json');
    await runFactCheck(['ledger', 'init', i0, '--source-root', 'raw']);
    await runFactCheck(['ledger', 'register', i0, '--id', 'src-sum', '--path', 'sum.md', '--kind', 'document', '--role', '无原件摘要', '--provenance', 'unverified_summary', '--stamp']);
    writeFileSync(join(t0, 'verified-analysis.json'), JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'va-t0',
      report_path: 'r0.md',
      kind: 'document',
      role: 't0',
      method: 'm',
      source_index: 'source-index.json',
      derived_from_sources: ['src-sum'],
      analysis_artifacts: ['a0.json'],
    }, null, 2), 'utf8');

    writeFileSync(join(t1, 'raw', 'good.md'), '真数据 200。\n', 'utf8');
    writeFileSync(join(t1, 'r1.md'), 'r1\n', 'utf8');
    writeFileSync(join(t1, 'a1.json'), '{"v":200}', 'utf8');
    const i1 = join(t1, 'source-index.json');
    await runFactCheck(['ledger', 'init', i1, '--source-root', 'raw']);
    const impT1 = await runFactCheck(['ledger', 'import-analysis', i1, '--from-analysis', t0, '--stamp']);
    assert.equal(impT1.code, 0, impT1.stderr);
    assert.equal(impT1.out?.provenance, 'unverified_summary');
    await runFactCheck(['ledger', 'register', i1, '--id', 'src-good', '--path', 'good.md', '--kind', 'document', '--role', '原件', '--provenance', 'source', '--stamp']);
    writeFileSync(join(t1, 'verified-analysis.json'), JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'va-t1',
      report_path: 'r1.md',
      kind: 'document',
      role: 't1',
      method: 'm',
      source_index: 'source-index.json',
      derived_from_sources: ['va-t0', 'src-good'],
      analysis_artifacts: ['a1.json'],
    }, null, 2), 'utf8');

    const i2 = join(t2, 'source-index.json');
    await runFactCheck(['ledger', 'init', i2, '--source-root', 'raw']);
    const impT2Launder = await runFactCheck(['ledger', 'import-analysis', i2, '--from-analysis', t1, '--provenance', 'verified_derived', '--stamp']);
    assert.notEqual(impT2Launder.code, 0, '3-hop transitive unverified_summary taint MUST block claiming verified_derived');
    const impT2Ok = await runFactCheck(['ledger', 'import-analysis', i2, '--from-analysis', t1, '--stamp']);
    assert.equal(impT2Ok.code, 0, impT2Ok.stderr);
    assert.equal(impT2Ok.out?.provenance, 'unverified_summary');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5.7 (B.1): register & register-batch enforce verified_analysis lineage even WITHOUT --stamp', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-lineage-nostamp-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'good.md'), '销量 1200 台。\n', 'utf8');
    writeFileSync(join(dir, 'raw', 'sum.md'), '二手摘要 999 台。\n', 'utf8');
    writeFileSync(join(dir, 'raw', 'extra.md'), '补充 300 台。\n', 'utf8');
    writeFileSync(join(dir, 'results.json'), '{"sales":1200}', 'utf8');
    writeFileSync(join(dir, 'report.md'), '结论 1200 台。\n', 'utf8');

    const idxPath = join(dir, 'source-index.json');
    await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-good', '--path', 'good.md', '--kind', 'document', '--role', '有效原件', '--provenance', 'source']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-sum', '--path', 'sum.md', '--kind', 'document', '--role', '二手摘要', '--provenance', 'unverified_summary']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-unread', '--path', 'missing.mp4', '--kind', 'media', '--coverage', 'unread', '--reason', '未读', '--impact', '缺音频']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-excl', '--path', 'out.csv', '--kind', 'workbook', '--coverage', 'excluded', '--reason', '排除', '--impact', '缺海外', '--stamp']);

    const baselineRaw = readFileSync(idxPath, 'utf8');

    // 1) register WITHOUT --stamp: mixed source + unverified_summary -> verified_derived MUST FAIL
    const mixedNoStamp = await runFactCheck([
      'ledger', 'register', idxPath, '--id', 'va-mixed-ns', '--path', '../report.md',
      '--kind', 'document', '--role', '混源分析', '--provenance', 'verified_derived',
      '--mode', 'verified_analysis', '--audit-method', 'test-box/v1',
      '--analysis-artifacts', '["results.json"]',
      '--derived-from-sources', '["src-good","src-sum"]',
    ]);
    assert.notEqual(mixedNoStamp.code, 0, 'register without --stamp MUST reject mixed unverified_summary laundering');
    assert.match(`${mixedNoStamp.stdout}\n${mixedNoStamp.stderr}`, /verified_analysis_provenance_laundered/);
    assert.equal(readFileSync(idxPath, 'utf8'), baselineRaw, 'failed register must not mutate ledger');

    // 2) register WITHOUT --stamp: pure unverified_summary -> verified_derived MUST FAIL
    const sumNoStamp = await runFactCheck([
      'ledger', 'register', idxPath, '--id', 'va-sum-ns', '--path', '../report.md',
      '--kind', 'document', '--role', '摘要分析', '--provenance', 'verified_derived',
      '--mode', 'verified_analysis', '--audit-method', 'test-box/v1',
      '--analysis-artifacts', '["results.json"]',
      '--derived-from-sources', '["src-sum"]',
    ]);
    assert.notEqual(sumNoStamp.code, 0, 'register without --stamp MUST reject unverified_summary laundering');
    assert.match(`${sumNoStamp.stdout}\n${sumNoStamp.stderr}`, /verified_analysis_provenance_laundered/);
    assert.equal(readFileSync(idxPath, 'utf8'), baselineRaw);

    // 3) register WITHOUT --stamp: unread or excluded upstream MUST FAIL
    for (const [vid, upId] of [['va-unread-ns', 'src-unread'], ['va-excl-ns', 'src-excl']]) {
      const skippedRes = await runFactCheck([
        'ledger', 'register', idxPath, '--id', vid, '--path', '../report.md',
        '--kind', 'document', '--role', '含未读/排除上游', '--provenance', 'verified_derived',
        '--mode', 'verified_analysis', '--audit-method', 'test-box/v1',
        '--analysis-artifacts', '["results.json"]',
        '--derived-from-sources', JSON.stringify(['src-good', upId]),
      ]);
      assert.notEqual(skippedRes.code, 0, `register without --stamp MUST reject ${upId}`);
      assert.match(`${skippedRes.stdout}\n${skippedRes.stderr}`, /verified_analysis_skipped_upstream/);
      assert.equal(readFileSync(idxPath, 'utf8'), baselineRaw);
    }

    // 4) register WITHOUT --stamp: unknown upstream MUST FAIL
    const unkRes = await runFactCheck([
      'ledger', 'register', idxPath, '--id', 'va-unk-ns', '--path', '../report.md',
      '--kind', 'document', '--role', '未知上游', '--provenance', 'verified_derived',
      '--mode', 'verified_analysis', '--audit-method', 'test-box/v1',
      '--analysis-artifacts', '["results.json"]',
      '--derived-from-sources', '["src-does-not-exist"]',
    ]);
    assert.notEqual(unkRes.code, 0, 'register without --stamp MUST reject unknown derived_from_sources');
    assert.match(`${unkRes.stdout}\n${unkRes.stderr}`, /verified_analysis_unknown_source/);
    assert.equal(readFileSync(idxPath, 'utf8'), baselineRaw);

    // 5) register-batch WITHOUT --stamp: laundering & unread upstream MUST FAIL atomically
    const badBatchPath = join(dir, 'bad-batch.json');
    writeFileSync(badBatchPath, JSON.stringify([
      {
        id: 'src-batch-ok',
        path: 'extra.md',
        kind: 'document',
        role: '新增合法来源',
        provenance: 'source',
      },
      {
        id: 'va-batch-launder',
        path: '../report.md',
        kind: 'document',
        role: '批量混源洗白',
        provenance: 'verified_derived',
        mode: 'verified_analysis',
        audit_method: 'test-box/v1',
        analysis_artifacts: ['results.json'],
        derived_from_sources: ['src-batch-ok', 'src-sum'],
      },
    ]), 'utf8');
    const badBatchRes = await runFactCheck(['ledger', 'register-batch', idxPath, '--batch-file', badBatchPath]);
    assert.notEqual(badBatchRes.code, 0, 'register-batch without --stamp MUST reject unverified_summary laundering');
    assert.match(`${badBatchRes.stdout}\n${badBatchRes.stderr}`, /verified_analysis_provenance_laundered/);
    assert.equal(readFileSync(idxPath, 'utf8'), baselineRaw, 'failed register-batch must remain atomic and leave ledger untouched');

    const badBatchSkippedPath = join(dir, 'bad-batch-skipped.json');
    writeFileSync(badBatchSkippedPath, JSON.stringify([
      {
        id: 'va-batch-unread',
        path: '../report.md',
        kind: 'document',
        role: '批量引用未读',
        provenance: 'verified_derived',
        mode: 'verified_analysis',
        audit_method: 'test-box/v1',
        analysis_artifacts: ['results.json'],
        derived_from_sources: ['src-good', 'src-unread'],
      },
    ]), 'utf8');
    const badBatchSkippedRes = await runFactCheck(['ledger', 'register-batch', idxPath, '--batch-file', badBatchSkippedPath]);
    assert.notEqual(badBatchSkippedRes.code, 0, 'register-batch without --stamp MUST reject unread upstream');
    assert.match(`${badBatchSkippedRes.stdout}\n${badBatchSkippedRes.stderr}`, /verified_analysis_skipped_upstream/);
    assert.equal(readFileSync(idxPath, 'utf8'), baselineRaw);

    // 6) Positive: register-batch WITHOUT --stamp with new source + verified_derived referencing it in same batch MUST SUCCEED
    const okBatchPath = join(dir, 'ok-batch.json');
    writeFileSync(okBatchPath, JSON.stringify([
      {
        id: 'src-batch-good',
        path: 'extra.md',
        kind: 'document',
        role: '批量合法原件',
        provenance: 'source',
      },
      {
        id: 'va-batch-ok',
        path: '../report.md',
        kind: 'document',
        role: '批量合法分析',
        provenance: 'verified_derived',
        mode: 'verified_analysis',
        audit_method: 'test-box/v1',
        analysis_artifacts: ['results.json'],
        derived_from_sources: ['src-good', 'src-batch-good'],
      },
    ]), 'utf8');
    const okBatchRes = await runFactCheck(['ledger', 'register-batch', idxPath, '--batch-file', okBatchPath]);
    assert.equal(okBatchRes.code, 0, `valid register-batch without --stamp must succeed: ${okBatchRes.stdout} ${okBatchRes.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5.8 (B.2): write commands strictly refuse mutating legacy source-index/2.1.0 ledgers while read-only commands stay compatible', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-legacy-write-guard-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'sec.md'), '客单价 218 元。\n', 'utf8');
    writeFileSync(join(dir, 'raw', 'new.md'), '新资料 300 元。\n', 'utf8');
    writeFileSync(join(dir, 'draft.md'), '客单价 218 元。\n', 'utf8');

    const secSha = (await runFactCheck(['surface', join(dir, 'raw', 'sec.md')])).out.artifact.sha256;
    const legacyDoc = {
      contract_version: 'source-index/2.1.0',
      source_root: 'raw',
      index_sha256: null,
      sources: [{
        source_id: 'src-sec',
        origin: { path: 'sec.md', sha256: secSha, bytes: Buffer.byteLength('客单价 218 元。\n') },
        kind: 'document',
        role: '旧版行业研报',
        provenance: 'secondary',
        audit_layer: { mode: 'source_file', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null },
        coverage: { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null, counts: null },
      }],
      blind_spots: [],
    };
    legacyDoc.index_sha256 = computeIndexSha256(legacyDoc);
    const legacyIdxPath = join(dir, 'source-index.json');
    const originalRaw = JSON.stringify(legacyDoc, null, 2) + '\n';
    writeFileSync(legacyIdxPath, originalRaw, 'utf8');

    // Read-only commands MUST still succeed on 2.1.0 with deprecated_provenance_enum warning
    const valReadOnly = await runFactCheck(['ledger', 'validate', legacyIdxPath, '--strict-files']);
    assert.equal(valReadOnly.code, 0, `read-only validate on 2.1.0 must pass: ${valReadOnly.stdout} ${valReadOnly.stderr}`);
    assert.ok(valReadOnly.out?.warnings?.some((w) => w.code === 'deprecated_provenance_enum'));

    const surfReadOnly = await runFactCheck(['surface', join(dir, 'draft.md'), '--source-index', legacyIdxPath]);
    assert.equal(surfReadOnly.code, 0, `read-only surface on 2.1.0 must pass: ${surfReadOnly.stdout} ${surfReadOnly.stderr}`);
    assert.deepEqual(surfReadOnly.out?.unmatched_in_sources, []);

    // Write commands MUST ALL refuse mutating the 2.1.0 ledger and leave disk bytes untouched!
    // 1) register (without --stamp)
    const regRes = await runFactCheck([
      'ledger', 'register', legacyIdxPath, '--id', 'src-new', '--path', 'new.md',
      '--kind', 'document', '--role', '新增资料', '--provenance', 'source',
    ]);
    assert.notEqual(regRes.code, 0, 'register on 2.1.0 ledger MUST fail');
    assert.match(`${regRes.stdout}\n${regRes.stderr}`, /legacy_ledger_write_forbidden/);
    assert.match(`${regRes.stdout}\n${regRes.stderr}`, /deprecated_provenance_enum/);
    assert.equal(readFileSync(legacyIdxPath, 'utf8'), originalRaw, '2.1.0 ledger must stay untouched on disk');

    // 2) register-batch
    const batchPath = join(dir, 'batch.json');
    writeFileSync(batchPath, JSON.stringify([{
      id: 'src-new', path: 'new.md', kind: 'document', role: '新增资料', provenance: 'source',
    }]), 'utf8');
    const batchRes = await runFactCheck(['ledger', 'register-batch', legacyIdxPath, '--batch-file', batchPath]);
    assert.notEqual(batchRes.code, 0, 'register-batch on 2.1.0 ledger MUST fail');
    assert.match(`${batchRes.stdout}\n${batchRes.stderr}`, /legacy_ledger_write_forbidden/);
    assert.equal(readFileSync(legacyIdxPath, 'utf8'), originalRaw);

    // 3) blind-spot
    const bsRes = await runFactCheck([
      'ledger', 'blind-spot', legacyIdxPath, '--gap-scope', '华北缺失', '--reason', '未导出', '--impact', '不可外推',
    ]);
    assert.notEqual(bsRes.code, 0, 'blind-spot on 2.1.0 ledger MUST fail');
    assert.match(`${bsRes.stdout}\n${bsRes.stderr}`, /legacy_ledger_write_forbidden/);
    assert.equal(readFileSync(legacyIdxPath, 'utf8'), originalRaw);

    // 4) stamp & validate --stamp
    const stampRes = await runFactCheck(['ledger', 'stamp', legacyIdxPath]);
    assert.notEqual(stampRes.code, 0, 'ledger stamp on 2.1.0 ledger MUST fail');
    assert.match(`${stampRes.stdout}\n${stampRes.stderr}`, /legacy_ledger_write_forbidden/);
    assert.equal(readFileSync(legacyIdxPath, 'utf8'), originalRaw);

    const valStampRes = await runFactCheck(['ledger', 'validate', legacyIdxPath, '--stamp']);
    assert.notEqual(valStampRes.code, 0, 'ledger validate --stamp on 2.1.0 ledger MUST fail');
    assert.match(`${valStampRes.stdout}\n${valStampRes.stderr}`, /legacy_ledger_write_forbidden/);
    assert.equal(readFileSync(legacyIdxPath, 'utf8'), originalRaw);

    // 5) import-analysis targeting the 2.1.0 ledger MUST fail
    const upDir = join(dir, 'up-30');
    mkdirSync(join(upDir, 'raw'), { recursive: true });
    writeFileSync(join(upDir, 'raw', 'a.md'), '销量 100。\n', 'utf8');
    writeFileSync(join(upDir, 'rep.md'), '汇总 100。\n', 'utf8');
    writeFileSync(join(upDir, 'res.json'), '{"v":100}', 'utf8');
    const upIdx = join(upDir, 'source-index.json');
    await runFactCheck(['ledger', 'init', upIdx, '--source-root', 'raw']);
    await runFactCheck(['ledger', 'register', upIdx, '--id', 'src-a', '--path', 'a.md', '--kind', 'document', '--role', '原件', '--provenance', 'source', '--stamp']);
    writeFileSync(join(upDir, 'verified-analysis.json'), JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'va-up',
      report_path: 'rep.md',
      kind: 'document',
      role: '分析',
      method: 'test/v1',
      source_index: 'source-index.json',
      derived_from_sources: ['src-a'],
      analysis_artifacts: ['res.json'],
    }), 'utf8');
    const impRes = await runFactCheck(['ledger', 'import-analysis', legacyIdxPath, '--from-analysis', upDir]);
    assert.notEqual(impRes.code, 0, 'import-analysis targeting 2.1.0 ledger MUST fail');
    assert.match(`${impRes.stdout}\n${impRes.stderr}`, /legacy_ledger_write_forbidden/);
    assert.equal(readFileSync(legacyIdxPath, 'utf8'), originalRaw);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
