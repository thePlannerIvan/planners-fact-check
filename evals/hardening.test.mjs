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
      sources: [
        {
          source_id: 'raw-1',
          origin: { path: 'results.json', sha256: null },
          kind: 'document',
          role: '原始底表',
          provenance: 'source',
          coverage: { status: 'full' },
        },
        {
          source_id: 'va-1',
          origin: { path: 'results.json', sha256: null },
          kind: 'document',
          role: '分析结果',
          provenance: 'verified_derived',
          audit_layer: { mode: 'verified_analysis', analysis_artifacts: ['results.json'], derived_from_sources: ['raw-1'] },
          coverage: { status: 'full' },
        },
      ],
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

test('Slice 6.1 (Ticket #03): register & register-batch natively persist and preserve repaired lineage analysis_artifacts across normalized_corpus & normalized_table (CLI & ESM parity)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { createHash } = await import('node:crypto');
  const { symlinkSync } = await import('node:fs');
  const cliScript = resolve(HERE, '..', 'scripts', 'fact-check.mjs');
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');

  const runSubproc = (argv, { cwd, input } = {}) => {
    const r = spawnSync(process.execPath, [cliScript, ...argv], {
      encoding: 'utf8',
      ...(cwd ? { cwd } : {}),
      ...(input !== undefined ? { input } : {}),
    });
    return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };

  const dir = mkdtempSync(join(tmpdir(), 'fc-repaired-reg-'));
  try {
    const setupWorkspace = (subName) => {
      const base = join(dir, subName);
      mkdirSync(join(base, 'raw'), { recursive: true });
      mkdirSync(join(base, 'work'), { recursive: true });
      mkdirSync(join(base, 'run'), { recursive: true });

      const dirtyRaw = 'id,text,score\n1,好用,9\nid,text,score\n2,一般,6\n';
      const cleanWork = 'id,text,score\n1,好用,9\n2,一般,6\n';
      const repairScript = '#!/usr/bin/env python3\nprint("dedup stitched header")\n';
      const repairLog = '# Repair Log\n\n- Removed duplicate header row at line 3.\n';
      const normCorpus = '{"record_id":"r1","text":"好用","score":9}\n{"record_id":"r2","text":"一般","score":6}\n';
      const normTable = '{"record_id":"r1","score":9}\n{"record_id":"r2","score":6}\n';

      writeFileSync(join(base, 'raw', 'dirty.csv'), dirtyRaw, 'utf8');
      writeFileSync(join(base, 'work', 'clean.csv'), cleanWork, 'utf8');
      writeFileSync(join(base, 'work', 'repair.py'), repairScript, 'utf8');
      writeFileSync(join(base, 'work', 'repair-log.md'), repairLog, 'utf8');
      writeFileSync(join(base, 'run', 'normalized-corpus.jsonl'), normCorpus, 'utf8');
      writeFileSync(join(base, 'run', 'normalized-table.jsonl'), normTable, 'utf8');

      return {
        base,
        idxPath: join(base, 'run', 'source-index.json'),
        hashes: {
          raw: sha(Buffer.from(dirtyRaw, 'utf8')),
          working: sha(Buffer.from(cleanWork, 'utf8')),
          script: sha(Buffer.from(repairScript, 'utf8')),
          log: sha(Buffer.from(repairLog, 'utf8')),
        },
      };
    };

    const esmWs = setupWorkspace('esm');
    const cliWs = setupWorkspace('cli');

    await runFactCheck(['ledger', 'init', esmWs.idxPath, '--source-root', '..']);
    runSubproc(['ledger', 'init', cliWs.idxPath, '--source-root', '..']);

    const repairedArtifactsNoHash = [
      { role: 'repaired_working_file', path: '../work/clean.csv' },
      { role: 'repair_script', path: '../work/repair.py' },
      { role: 'repair_log', path: '../work/repair-log.md' },
    ];
    const repairedAnchors = [
      { kind: 'corpus-lines', value: '1-2' },
      { kind: 'file', value: 'raw/dirty.csv' },
      { kind: 'repaired-working-file', value: 'work/clean.csv', note: '移除拼接重复表头' },
      { kind: 'repair-script', value: 'work/repair.py' },
      { kind: 'repair-log', value: 'work/repair-log.md' },
    ];

    // 1. Single-entry `ledger register` under mode=normalized_corpus persists & pins analysis_artifacts (ESM & CLI parity)
    const buildRegArgs = (idxPath) => [
      'ledger', 'register', idxPath,
      '--id', 'src-corpus-rep',
      '--path', 'raw/dirty.csv',
      '--kind', 'corpus',
      '--role', '原始评论导出',
      '--provenance', 'source',
      '--mode', 'normalized_corpus',
      '--audit-path', 'normalized-corpus.jsonl',
      '--audit-method', 'quali-ingest/1.0 | repaired_from: 移除拼接重复表头',
      '--snapshot-sha256', esmWs.hashes.working,
      '--analysis-artifacts', JSON.stringify(repairedArtifactsNoHash),
      '--anchors', JSON.stringify(repairedAnchors),
      '--notes', '初版备注',
      '--stamp',
    ];
    const regEsm = await runFactCheck(buildRegArgs(esmWs.idxPath));
    const regCli = runSubproc(buildRegArgs(cliWs.idxPath));
    assert.equal(regEsm.code, 0, `ESM register failed: ${regEsm.stderr}\n${regEsm.stdout}`);
    assert.equal(regCli.code, 0, `CLI register failed: ${regCli.stderr}\n${regCli.stdout}`);
    assert.equal(readFileSync(esmWs.idxPath, 'utf8'), readFileSync(cliWs.idxPath, 'utf8'), 'ESM and CLI must write byte-identical source-index.json');

    const docAfterReg = JSON.parse(readFileSync(esmWs.idxPath, 'utf8'));
    const corpusSrc = docAfterReg.sources.find((s) => s.source_id === 'src-corpus-rep');
    assert.deepEqual(corpusSrc.audit_layer.analysis_artifacts, [
      { role: 'repaired_working_file', path: '../work/clean.csv', sha256: esmWs.hashes.working },
      { role: 'repair_script', path: '../work/repair.py', sha256: esmWs.hashes.script },
      { role: 'repair_log', path: '../work/repair-log.md', sha256: esmWs.hashes.log },
    ]);

    // 2. Batch `ledger register-batch` under mode=normalized_table natively persists analysis_artifacts (matching buildRepairedAuditArtifacts)
    const makeBatchPayload = (hashes) => JSON.stringify([
      {
        source_id: 'src-table-rep',
        path: 'raw/dirty.csv',
        kind: 'workbook',
        role: '原始渠道表',
        provenance: 'source',
        mode: 'normalized_table',
        audit_path: 'normalized-table.jsonl',
        audit_method: 'planners-quanti-box/quanti-normalize | repaired_from: 移除拼接重复表头',
        snapshot_sha256: hashes.working,
        analysis_artifacts: [
          { role: 'repaired_working_file', path: '../work/clean.csv', sha256: hashes.working },
          { role: 'repair_script', path: '../work/repair.py', sha256: hashes.script },
          { role: 'repair_log', path: '../work/repair-log.md', sha256: hashes.log },
        ],
        anchors: [{ kind: 'normalized-rows', value: '1-2' }],
        notes: '定量初版',
      },
    ]);
    const batchEsm = await runFactCheck(['ledger', 'register-batch', esmWs.idxPath, '--stamp'], { input: makeBatchPayload(esmWs.hashes) });
    const batchCli = runSubproc(['ledger', 'register-batch', cliWs.idxPath, '--stamp'], { input: makeBatchPayload(cliWs.hashes) });
    assert.equal(batchEsm.code, 0, `ESM register-batch failed: ${batchEsm.stderr}\n${batchEsm.stdout}`);
    assert.equal(batchCli.code, 0, `CLI register-batch failed: ${batchCli.stderr}\n${batchCli.stdout}`);
    assert.equal(readFileSync(esmWs.idxPath, 'utf8'), readFileSync(cliWs.idxPath, 'utf8'));

    const docAfterBatch = JSON.parse(readFileSync(esmWs.idxPath, 'utf8'));
    const tableSrc = docAfterBatch.sources.find((s) => s.source_id === 'src-table-rep');
    assert.equal(tableSrc.audit_layer.analysis_artifacts.length, 3);
    assert.equal(tableSrc.audit_layer.analysis_artifacts[2].role, 'repair_log');
    assert.equal(tableSrc.audit_layer.analysis_artifacts[2].sha256, esmWs.hashes.log);

    // 3a. Re-running `register` updating notes/role WITHOUT `--mode` or `--analysis-artifacts` preserves existing repaired artifacts & audit_layer
    const updNoModeArgs = (idxPath) => [
      'ledger', 'register', idxPath,
      '--id', 'src-corpus-rep',
      '--path', 'raw/dirty.csv',
      '--kind', 'corpus',
      '--role', '更新后的评论导出角色',
      '--provenance', 'source',
      '--notes', '补充了人工核对说明',
      '--stamp',
    ];
    const upd1Esm = await runFactCheck(updNoModeArgs(esmWs.idxPath));
    const upd1Cli = runSubproc(updNoModeArgs(cliWs.idxPath));
    assert.equal(upd1Esm.code, 0, `ESM update without --mode failed: ${upd1Esm.stderr}\n${upd1Esm.stdout}`);
    assert.equal(upd1Cli.code, 0, `CLI update without --mode failed: ${upd1Cli.stderr}\n${upd1Cli.stdout}`);
    const afterUpd1 = JSON.parse(readFileSync(esmWs.idxPath, 'utf8')).sources.find((s) => s.source_id === 'src-corpus-rep');
    assert.equal(afterUpd1.role, '更新后的评论导出角色');
    assert.equal(afterUpd1.notes, '补充了人工核对说明');
    assert.equal(afterUpd1.audit_layer.mode, 'normalized_corpus');
    assert.equal(afterUpd1.audit_layer.method, 'quali-ingest/1.0 | repaired_from: 移除拼接重复表头');
    assert.deepEqual(afterUpd1.audit_layer.analysis_artifacts, corpusSrc.audit_layer.analysis_artifacts);
    assert.deepEqual(afterUpd1.anchors, repairedAnchors);

    // 3b. Re-running `register-batch` WITH same mode=normalized_table & audit_path but omitting analysis_artifacts ALSO preserves repaired artifacts
    const updSameModeBatch = JSON.stringify([
      {
        source_id: 'src-table-rep',
        path: 'raw/dirty.csv',
        kind: 'workbook',
        role: '更新后的渠道表角色',
        provenance: 'source',
        mode: 'normalized_table',
        audit_path: 'normalized-table.jsonl',
        notes: '仅改备注不丢修复产物',
      },
    ]);
    const upd2Esm = await runFactCheck(['ledger', 'register-batch', esmWs.idxPath, '--stamp'], { input: updSameModeBatch });
    const upd2Cli = runSubproc(['ledger', 'register-batch', cliWs.idxPath, '--stamp'], { input: updSameModeBatch });
    assert.equal(upd2Esm.code, 0, `${upd2Esm.stderr}\n${upd2Esm.stdout}`);
    assert.equal(upd2Cli.code, 0, `${upd2Cli.stderr}\n${upd2Cli.stdout}`);
    const afterUpd2 = JSON.parse(readFileSync(esmWs.idxPath, 'utf8')).sources.find((s) => s.source_id === 'src-table-rep');
    assert.equal(afterUpd2.role, '更新后的渠道表角色');
    assert.equal(afterUpd2.notes, '仅改备注不丢修复产物');
    assert.deepEqual(afterUpd2.audit_layer.analysis_artifacts, tableSrc.audit_layer.analysis_artifacts);

    // 3c. Explicit audit_layer reset (`--mode source_file` or `--analysis-artifacts null`) clears analysis_artifacts cleanly
    const resetClearRes = await runFactCheck([
      'ledger', 'register', esmWs.idxPath,
      '--id', 'src-table-rep',
      '--path', 'raw/dirty.csv',
      '--kind', 'workbook',
      '--role', '显式重置为原文件模式',
      '--provenance', 'source',
      '--mode', 'source_file',
      '--stamp',
    ]);
    assert.equal(resetClearRes.code, 0, `${resetClearRes.stderr}\n${resetClearRes.stdout}`);
    const afterReset = JSON.parse(readFileSync(esmWs.idxPath, 'utf8')).sources.find((s) => s.source_id === 'src-table-rep');
    assert.equal(afterReset.audit_layer.mode, 'source_file');
    assert.equal(afterReset.audit_layer.analysis_artifacts, undefined);

    // 4. Reject invalid repaired registrations: wrong artifact sha256, incomplete repair roles, empty log, in-place symlink
    const badHashRes = await runFactCheck([
      'ledger', 'register', esmWs.idxPath,
      '--id', 'bad-hash-rep',
      '--path', 'raw/dirty.csv',
      '--kind', 'corpus',
      '--role', '伪造哈希',
      '--provenance', 'source',
      '--mode', 'normalized_corpus',
      '--audit-path', 'normalized-corpus.jsonl',
      '--analysis-artifacts', JSON.stringify([
        { role: 'repaired_working_file', path: '../work/clean.csv', sha256: esmWs.hashes.working },
        { role: 'repair_script', path: '../work/repair.py', sha256: esmWs.hashes.script },
        { role: 'repair_log', path: '../work/repair-log.md', sha256: '0'.repeat(64) },
      ]),
    ]);
    assert.notEqual(badHashRes.code, 0, 'register MUST reject mismatched caller-supplied sha256 on repair_log');

    const incompleteRolesRes = await runFactCheck([
      'ledger', 'register', esmWs.idxPath,
      '--id', 'bad-incomplete-rep',
      '--path', 'raw/dirty.csv',
      '--kind', 'corpus',
      '--role', '缺日志角色',
      '--provenance', 'source',
      '--mode', 'normalized_corpus',
      '--audit-path', 'normalized-corpus.jsonl',
      '--analysis-artifacts', JSON.stringify([
        { role: 'repaired_working_file', path: '../work/clean.csv' },
        { role: 'repair_script', path: '../work/repair.py' },
      ]),
    ]);
    assert.notEqual(incompleteRolesRes.code, 0, 'register MUST reject repaired analysis_artifacts missing repair_log');

    writeFileSync(join(esmWs.base, 'work', 'empty-log.md'), '   \n', 'utf8');
    const emptyLogRes = await runFactCheck([
      'ledger', 'register', esmWs.idxPath,
      '--id', 'bad-empty-log',
      '--path', 'raw/dirty.csv',
      '--kind', 'corpus',
      '--role', '空修复日志',
      '--provenance', 'source',
      '--mode', 'normalized_corpus',
      '--audit-path', 'normalized-corpus.jsonl',
      '--analysis-artifacts', JSON.stringify([
        { role: 'repaired_working_file', path: '../work/clean.csv' },
        { role: 'repair_script', path: '../work/repair.py' },
        { role: 'repair_log', path: '../work/empty-log.md' },
      ]),
    ]);
    assert.notEqual(emptyLogRes.code, 0, 'register MUST reject empty repair_log');

    symlinkSync(join(esmWs.base, 'raw', 'dirty.csv'), join(esmWs.base, 'work', 'inplace-alias.csv'));
    const inPlaceRes = await runFactCheck([
      'ledger', 'register', esmWs.idxPath,
      '--id', 'bad-inplace-rep',
      '--path', 'raw/dirty.csv',
      '--kind', 'corpus',
      '--role', '原地改原件别名',
      '--provenance', 'source',
      '--mode', 'normalized_corpus',
      '--audit-path', 'normalized-corpus.jsonl',
      '--analysis-artifacts', JSON.stringify([
        { role: 'repaired_working_file', path: '../work/inplace-alias.csv' },
        { role: 'repair_script', path: '../work/repair.py' },
        { role: 'repair_log', path: '../work/repair-log.md' },
      ]),
    ]);
    assert.notEqual(inPlaceRes.code, 0, 'register MUST reject repaired_working_file pointing to raw origin via symlink');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 6.2 (Ticket #03): ledger validate --strict-files & fact-check gate strictly enforce repaired lineage disk existence and SHA-256 integrity (direct & transitive)', async () => {
  const { createHash } = await import('node:crypto');
  const { unlinkSync } = await import('node:fs');
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');

  const dir = mkdtempSync(join(tmpdir(), 'fc-repaired-gate-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    mkdirSync(join(dir, 'work'), { recursive: true });
    mkdirSync(join(dir, 'run'), { recursive: true });
    mkdirSync(join(dir, 'downstream', 'raw'), { recursive: true });

    const dirtyRaw = 'id,comment,amount\n1,续航给力,1200\nid,comment,amount\n2,充电快,800\n';
    const cleanWork = 'id,comment,amount\n1,续航给力,1200\n2,充电快,800\n';
    const repairScript = '#!/usr/bin/env python3\nprint("strip repeated header")\n';
    const repairLog = '# Repair Log\n\n- Stripped duplicate header at line 3.\n';
    const normCorpus = '{"record_id":"r1","text":"续航给力","amount":1200}\n{"record_id":"r2","text":"充电快","amount":800}\n';
    const normTable = '{"record_id":"r1","amount":1200}\n{"record_id":"r2","amount":800}\n';

    const rawPath = join(dir, 'raw', 'dirty.csv');
    const cleanPath = join(dir, 'work', 'clean.csv');
    const scriptPath = join(dir, 'work', 'repair.py');
    const logPath = join(dir, 'work', 'repair-log.md');
    const corpusPath = join(dir, 'run', 'normalized-corpus.jsonl');
    const tablePath = join(dir, 'run', 'normalized-table.jsonl');

    const restoreDiskFiles = () => {
      writeFileSync(rawPath, dirtyRaw, 'utf8');
      writeFileSync(cleanPath, cleanWork, 'utf8');
      writeFileSync(scriptPath, repairScript, 'utf8');
      writeFileSync(logPath, repairLog, 'utf8');
      writeFileSync(corpusPath, normCorpus, 'utf8');
      writeFileSync(tablePath, normTable, 'utf8');
    };
    restoreDiskFiles();

    const idxPath = join(dir, 'run', 'source-index.json');
    await runFactCheck(['ledger', 'init', idxPath, '--source-root', '..']);
    const batchPayload = JSON.stringify([
      {
        source_id: 'src-corpus',
        path: 'raw/dirty.csv',
        kind: 'corpus',
        role: '清洗后评论语料',
        provenance: 'source',
        mode: 'normalized_corpus',
        audit_path: 'normalized-corpus.jsonl',
        audit_method: 'quali-ingest/1.0 | repaired_from: 移除拼接重复表头',
        snapshot_sha256: sha(Buffer.from(cleanWork, 'utf8')),
        analysis_artifacts: [
          { role: 'repaired_working_file', path: '../work/clean.csv' },
          { role: 'repair_script', path: '../work/repair.py' },
          { role: 'repair_log', path: '../work/repair-log.md' },
        ],
        anchors: [
          { kind: 'corpus-lines', value: '1-2' },
          { kind: 'repaired-working-file', value: 'work/clean.csv' },
          { kind: 'repair-script', value: 'work/repair.py' },
          { kind: 'repair-log', value: 'work/repair-log.md' },
        ],
      },
      {
        source_id: 'src-table',
        path: 'raw/dirty.csv',
        kind: 'workbook',
        role: '清洗后观测表',
        provenance: 'source',
        mode: 'normalized_table',
        audit_path: 'normalized-table.jsonl',
        audit_method: 'quanti-normalize/1.0 | repaired_from: 移除拼接重复表头',
        snapshot_sha256: sha(Buffer.from(cleanWork, 'utf8')),
        analysis_artifacts: [
          { role: 'repaired_working_file', path: '../work/clean.csv' },
          { role: 'repair_script', path: '../work/repair.py' },
          { role: 'repair_log', path: '../work/repair-log.md' },
        ],
      },
    ]);
    const regRes = await runFactCheck(['ledger', 'register-batch', idxPath, '--stamp', '--strict-files'], { input: batchPayload });
    assert.equal(regRes.code, 0, `${regRes.stderr}\n${regRes.stdout}`);
    const cleanIdxRaw = readFileSync(idxPath, 'utf8');
    const cleanIdxDoc = JSON.parse(cleanIdxRaw);

    // Prepare deliverable + surface + fact-audit directly against run/source-index.json
    const draftPath = join(dir, 'run', 'deliverable.md');
    writeFileSync(draftPath, '# 结论\n\n核心销售额 1200 元，次席 800 元。\n', 'utf8');
    const surfPath = join(dir, 'run', 'surface.json');
    const surfRes = await runFactCheck(['surface', draftPath, '--source-index', idxPath, '--out', surfPath]);
    assert.equal(surfRes.code, 0, surfRes.stderr);

    const auditPath = join(dir, 'run', 'fact-audit.json');
    const writeAuditForIdx = (indexSha) => {
      writeFileSync(auditPath, JSON.stringify({
        contract_version: 'fact-audit/1.1.0',
        artifact: { path: 'deliverable.md', sha256: surfRes.out.artifact.sha256 },
        source_index: { path: 'source-index.json', index_sha256: indexSha, read_at: '2026-12-11' },
        surface: { path: 'surface.json', sha256: surfRes.out.surface_sha256, unmatched_count: 0 },
        checker: 'hardening.test',
        checked_at: '2026-12-11',
        blind_spots: [],
        suspects: [],
      }, null, 2), 'utf8');
    };
    writeAuditForIdx(cleanIdxDoc.index_sha256);

    // Baseline clean validate --strict-files & gate MUST pass
    assert.equal((await runFactCheck(['ledger', 'validate', idxPath, '--strict-files'])).code, 0);
    assert.equal((await runFactCheck(['gate', auditPath])).code, 0);

    // Also set up a downstream project importing verified_analysis from `run/` to verify transitive gate enforcement
    writeFileSync(join(dir, 'run', 'analysis-report.md'), '# 分析\n\n总额 2000 元。\n', 'utf8');
    writeFileSync(join(dir, 'run', 'analysis-results.json'), JSON.stringify({ total: 2000 }), 'utf8');
    writeFileSync(join(dir, 'run', 'verified-analysis.json'), JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'va-repaired',
      report_path: 'analysis-report.md',
      kind: 'document',
      role: '基于清洗源的分析结果',
      method: 'planners-quanti-box/v3',
      source_index: 'source-index.json',
      derived_from_sources: ['src-corpus', 'src-table'],
      analysis_artifacts: [{ role: 'results', path: 'analysis-results.json' }],
    }, null, 2), 'utf8');

    const downIdx = join(dir, 'downstream', 'source-index.json');
    await runFactCheck(['ledger', 'init', downIdx, '--source-root', 'raw']);
    const impRes = await runFactCheck(['ledger', 'import-analysis', downIdx, '--from-analysis', join(dir, 'run'), '--stamp', '--strict-files']);
    assert.equal(impRes.code, 0, `${impRes.stderr}\n${impRes.stdout}`);
    const downIdxDoc = JSON.parse(readFileSync(downIdx, 'utf8'));
    const downDraft = join(dir, 'downstream', 'deck.md');
    writeFileSync(downDraft, '# 提案\n\n总额 2000 元。\n', 'utf8');
    const downSurfPath = join(dir, 'downstream', 'surface.json');
    const downSurf = (await runFactCheck(['surface', downDraft, '--source-index', downIdx, '--out', downSurfPath])).out;
    const downAuditPath = join(dir, 'downstream', 'fact-audit.json');
    writeFileSync(downAuditPath, JSON.stringify({
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'deck.md', sha256: downSurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: downIdxDoc.index_sha256, read_at: '2026-12-11' },
      surface: { path: 'surface.json', sha256: downSurf.surface_sha256, unmatched_count: 0 },
      checker: 'hardening.test',
      checked_at: '2026-12-11',
      blind_spots: [],
      suspects: [],
    }, null, 2), 'utf8');
    assert.equal((await runFactCheck(['gate', downAuditPath])).code, 0, 'clean downstream gate must pass');

    const assertBlockedBoth = async (label, expectedCode) => {
      const valStrict = await runFactCheck(['ledger', 'validate', idxPath, '--strict-files']);
      assert.notEqual(valStrict.code, 0, `${label}: validate --strict-files MUST fail`);
      const valCodes = (valStrict.out?.errors || []).map((e) => e.code);
      assert.ok(valCodes.includes(expectedCode), `${label}: expected ${expectedCode} in validate --strict-files, got ${JSON.stringify(valStrict.out?.errors)}`);

      const gateDirect = await runFactCheck(['gate', auditPath]);
      assert.notEqual(gateDirect.code, 0, `${label}: direct gate MUST fail`);
      const gateMsg = JSON.stringify(gateDirect.out?.errors || []);
      assert.ok(gateMsg.includes(expectedCode), `${label}: expected ${expectedCode} in direct gate errors, got ${gateMsg}`);
    };

    // Negative 1: Missing repair-log.md, repair.py, clean.csv on disk
    for (const [targetFile, expectedCode, label] of [
      [logPath, 'repaired_log_missing', 'deleted repair-log.md'],
      [scriptPath, 'repaired_script_missing', 'deleted repair.py'],
      [cleanPath, 'repaired_working_file_missing', 'deleted repaired working file'],
    ]) {
      restoreDiskFiles();
      writeFileSync(idxPath, cleanIdxRaw, 'utf8');
      writeAuditForIdx(cleanIdxDoc.index_sha256);
      unlinkSync(targetFile);
      await assertBlockedBoth(label, expectedCode);

      // Downstream transitive gate must ALSO fail when upstream repair artifact is deleted!
      const downGate = await runFactCheck(['gate', downAuditPath]);
      assert.notEqual(downGate.code, 0, `${label}: transitive downstream gate MUST also fail`);
    }

    // Negative 2: Byte tampering / SHA-256 drift on repair-log.md, repair.py, clean.csv
    for (const [targetFile, mutatedContent, expectedCode, label] of [
      [logPath, `${repairLog}\n- stealth edit\n`, 'repaired_log_hash_mismatch', 'tampered repair-log.md'],
      [scriptPath, `${repairScript}# tampered\n`, 'repaired_script_hash_mismatch', 'tampered repair.py'],
      [cleanPath, `${cleanWork}3,伪造,999\n`, 'repaired_working_file_hash_mismatch', 'tampered repaired working file'],
    ]) {
      restoreDiskFiles();
      writeFileSync(idxPath, cleanIdxRaw, 'utf8');
      writeAuditForIdx(cleanIdxDoc.index_sha256);
      writeFileSync(targetFile, mutatedContent, 'utf8');
      await assertBlockedBoth(label, expectedCode);

      const downGate = await runFactCheck(['gate', downAuditPath]);
      assert.notEqual(downGate.code, 0, `${label}: transitive downstream gate MUST also fail`);
    }

    // Negative 3: Hand-edited source-index.json dropping repair_log from analysis_artifacts (even if re-stamped without --strict-files!)
    restoreDiskFiles();
    const droppedDoc = JSON.parse(cleanIdxRaw);
    droppedDoc.sources[0].audit_layer.analysis_artifacts = droppedDoc.sources[0].audit_layer.analysis_artifacts.filter(
      (a) => a.role !== 'repair_log',
    );
    droppedDoc.index_sha256 = computeIndexSha256(droppedDoc);
    writeFileSync(idxPath, JSON.stringify(droppedDoc, null, 2) + '\n', 'utf8');
    const droppedSurf = (await runFactCheck(['surface', draftPath, '--source-index', idxPath, '--out', surfPath])).out;
    writeFileSync(auditPath, JSON.stringify({
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'deliverable.md', sha256: droppedSurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: droppedDoc.index_sha256, read_at: '2026-12-11' },
      surface: { path: 'surface.json', sha256: droppedSurf.surface_sha256, unmatched_count: 0 },
      checker: 'hardening.test',
      checked_at: '2026-12-11',
      blind_spots: [],
      suspects: [],
    }, null, 2), 'utf8');
    await assertBlockedBoth('dropped repair_log from analysis_artifacts', 'repaired_log_missing');

    // Negative 4: Empty repair-log.md even with matching SHA-256 in source-index.json -> blocked with repaired_log_empty
    restoreDiskFiles();
    writeFileSync(logPath, '   \n', 'utf8');
    const emptyLogSha = sha(readFileSync(logPath));
    const emptyLogDoc = JSON.parse(cleanIdxRaw);
    for (const s of emptyLogDoc.sources) {
      const logArt = s.audit_layer.analysis_artifacts.find((a) => a.role === 'repair_log');
      if (logArt) logArt.sha256 = emptyLogSha;
    }
    emptyLogDoc.index_sha256 = computeIndexSha256(emptyLogDoc);
    writeFileSync(idxPath, JSON.stringify(emptyLogDoc, null, 2) + '\n', 'utf8');
    const emptySurf = (await runFactCheck(['surface', draftPath, '--source-index', idxPath, '--out', surfPath])).out;
    writeFileSync(auditPath, JSON.stringify({
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'deliverable.md', sha256: emptySurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: emptyLogDoc.index_sha256, read_at: '2026-12-11' },
      surface: { path: 'surface.json', sha256: emptySurf.surface_sha256, unmatched_count: 0 },
      checker: 'hardening.test',
      checked_at: '2026-12-11',
      blind_spots: [],
      suspects: [],
    }, null, 2), 'utf8');
    await assertBlockedBoth('whitespace-only repair-log.md', 'repaired_log_empty');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 6.3 (Ticket #03): surface recursively inspects cross-project upstream_source_index (even when upstream_provenance is omitted or stale) and auto-creates missing --out parent directories', async () => {
  const { spawnSync } = await import('node:child_process');
  const cliScript = resolve(HERE, '..', 'scripts', 'fact-check.mjs');

  const dir = mkdtempSync(join(tmpdir(), 'fc-surface-cross-hop-'));
  try {
    // 1. Auto-mkdir for `surface --out nested/a/b/surface.json` (both ESM and CLI parity)
    const simpleMd = join(dir, 'simple.md');
    writeFileSync(simpleMd, '销量 420 台。\n', 'utf8');
    const nestedEsmOut = join(dir, 'nested-esm', 'deep', 'sub', 'surface.json');
    const nestedCliOut = join(dir, 'nested-cli', 'deep', 'sub', 'surface.json');

    const esmMk = await runFactCheck(['surface', simpleMd, '--out', nestedEsmOut]);
    const cliMk = spawnSync(process.execPath, [cliScript, 'surface', simpleMd, '--out', nestedCliOut], { encoding: 'utf8' });
    assert.equal(esmMk.code, 0, `ESM surface --out nested dir failed: ${esmMk.stderr}`);
    assert.equal(cliMk.status, 0, `CLI surface --out nested dir failed: ${cliMk.stderr}`);
    assert.equal(existsSync(nestedEsmOut), true);
    assert.equal(existsSync(nestedCliOut), true);

    // 2. 1-hop cross-project verified_analysis with omitted OR stale upstream_provenance
    const upDir = join(dir, 'upstream');
    const downDir = join(dir, 'downstream');
    mkdirSync(join(upDir, 'raw'), { recursive: true });
    mkdirSync(downDir, { recursive: true });

    writeFileSync(join(upDir, 'raw', 'good.md'), '销量 100 台。\n', 'utf8');
    writeFileSync(join(upDir, 'raw', 'sum.md'), '二手摘要 777 台。\n', 'utf8');
    writeFileSync(join(upDir, 'results.json'), JSON.stringify({ tainted_metric: 777, unread_metric: 888, excl_metric: 999, clean_metric: 555 }), 'utf8');
    writeFileSync(join(downDir, 'results.json'), JSON.stringify({ tainted_metric: 777, unread_metric: 888, excl_metric: 999, clean_metric: 555 }), 'utf8');

    const upIdxPath = join(upDir, 'source-index.json');
    writeFileSync(upIdxPath, JSON.stringify({
      contract_version: 'source-index/3.0.0',
      source_root: 'raw',
      index_sha256: null,
      sources: [
        {
          source_id: 'src-good',
          origin: { path: 'good.md', sha256: null },
          kind: 'document',
          role: '合法原件',
          provenance: 'source',
          audit_layer: { mode: 'source_file' },
          coverage: { status: 'full' },
        },
        {
          source_id: 'src-sum',
          origin: { path: 'sum.md', sha256: null },
          kind: 'document',
          role: '无原件摘要',
          provenance: 'unverified_summary',
          audit_layer: { mode: 'source_file' },
          coverage: { status: 'full' },
        },
        {
          source_id: 'src-unread',
          origin: { path: 'missing.mp4', sha256: null },
          kind: 'media',
          coverage: { status: 'unread', reason: '未转写', impact_if_incomplete: '缺访谈' },
        },
        {
          source_id: 'src-excl',
          origin: { path: 'out.csv', sha256: null },
          kind: 'workbook',
          coverage: { status: 'excluded', reason: '排除', impact_if_incomplete: '缺海外' },
        },
      ],
      blind_spots: [],
    }, null, 2), 'utf8');

    const draftPath = join(downDir, 'deck.md');
    writeFileSync(draftPath, '指标分别为 777 台、888 台、999 台与 555 台。\n', 'utf8');

    const checkScenario = async (label, derivedFromSources, extraAuditLayer = {}) => {
      const downIdxPath = join(downDir, `idx-${label}.json`);
      writeFileSync(downIdxPath, JSON.stringify({
        contract_version: 'source-index/3.0.0',
        source_root: '.',
        index_sha256: null,
        sources: [
          {
            source_id: `va-${label}`,
            origin: { path: 'results.json', sha256: null },
            kind: 'document',
            role: '跨项目分析结果',
            provenance: 'verified_derived',
            audit_layer: {
              mode: 'verified_analysis',
              analysis_artifacts: ['results.json'],
              derived_from_sources: derivedFromSources,
              upstream_source_index: '../upstream/source-index.json',
              ...extraAuditLayer,
            },
            coverage: { status: 'full' },
          },
        ],
        blind_spots: [],
      }, null, 2), 'utf8');
      const res = await runFactCheck(['surface', draftPath, '--source-index', downIdxPath]);
      assert.equal(res.code, 0, `${label} surface failed: ${res.stderr}`);
      return (res.out?.unmatched_in_sources || []).map((u) => u.surface);
    };

    // Clean upstream ['src-good'] without upstream_provenance -> numbers ARE admitted into pool
    const cleanOrphans = await checkScenario('clean', ['src-good']);
    assert.deepEqual(cleanOrphans, [], 'clean cross-project verified_analysis must admit verified numbers into pool');

    // Omitted upstream_provenance + upstream unverified_summary -> MUST be excluded from pool
    const omittedSumOrphans = await checkScenario('omitted-sum', ['src-good', 'src-sum']);
    assert.deepEqual(omittedSumOrphans.sort(), ['555', '777', '888', '999'], 'omitted upstream_provenance with upstream unverified_summary MUST exclude verified_analysis');

    // Stale cached upstream_provenance: ['source'] + actual upstream unverified_summary -> MUST be excluded
    const staleSumOrphans = await checkScenario('stale-sum', ['src-good', 'src-sum'], { upstream_provenance: ['source'] });
    assert.deepEqual(staleSumOrphans.sort(), ['555', '777', '888', '999'], 'stale upstream_provenance cache MUST NOT override actual upstream unverified_summary');

    // Omitted or stale upstream_provenance + upstream unread -> MUST be excluded
    const unreadOrphans = await checkScenario('stale-unread', ['src-good', 'src-unread'], { upstream_provenance: ['source'] });
    assert.deepEqual(unreadOrphans.sort(), ['555', '777', '888', '999'], 'cross-project verified_analysis with unread upstream MUST be excluded');

    // Omitted or stale upstream_provenance + upstream excluded -> MUST be excluded
    const exclOrphans = await checkScenario('omitted-excl', ['src-good', 'src-excl']);
    assert.deepEqual(exclOrphans.sort(), ['555', '777', '888', '999'], 'cross-project verified_analysis with excluded upstream MUST be excluded');

    // 3. 2-hop cross-project recursion: hop0 (excluded or summary) -> hop1 (omits upstream_provenance) -> hop2 (omits upstream_provenance)
    const hop0 = join(dir, 'hop0');
    const hop1 = join(dir, 'hop1');
    const hop2 = join(dir, 'hop2');
    mkdirSync(hop0, { recursive: true });
    mkdirSync(hop1, { recursive: true });
    mkdirSync(hop2, { recursive: true });
    writeFileSync(join(hop2, 'hop2-res.json'), JSON.stringify({ deep_tainted: 6543 }), 'utf8');
    writeFileSync(join(hop1, 'hop1-res.json'), JSON.stringify({ deep_tainted: 6543 }), 'utf8');
    writeFileSync(join(hop0, 'source-index.json'), JSON.stringify({
      contract_version: 'source-index/2.1.0',
      source_root: '.',
      index_sha256: null,
      sources: [{
        source_id: 'src-legacy-sum',
        origin: { path: 's.md', sha256: null },
        kind: 'document',
        role: '旧版摘要',
        provenance: 'summary',
        audit_layer: { mode: 'source_file' },
        coverage: { status: 'full' },
      }],
      blind_spots: [],
    }, null, 2), 'utf8');
    writeFileSync(join(hop1, 'source-index.json'), JSON.stringify({
      contract_version: 'source-index/3.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [{
        source_id: 'va-hop1',
        origin: { path: 'hop1-res.json', sha256: null },
        kind: 'document',
        role: '一跳分析',
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          analysis_artifacts: ['hop1-res.json'],
          derived_from_sources: ['src-legacy-sum'],
          upstream_source_index: { path: '../hop0/source-index.json' },
        },
        coverage: { status: 'full' },
      }],
      blind_spots: [],
    }, null, 2), 'utf8');
    const hop2Idx = join(hop2, 'source-index.json');
    writeFileSync(hop2Idx, JSON.stringify({
      contract_version: 'source-index/3.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [{
        source_id: 'va-hop2',
        origin: { path: 'hop2-res.json', sha256: null },
        kind: 'document',
        role: '二跳分析',
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          analysis_artifacts: ['hop2-res.json'],
          derived_from_sources: ['va-hop1'],
          upstream_source_index: '../hop1/source-index.json',
        },
        coverage: { status: 'full' },
      }],
      blind_spots: [],
    }, null, 2), 'utf8');
    const hop2Draft = join(hop2, 'draft.md');
    writeFileSync(hop2Draft, '深层结论数值 6543 台。\n', 'utf8');
    const hop2Res = await runFactCheck(['surface', hop2Draft, '--source-index', hop2Idx]);
    assert.equal(hop2Res.code, 0);
    assert.deepEqual(
      (hop2Res.out?.unmatched_in_sources || []).map((u) => u.surface),
      ['6543'],
      '2-hop recursive taint from legacy 2.1.0 summary MUST exclude hop2 verified_analysis numbers',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 6.4 (Ticket #03): README & architecture document scripts/api.mjs ESM seam and entire package has zero forbidden glossary terms', async () => {
  const skillRoot = resolve(HERE, '..');
  const readmeText = readFileSync(join(skillRoot, 'README.md'), 'utf8');
  const archText = readFileSync(join(skillRoot, 'references', 'architecture.md'), 'utf8');

  // 1. In-process ESM interface documented in README directory tree & architecture module/seam tables
  assert.match(readmeText, /api\.mjs/, 'README.md directory structure must document scripts/api.mjs');
  assert.match(archText, /scripts\/api\.mjs/, 'references/architecture.md must document scripts/api.mjs');
  assert.match(archText, /runFactCheck/, 'references/architecture.md must document runFactCheck ESM entry');

  // 2. CLI --help and retired contract error output must not emit forbidden terms
  const helpRes = await runFactCheck(['--help']);
  assert.equal(helpRes.code, 0);

  // Build forbidden list programmatically so this file itself never contains literal forbidden tokens if scanned
  const forbiddenTerms = [
    ['四条', '护', '栏'].join(''),
    ['护', '栏'].join(''),
    ['闸', '门'].join(''),
    ['防', '线'].join(''),
    ['围', '栏'].join(''),
    ['软', '警告'].join(''),
    ['建议', '检查'].join(''),
    ['账', '本'].join(''),
    ['账', '目'].join(''),
    ['审计', '底账'].join(''),
    ['审计', '副本'].join(''),
    ['原件', '替代品'].join(''),
    ['来源', '索引'].join(''),
    ['源', '索引'].join(''),
    ['资料', '目录'].join(''),
    ['引用', '清单'].join(''),
    ['工作', '稿'].join(''),
    ['带锚点', '稿'].join(''),
    ['Storyline ', '工作台'].join(''),
    ['核查', '工作台'].join(''),
    ['文字', '工作台'].join(''),
    ['编码', '语料'].join(''),
  ];

  const walkFiles = (dirPath) => {
    const out = [];
    for (const ent of readdirSync(dirPath, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const full = join(dirPath, ent.name);
      if (ent.isDirectory()) out.push(...walkFiles(full));
      else if (ent.isFile()) out.push(full);
    }
    return out;
  };

  const violations = [];
  for (const filePath of walkFiles(skillRoot)) {
    const rel = filePath.slice(skillRoot.length + 1).split('\\').join('/');
    const text = readFileSync(filePath, 'utf8');
    const lines = text.split('\n');
    lines.forEach((line, idx) => {
      if (rel === 'GLOSSARY.md' && line.trimStart().startsWith('_Avoid_:')) return;
      for (const badTerm of forbiddenTerms) {
        if (line.includes(badTerm)) {
          violations.push(`${rel}:${idx + 1} [${badTerm}] ${line.trim()}`);
        }
      }
    });
  }

  assert.deepEqual(
    violations,
    [],
    `Found forbidden glossary terms in planners-fact-check:\n${violations.slice(0, 25).join('\n')}`,
  );
});

test('Slice 6.5 (Code Review): same-ledger verified_analysis with dangling derived_from_sources is excluded from surface pool', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-same-ledger-dangling-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'report.md'), '汇总数字 7391 台。\n', 'utf8');
    writeFileSync(join(dir, 'results.json'), '{"sales":7391}', 'utf8');
    const repSha = (await runFactCheck(['surface', join(dir, 'report.md')])).out.artifact.sha256;
    const idxPath = join(dir, 'source-index.json');
    const doc = {
      contract_version: 'source-index/3.0.0',
      source_root: 'raw',
      index_sha256: null,
      sources: [{
        source_id: 'va-dangling',
        origin: { path: '../report.md', sha256: repSha },
        kind: 'document',
        role: '悬挂血统分析',
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          method: 'test-box/v1',
          analysis_artifacts: ['results.json'],
          derived_from_sources: ['nonexistent-src'],
        },
        coverage: { status: 'full' },
      }],
      blind_spots: [],
    };
    doc.index_sha256 = computeIndexSha256(doc);
    writeFileSync(idxPath, JSON.stringify(doc, null, 2), 'utf8');

    const mdPath = join(dir, 'deck.md');
    writeFileSync(mdPath, '结论 7391 台。\n', 'utf8');
    const surf = await runFactCheck(['surface', mdPath, '--source-index', idxPath]);
    assert.equal(surf.code, 0, `${surf.stderr} ${surf.stdout}`);
    assert.deepEqual(
      (surf.out?.unmatched_in_sources || []).map((u) => u.surface),
      ['7391'],
      'same-ledger verified_analysis with missing derived_from_sources MUST NOT pass pre-scan as eligible',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
