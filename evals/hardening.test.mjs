import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFactCheck as runFactCheckApi } from '../scripts/api.mjs';
import { withFileLock, withFileLockSync } from '../scripts/lib/atomic-io.mjs';
import { evalSafeFormula, verifyDerivedCheck } from '../scripts/lib/derived-calc.mjs';
import { computeIndexSha256 } from '../scripts/lib/json-hash.mjs';
import { computeProvenanceCeiling, validateSourceIndexDoc } from '../scripts/lib/source-index-core.mjs';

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
    const surfaces = (res.out?.numbers || []).map((c) => c.surface);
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
      contract_version: 'source-index/4.0.0',
      source_root: 'raw',
      index_sha256: null,
      sources: [{
        source_id: 'src-1',
        origin: { path: 'src.md', sha256: null },
        provenance: 'source',
        audit_layer: { mode: 'source_file' },
        coverage: { status: 'full' },
        meta: { kind: 'document', role: '数据源' },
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
    const standaloneRes = await runFactCheck(['surface', md]);
    assert.equal(standaloneRes.code, 0, standaloneRes.stderr);
    const cands = (standaloneRes.out?.numbers || []).map((c) => c.surface);
    const orphans = (res.out?.unmatched_in_sources || []).map((u) => u.surface);

    assert.ok(cands.includes('-15'), `expected -15 in numbers: ${JSON.stringify(cands)}`);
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
    const line3 = (standaloneRes.out?.numbers || []).filter((c) => c.line === 3).map((c) => c.surface);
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
    const surfaces = (res.out?.numbers || []).map((c) => c.surface);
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

test('Slice 2: fixed NUMBER_RE boundaries block alphanumeric identifiers and preserve negatives, ranges, scale suffixes, and generic Mermaid fences', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-surf-boundaries-'));
  try {
    const md = join(dir, 'tokens.md');
    writeFileSync(
      md,
      [
        '面向 B2B 客户部署 5G 专网，在 Q3 完成 P07 与 H1 里程碑，升级 v2 与 SKU01，接入 GPT-4 应对 COVID-19 后的 ISO-9001 复审（参考 fig-03、UTF-8、v2.1.0、12km）。',
        '实测指标：同比 -12%，毛利 −3.5%，样本120人，占比65％，营收1,200.5万，跨年2024,2025，周期2020-2025，客单12k/15K，流量1.5w/2.5W，千人规模3千，总盘4亿。Total is 42.',
        '```mermaid',
        'flowchart LR',
        '  A["节点1: 9999"] --> B["节点2: 8888"]',
        '```',
      ].join('\r\n') + '\r\n',
      'utf8',
    );
    const res = await runFactCheck(['surface', md]);
    assert.equal(res.code, 0, res.stderr);
    const nums = res.out?.numbers || [];
    const line1 = nums.filter((n) => n.line === 1);
    assert.deepEqual(line1, [], `alphanumeric identifiers on line 1 must not leak any numbers, got ${JSON.stringify(line1)}`);
    const line3to6 = nums.filter((n) => n.line >= 3);
    assert.deepEqual(line3to6, [], `generic mermaid fence with CRLF must be masked, got ${JSON.stringify(line3to6)}`);

    const line2Pairs = nums.filter((n) => n.line === 2).map((n) => [n.surface, n.unit]);
    assert.deepEqual(line2Pairs, [
      ['-12', 'pct'],
      ['−3.5', 'pct'],
      ['120', 'none'],
      ['65', 'pct'],
      ['1,200.5', 'wan'],
      ['2024', 'none'],
      ['2025', 'none'],
      ['2020', 'none'],
      ['12', 'qian'],
      ['15', 'qian'],
      ['1.5', 'wan'],
      ['2.5', 'wan'],
      ['3', 'qian'],
      ['4', 'yi'],
      ['42', 'none'],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 2: fact-surface/2.0.0 emits lean schema without NLP heuristics or CJK_NUM and ignores Chinese idioms', async () => {
  const surfaceMod = await import('../scripts/lib/surface-core.mjs');
  assert.equal(surfaceMod.parseCjkNumberValue, undefined, 'parseCjkNumberValue must be completely removed');
  assert.equal(surfaceMod.SURFACE_CONTRACT_VERSION, 'fact-surface/2.0.0');

  const dir = mkdtempSync(join(tmpdir(), 'fc-surf-v2-contract-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'src.md'), '样本 120 人，营收 1020 万元。\n', 'utf8');
    const idxPath = join(dir, 'source-index.json');
    await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-1', '--path', 'src.md', '--provenance', 'source', '--stamp']);

    const md = join(dir, 'draft.md');
    writeFileSync(
      md,
      [
        '市场格局并非一成不变，千万不要轻信口头判断，几万家门店也无法靠单一策略覆盖全部市场。',
        '受访者表示：“价格是我唯一犹豫的地方”，一定会有更多用户复购，八成受访者认可品质。',
        '样本 120 人，复购占比 65%，计划目标营收 5000 万元。',
      ].join('\n') + '\n',
      'utf8',
    );

    // 1. Standalone mode (without --source-index) emits numbers[] and omits source_index / unmatched_in_sources / candidates
    const standalone = await runFactCheck(['surface', md]);
    assert.equal(standalone.code, 0, standalone.stderr);
    assert.equal(standalone.out.contract_version, 'fact-surface/2.0.0');
    assert.equal(standalone.out.candidates, undefined, 'candidates[] must be removed');
    assert.equal(standalone.out.source_index, undefined, 'source_index must be omitted without --source-index');
    assert.equal(standalone.out.unmatched_in_sources, undefined, 'unmatched_in_sources must be omitted without --source-index');
    assert.deepEqual(standalone.out.counts, { numbers_scanned: 3 });
    assert.deepEqual(
      standalone.out.numbers.map((n) => ({ id: n.id, surface: n.surface, line: n.line, unit: n.unit })),
      [
        { id: 'n1', surface: '120', line: 3, unit: 'none' },
        { id: 'n2', surface: '65', line: 3, unit: 'pct' },
        { id: 'n3', surface: '5000', line: 3, unit: 'wan' },
      ],
    );
    for (const n of standalone.out.numbers) {
      assert.equal(n.class_hint, undefined, 'class_hint must be removed');
      assert.equal(n.matched, undefined, 'matched[] must be removed');
      assert.equal(typeof n.context, 'string');
    }

    // 2. Diff mode (with --source-index) emits unmatched_in_sources[] with uN ids and omits numbers[] / candidates[]
    const outPath = join(dir, 'nested', 'surface.json');
    const diff = await runFactCheck(['surface', md, '--source-index', idxPath, '--out', outPath]);
    assert.equal(diff.code, 0, diff.stderr);
    assert.equal(diff.out.contract_version, 'fact-surface/2.0.0');
    assert.equal(diff.out.candidates, undefined, 'candidates[] must be removed');
    assert.equal(diff.out.numbers, undefined, 'numbers[] must be omitted when --source-index is provided');
    assert.deepEqual(diff.out.counts, { numbers_scanned: 3, unmatched_in_sources: 2 });
    assert.deepEqual(
      diff.out.unmatched_in_sources.map((u) => ({ id: u.id, surface: u.surface, line: u.line, unit: u.unit })),
      [
        { id: 'u1', surface: '65', line: 3, unit: 'pct' },
        { id: 'u2', surface: '5000', line: 3, unit: 'wan' },
      ],
    );
    assert.match(diff.out.surface_sha256, /^[a-f0-9]{64}$/);
    assert.equal(existsSync(outPath), true, '--out file must be written');
    assert.deepEqual(JSON.parse(readFileSync(outPath, 'utf8')), diff.out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 2: structured JSON removes metrics-ledger division and filters technical keys by generic suffix + minimal universal rules', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-surf-techkeys-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'base.md'), '基础记录。\n', 'utf8');
    writeFileSync(
      join(dir, 'analysis.json'),
      JSON.stringify({
        metrics: [
          { metric_id: '90001', numerator: 3, denominator: 8 },
          { metric_id: '90002', value: 0.4 },
        ],
        batch_ids: ['10101', '10102'],
        payload_sha256: '1111111111111111',
        entry_hash: '121212',
        content_md5: '131313',
        blob_sha1: '141414',
        frame_checksum: '151515',
        body_digest: '161616',
        exported_at: '2026-07-08T17:18:19Z',
        model_version: '19.2',
        output_path: 'runs/20202/out.json',
        backup_file: 'snap-21212.csv',
        id: '22222',
        uid: '23232',
        uuid: '24242',
        sha256: '25252',
        hash: '26262',
        md5: '27272',
        sha1: '28282',
        digest: '29292',
        checksum: '30303',
        timestamp: 1731313131,
        locator: '32323',
        line: 33333,
        line_no: 34343,
        row_index: 35353,
        source_row: 36363,
        paid: 41414,
        input_count: 42424,
      }, null, 2),
      'utf8',
    );
    const idxPath = join(dir, 'source-index.json');
    await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-base', '--path', 'base.md', '--provenance', 'source']);
    await runFactCheck(['ledger', 'register', idxPath, '--json-stdin', '--stamp'], {
      input: JSON.stringify({
        source_id: 'va-1',
        origin: { path: '../analysis.json' },
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          method: 'test-box/v4',
          artifacts: [{ path: 'analysis.json' }],
          derived_from_sources: ['src-base'],
        },
      }),
    });

    const md = join(dir, 'draft.md');
    writeFileSync(
      md,
      [
        '未物化比值 37.5%，已物化比值 40%，非技术键 41414 与 42424。',
        '技术字段探针：90001、10101、10102、121212、131313、141414、151515、161616、19.2、20202、21212、22222、23232、24242、25252、26262、27272、28282、29292、30303、1731313131、32323、33333、34343、35353、36363。',
      ].join('\n') + '\n',
      'utf8',
    );

    const res = await runFactCheck(['surface', md, '--source-index', idxPath]);
    assert.equal(res.code, 0, res.stderr);
    const orphans = (res.out?.unmatched_in_sources || []).map((u) => u.surface);

    // Unmaterialized numerator/denominator ratio MUST NOT be invented
    assert.ok(orphans.includes('37.5'), `3/8=37.5% must be flagged orphan once metrics-ledger division is removed: ${JSON.stringify(orphans)}`);
    // Materialized value and ordinary business keys MUST match
    for (const okNum of ['40', '41414', '42424']) {
      assert.ok(!orphans.includes(okNum), `legitimate value ${okNum} should match source pool: ${JSON.stringify(orphans)}`);
    }
    // Every technical suffix & universal key value MUST remain unmatched (excluded from source pool)
    const techProbes = [
      '90001', '10101', '10102', '121212', '131313', '141414', '151515', '161616',
      '19.2', '20202', '21212', '22222', '23232', '24242', '25252', '26262',
      '27272', '28282', '29292', '30303', '1731313131', '32323', '33333', '34343',
      '35353', '36363',
    ];
    for (const probe of techProbes) {
      assert.ok(orphans.includes(probe), `technical key value ${probe} leaked into source pool! orphans=${JSON.stringify(orphans)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 2: companion marker lines (=== PAGE n === and === DOCUMENT ===) are stripped before building readable source pool', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-surf-page-mask-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    mkdirSync(join(dir, 'audit'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'deck.pdf'), Buffer.from('%PDF-1.4\x00\x01binary'));
    writeFileSync(join(dir, 'raw', 'memo.docx'), Buffer.from('PK\x03\x04\x00binary'));
    writeFileSync(
      join(dir, 'audit', 'deck.txt'),
      [
        '=== PAGE 1 ===',
        '封面标题',
        '  === PAGE 12 ===  ',
        '第 7 页披露营收 880 万元。',
        '=== PAGE 50 ===',
        '尾页致谢',
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      join(dir, 'audit', 'memo.txt'),
      '=== DOCUMENT ===\n真实客户数 305 家。\n',
      'utf8',
    );

    const idxPath = join(dir, 'source-index.json');
    await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
    const reg = await runFactCheck(['ledger', 'register', idxPath, '--json-stdin', '--stamp'], {
      input: JSON.stringify([
        {
          source_id: 'src-deck',
          origin: { path: 'deck.pdf' },
          provenance: 'source',
          audit_layer: { mode: 'audit_companion', path: 'audit/deck.txt', method: 'pdftotext-layout', anchor_marks: '=== PAGE n ===' },
        },
        {
          source_id: 'src-memo',
          origin: { path: 'memo.docx' },
          provenance: 'source',
          audit_layer: { mode: 'audit_companion', path: 'audit/memo.txt', method: 'pandoc-plain', anchor_marks: '=== DOCUMENT ===' },
        },
      ]),
    });
    assert.equal(reg.code, 0, `${reg.stderr} ${reg.stdout}`);

    const md = join(dir, 'draft.md');
    writeFileSync(md, '真实数据：第 7 页营收 880 万元，客户 305 家。\n虚构数字：门店 1 家、渠道 12 个、 SKU 数 50 个。\n', 'utf8');
    const res = await runFactCheck(['surface', md, '--source-index', idxPath]);
    assert.equal(res.code, 0, res.stderr);
    const orphans = (res.out?.unmatched_in_sources || []).map((u) => u.surface);
    for (const real of ['7', '880', '305']) {
      assert.ok(!orphans.includes(real), `real content number ${real} should match: ${JSON.stringify(orphans)}`);
    }
    for (const fakePageNum of ['1', '12', '50']) {
      assert.ok(orphans.includes(fakePageNum), `page marker number ${fakePageNum} must NOT mask fabricated figure: ${JSON.stringify(orphans)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 2: symmetric scale/percentage and bounded rounding normalization applies across ALL readable source modes while flagging sign flips and integer drift', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-surf-symnorm-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    mkdirSync(join(dir, 'audit'), { recursive: true });
    mkdirSync(join(dir, 'norm'), { recursive: true });

    const textPayload = '占比 0.654，留存 42.4%，客单 12000 元，活跃 3.5万，总盘 1.5亿，营收 240000000 元，均价 1240 元，样本 120 人，同比 +12%，微率 0.005。\n';
    writeFileSync(join(dir, 'raw', 'plain.md'), textPayload, 'utf8');
    writeFileSync(join(dir, 'raw', 'bin.pdf'), Buffer.from('%PDF-1.4\x00binary'));
    writeFileSync(join(dir, 'audit', 'bin.txt'), `=== PAGE 1 ===\n${textPayload}`, 'utf8');
    writeFileSync(join(dir, 'raw', 'seed.md'), '原始底表。\n', 'utf8');
    writeFileSync(join(dir, 'raw', 'tbl.csv'), 'k,v\na,b\n', 'utf8');
    writeFileSync(
      join(dir, 'norm', 'tbl.jsonl'),
      JSON.stringify({
        share: 0.654,
        retention: '42.4%',
        aov: 12000,
        active: '3.5万',
        market: '1.5亿',
        revenue: 240000000,
        price: 1240,
        sample: 120,
        growth: '+12%',
        tiny_rate: 0.005,
      }) + '\n',
      'utf8',
    );
    writeFileSync(join(dir, 'raw', 'corpus.csv'), 'id,text\na,ok\n', 'utf8');
    writeFileSync(join(dir, 'norm', 'corpus.jsonl'), JSON.stringify({ record_id: 'r-1', text: textPayload }) + '\n', 'utf8');
    writeFileSync(
      join(dir, 'va-results.json'),
      JSON.stringify({
        metrics: {
          share: 0.654,
          retention: '42.4%',
          aov: 12000,
          active: '3.5万',
          market: '1.5亿',
          revenue: 240000000,
          price: 1240,
          sample: 120,
          growth: '+12%',
          tiny_rate: 0.005,
        },
      }),
      'utf8',
    );

    const draftPath = join(dir, 'draft.md');
    writeFileSync(
      draftPath,
      [
        '等价表达：占比 65%（精确 65.4%，小数 0.65），留存 0.424（约 0.42，整数 42%），客单 1.2万（即 1.2w / 12k / 12千），活跃 35,000（即 35k），总盘 150,000,000（15000万），营收 2.4亿，均价 1.2k（1.24千），样本 120 人，同比 12%。',
        '必须拦截：符号翻转 -12%、-65%、-1.2万；整数漂移 121、120.4；错向舍入 66%、43%；凭空扩位 12.4%；跨单位误配 12万；亚单位失真 1%。',
      ].join('\n') + '\n',
      'utf8',
    );

    const modes = [
      {
        name: 'source_file',
        entries: [{ source_id: 's1', origin: { path: 'plain.md' }, provenance: 'source' }],
      },
      {
        name: 'audit_companion',
        entries: [{
          source_id: 's1',
          origin: { path: 'bin.pdf' },
          provenance: 'source',
          audit_layer: { mode: 'audit_companion', path: 'audit/bin.txt', method: 'pdftotext-layout' },
        }],
      },
      {
        name: 'normalized_table',
        entries: [{
          source_id: 's1',
          origin: { path: 'tbl.csv' },
          provenance: 'source',
          audit_layer: { mode: 'normalized_table', path: 'norm/tbl.jsonl', method: 'table-norm' },
        }],
      },
      {
        name: 'normalized_corpus',
        entries: [{
          source_id: 's1',
          origin: { path: 'corpus.csv' },
          provenance: 'source',
          audit_layer: { mode: 'normalized_corpus', path: 'norm/corpus.jsonl', method: 'corpus-norm' },
        }],
      },
      {
        name: 'verified_analysis',
        entries: [
          { source_id: 's-seed', origin: { path: 'seed.md' }, provenance: 'source' },
          {
            source_id: 'va-1',
            origin: { path: '../va-results.json' },
            provenance: 'verified_derived',
            audit_layer: {
              mode: 'verified_analysis',
              method: 'test-box/v4',
              artifacts: [{ path: 'va-results.json' }],
              derived_from_sources: ['s-seed'],
            },
          },
        ],
      },
    ];

    for (const modeCase of modes) {
      const idxPath = join(dir, `idx-${modeCase.name}.json`);
      await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
      const reg = await runFactCheck(['ledger', 'register', idxPath, '--json-stdin', '--stamp'], {
        input: JSON.stringify(modeCase.entries),
      });
      assert.equal(reg.code, 0, `${modeCase.name} register failed: ${reg.stderr} ${reg.stdout}`);

      const res = await runFactCheck(['surface', draftPath, '--source-index', idxPath]);
      assert.equal(res.code, 0, `${modeCase.name} surface failed: ${res.stderr}`);
      const orphans = (res.out?.unmatched_in_sources || []).map((u) => `${u.surface}:${u.unit}`);
      const line1Orphans = (res.out?.unmatched_in_sources || []).filter((u) => u.line === 1);
      assert.deepEqual(line1Orphans, [], `${modeCase.name}: line 1 symmetric equivalents must all match, got ${JSON.stringify(line1Orphans)}`);

      const expectedRejected = [
        '-12:pct', '-65:pct', '-1.2:wan',
        '121:none', '120.4:none',
        '66:pct', '43:pct',
        '12.4:pct', '12:wan', '1:pct',
      ];
      for (const req of expectedRejected) {
        assert.ok(orphans.includes(req), `${modeCase.name}: ${req} MUST be flagged unmatched, got ${JSON.stringify(orphans)}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runDerivedDirect(check, { mode = 'orphan', kind = 'miscalc', verdict = 'confirmed', strictCheckRequired = true } = {}) {
  const errors = [];
  const warnings = [];
  const item = mode === 'finding'
    ? { id: 'f1', surface: 'test', kind, verdict, check }
    : { surface_id: 'u1', surface: 'test', line: 1, category: 'derived', check };
  const where = mode === 'finding' ? 'findings[0](f1)' : 'orphan_notes[0](u1)';
  verifyDerivedCheck(
    item,
    where,
    {
      mode,
      strictCheckRequired,
      err: (code, message) => errors.push({ code, message }),
      warn: (code, message) => warnings.push({ code, message }),
    },
  );
  return { errors, warnings, codes: errors.map((e) => e.code), warnCodes: warnings.map((w) => w.code) };
}

test('Slice 3: derived check drops mandatory recomputed/agrees, requires parseable reported, and blocks caller-supplied tolerance', async () => {
  // Omitting recomputed & agrees MUST PASS when formula/op matches reported
  assert.deepEqual(
    runDerivedDirect({ op: 'pct', numerator: 78, denominator: 120, reported: '65%' }).codes,
    [],
    'omitting recomputed and agrees MUST pass when calculation matches reported',
  );

  // Missing reported MUST still be a hard error
  const noReported = runDerivedDirect({ op: 'pct', numerator: 78, denominator: 120 });
  assert.ok(noReported.codes.includes('derived_reported_required'), `expected derived_reported_required, got ${JSON.stringify(noReported.codes)}`);

  // Null reported MUST be a hard error
  const nullReported = runDerivedDirect({ op: 'pct', numerator: 78, denominator: 120, reported: null });
  assert.ok(nullReported.codes.includes('derived_reported_required'), `expected derived_reported_required, got ${JSON.stringify(nullReported.codes)}`);

  // Huge caller-supplied tolerance=1000000 bypass MUST be strictly blocked
  const hugeTol = runDerivedDirect({
    op: 'pct',
    numerator: 78,
    denominator: 120,
    reported: '99%',
    tolerance: 1000000,
  });
  assert.ok(hugeTol.codes.includes('derived_tolerance_forbidden'), `expected derived_tolerance_forbidden, got ${JSON.stringify(hugeTol.codes)}`);
  assert.ok(hugeTol.codes.includes('derived_mismatch'), `expected derived_mismatch, got ${JSON.stringify(hugeTol.codes)}`);

  // Even a small caller-supplied tolerance field must be rejected
  const smallTol = runDerivedDirect({
    op: 'ratio',
    numerator: 2,
    denominator: 3,
    reported: '0.67',
    tolerance: 0.01,
  });
  assert.ok(smallTol.codes.includes('derived_tolerance_forbidden'), `expected derived_tolerance_forbidden, got ${JSON.stringify(smallTol.codes)}`);

  // Findings mode (kind=miscalc, verdict=confirmed): erroneous draft reported value does NOT falsely fail audit;
  // syntax errors & tolerance are still blocked, and matching reported emits a warning
  const miscalcConfirmed = runDerivedDirect(
    { op: 'pct', numerator: 78, denominator: 120, reported: '78%' },
    { mode: 'finding', kind: 'miscalc', verdict: 'confirmed' },
  );
  assert.deepEqual(miscalcConfirmed.codes, [], 'miscalc/confirmed with genuinely wrong draft reported MUST NOT fail validation');
  assert.deepEqual(miscalcConfirmed.warnCodes, []);

  const miscalcFalseAlarm = runDerivedDirect(
    { op: 'pct', numerator: 78, denominator: 120, reported: '65%' },
    { mode: 'finding', kind: 'miscalc', verdict: 'confirmed' },
  );
  assert.deepEqual(miscalcFalseAlarm.codes, [], 'miscalc/confirmed whose reported matches formula should warn, not error');
  assert.ok(miscalcFalseAlarm.warnCodes.includes('derived_miscalc_actually_matches'), `expected derived_miscalc_actually_matches warning, got ${JSON.stringify(miscalcFalseAlarm.warnCodes)}`);

  const miscalcBadSyntax = runDerivedDirect(
    { formula: 'process.exit(1)', reported: '65%' },
    { mode: 'finding', kind: 'miscalc', verdict: 'confirmed' },
  );
  assert.ok(miscalcBadSyntax.codes.includes('derived_formula_invalid'), 'miscalc finding must still reject invalid formula syntax');

  const miscalcTol = runDerivedDirect(
    { op: 'pct', numerator: 78, denominator: 120, reported: '78%', tolerance: 0.5 },
    { mode: 'finding', kind: 'miscalc', verdict: 'confirmed' },
  );
  assert.ok(miscalcTol.codes.includes('derived_tolerance_forbidden'), 'miscalc finding must still reject caller tolerance');
});

test('Slice 3: derived check fixes <10 rounding, blocks wrong-direction & sub-unit distortion, unifies % scale, and supports ^ exponentiation', async () => {
  // Legitimate rounding PASSES (including <10% nearest-unit rounding!)
  assert.deepEqual(runDerivedDirect({ op: 'pct', numerator: 74, denominator: 1000, reported: '7%' }).codes, [], '74/1000 -> 7% must PASS');
  assert.deepEqual(runDerivedDirect({ op: 'pct', numerator: 14, denominator: 1000, reported: '1%' }).codes, [], '14/1000 -> 1% must PASS');
  assert.deepEqual(runDerivedDirect({ op: 'pct', numerator: 34, denominator: 1000, reported: '3%' }).codes, [], '34/1000 -> 3% must PASS');
  assert.deepEqual(runDerivedDirect({ op: 'pct', numerator: 74, denominator: 1000, reported: 7 }).codes, [], 'op=pct bare number 7 (pct points) for 74/1000 must PASS');
  assert.deepEqual(runDerivedDirect({ op: 'growth', numerator: 1074, denominator: 1000, reported: '7%' }).codes, [], 'growth 7.4% -> 7% must PASS');
  assert.deepEqual(runDerivedDirect({ op: 'growth', numerator: 1074, denominator: 1000, reported: 7 }).codes, [], 'op=growth bare number 7 (pct points) must PASS');
  assert.deepEqual(runDerivedDirect({ formula: '74 / 1000', reported: '7%' }).codes, [], 'formula 74/1000 -> 7% must match op=pct identically');
  assert.deepEqual(runDerivedDirect({ formula: '14 / 1000', reported: '1%' }).codes, [], 'formula 14/1000 -> 1% must match op=pct identically');
  assert.deepEqual(runDerivedDirect({ op: 'pct', numerator: 999, denominator: 1000, reported: '100%' }).codes, [], '99.9% -> 100% must PASS');
  assert.deepEqual(runDerivedDirect({ op: 'ratio', numerator: 2, denominator: 3, reported: '0.67' }).codes, [], '2/3 -> 0.67 must PASS');
  assert.deepEqual(runDerivedDirect({ op: 'pct', numerator: 124, denominator: 1000, reported: '12%' }).codes, [], '12.4% -> 12% must PASS');
  assert.deepEqual(runDerivedDirect({ op: 'ratio', numerator: 0, denominator: 100, reported: 0 }).codes, [], '0 vs 0 must PASS');
  assert.deepEqual(runDerivedDirect({ op: 'pct', numerator: 0, denominator: 100, reported: '0%' }).codes, [], '0% vs 0% must PASS');
  assert.deepEqual(runDerivedDirect({ op: 'sum', values: [10, 20], reported: 30 }).codes, [], 'exact sum 10+20=30 must PASS');

  // Wrong-direction rounding FAILS
  assert.ok(runDerivedDirect({ op: 'pct', numerator: 74, denominator: 1000, reported: '8%' }).codes.includes('derived_mismatch'), '74/1000 -> 8% MUST FAIL');
  assert.ok(runDerivedDirect({ formula: '74 / 1000', reported: '8%' }).codes.includes('derived_mismatch'), 'formula 74/1000 -> 8% MUST FAIL');
  assert.ok(runDerivedDirect({ op: 'pct', numerator: 14, denominator: 1000, reported: '2%' }).codes.includes('derived_mismatch'), '14/1000 -> 2% MUST FAIL');

  // Sub-unit distortion FAILS (leading-digit floor |computed| >= 10^(-d))
  assert.ok(runDerivedDirect({ op: 'ratio', numerator: 100, denominator: 200, reported: 1 }).codes.includes('derived_mismatch'), '0.5 -> 1 MUST FAIL');
  assert.ok(runDerivedDirect({ op: 'pct', numerator: 5, denominator: 1000, reported: '1%' }).codes.includes('derived_mismatch'), '0.5% -> 1% MUST FAIL');
  assert.ok(runDerivedDirect({ formula: '5 / 1000', reported: '1%' }).codes.includes('derived_mismatch'), 'formula 0.5% -> 1% MUST FAIL');
  assert.ok(runDerivedDirect({ op: 'growth', numerator: 995, denominator: 1000, reported: '-1%' }).codes.includes('derived_mismatch'), '-0.5% -> -1% MUST FAIL');
  assert.ok(runDerivedDirect({ op: 'ratio', numerator: 1, denominator: 10_000_000, reported: 0.4 }).codes.includes('derived_mismatch'), '1e-7 -> 0.4 MUST FAIL');
  assert.ok(runDerivedDirect({ op: 'ratio', numerator: 0, denominator: 100, reported: 0.4 }).codes.includes('derived_mismatch'), '0 -> 0.4 MUST FAIL');
  assert.ok(runDerivedDirect({ op: 'ratio', numerator: 1, denominator: 100, reported: '0.05' }).codes.includes('derived_mismatch'), '0.01 -> 0.05 MUST FAIL');
  assert.ok(runDerivedDirect({ op: 'sum', values: [10, 20], reported: 30.1 }).codes.includes('derived_mismatch'), 'exact sum 30 -> 30.1 MUST FAIL');

  // Right-associative exponentiation (^) for CAGR & compounding + non-finite/complex rejection
  assert.equal(evalSafeFormula('2 ^ 3 ^ 2'), 512, '^ must be right-associative: 2^(3^2)=512');
  assert.equal(evalSafeFormula('(2 ^ 3) ^ 2'), 64, 'parentheses override ^ associativity');
  assert.equal(evalSafeFormula('2 ^ -3'), 0.125, 'unary minus inside exponent must work');
  assert.deepEqual(
    runDerivedDirect({ formula: '(200 / 100) ^ (1 / 3) - 1', reported: '26.0%' }).codes,
    [],
    'CAGR (200/100)^(1/3)-1 -> 26.0% must PASS',
  );
  assert.deepEqual(
    runDerivedDirect({ formula: '100 * (1 + 12%) ^ 3', reported: '140.5' }).codes,
    [],
    'compounding 100*(1+12%)^3 -> 140.5 must PASS',
  );
  assert.ok(
    runDerivedDirect({ formula: '(-1) ^ 0.5', reported: '0' }).codes.includes('derived_formula_invalid'),
    'complex (-1)^0.5 MUST fail with derived_formula_invalid',
  );
  assert.ok(
    runDerivedDirect({ formula: '10 ^ 1000', reported: '1000' }).codes.includes('derived_formula_invalid'),
    'overflow 10^1000 MUST fail with derived_formula_invalid',
  );
  assert.ok(
    runDerivedDirect({ formula: '0 ^ -1', reported: '0' }).codes.includes('derived_formula_invalid'),
    '0^-1 Infinity MUST fail with derived_formula_invalid',
  );
});

test('Slice 4: audit & gate recompute canonical surface_sha256 and block tampered surface.json (hand-emptied unmatched_in_sources)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-surf-tamper-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'src.md'), '2024 年销量 1200 台。\n', 'utf8');
    const idxPath = join(dir, 'source-index.json');
    await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
    const reg = await runFactCheck([
      'ledger', 'register', idxPath, '--id', 'src-1', '--path', 'src.md', '--provenance', 'source', '--stamp',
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
      contract_version: 'fact-audit/2.0.0',
      artifact: { path: 'draft.md', sha256: origSurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-14' },
      surface: { path: 'surface.json', sha256: origSurf.surface_sha256, unmatched_count: 0 },
      checker: 'hardening.test',
      checked_at: '2026-12-14',
      findings: [],
      orphan_notes: [],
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

    // Also verify CLI gate blocks check.tolerance (derived_tolerance_forbidden) and missing reported via schema
    writeFileSync(surfPath, JSON.stringify(origSurf, null, 2), 'utf8');
    const tolAuditPath = join(dir, 'tol-audit.json');
    writeFileSync(tolAuditPath, JSON.stringify({
      contract_version: 'fact-audit/2.0.0',
      artifact: { path: 'draft.md', sha256: origSurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-14' },
      surface: { path: 'surface.json', sha256: origSurf.surface_sha256, unmatched_count: origSurf.unmatched_in_sources.length },
      checker: 'hardening.test',
      checked_at: '2026-12-14',
      findings: [],
      orphan_notes: [{
        surface_id: origSurf.unmatched_in_sources[0].id,
        surface: '5000',
        line: 1,
        category: 'derived',
        check: { op: 'pct', numerator: 78, denominator: 120, reported: '99%', tolerance: 1000000 },
      }],
    }, null, 2), 'utf8');
    const tolGateRes = await runFactCheck(['gate', tolAuditPath]);
    assert.notEqual(tolGateRes.code, 0, 'CLI gate MUST reject check.tolerance=1000000');
    assert.ok(
      (tolGateRes.out?.errors || []).some((e) => e.code === 'derived_tolerance_forbidden'),
      `CLI gate must emit derived_tolerance_forbidden, got ${JSON.stringify(tolGateRes.out?.errors)}`,
    );

    const missingRepPath = join(dir, 'missing-rep-audit.json');
    writeFileSync(missingRepPath, JSON.stringify({
      contract_version: 'fact-audit/2.0.0',
      artifact: { path: 'draft.md', sha256: origSurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-14' },
      surface: { path: 'surface.json', sha256: origSurf.surface_sha256, unmatched_count: origSurf.unmatched_in_sources.length },
      checker: 'hardening.test',
      checked_at: '2026-12-14',
      findings: [],
      orphan_notes: [{
        surface_id: origSurf.unmatched_in_sources[0].id,
        surface: '5000',
        line: 1,
        category: 'derived',
        check: { op: 'pct', numerator: 78, denominator: 120 },
      }],
    }, null, 2), 'utf8');
    const missRepRes = await runFactCheck(['gate', missingRepPath]);
    assert.notEqual(missRepRes.code, 0, 'CLI gate MUST reject derived check missing reported');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5.1: source-index/4.0.0 write version, strict 3-value provenance enum & zero legacy/repaired_from exports', async () => {
  const coreMod = await import('../scripts/lib/source-index-core.mjs');
  for (const retiredExport of [
    'LEGACY_PROVENANCE_MAP',
    'normalizeProvenance',
    'REPAIR_ARTIFACT_ROLES',
    'REPAIR_ANCHOR_KINDS',
    'hasRepairedLineageSignal',
    'VALID_KINDS',
  ]) {
    assert.equal(coreMod[retiredExport], undefined, `retired symbol ${retiredExport} must NOT be exported from source-index-core.mjs`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'fc-v4-enum-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'a.md'), '2024 年销量 1200 台。\n', 'utf8');
    const idxPath = join(dir, 'source-index.json');
    const initRes = await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
    assert.equal(initRes.code, 0, initRes.stderr);
    const initDoc = JSON.parse(readFileSync(idxPath, 'utf8'));
    assert.equal(initDoc.contract_version, 'source-index/4.0.0', 'ledger init must emit source-index/4.0.0');

    // Legacy 2.1.0 enums MUST be rejected by CLI writers
    for (const legacy of ['primary', 'secondary', 'press', 'summary']) {
      const r = await runFactCheck([
        'ledger', 'register', idxPath, '--id', `bad-${legacy}`, '--path', 'a.md', '--provenance', legacy,
      ]);
      assert.notEqual(r.code, 0, `register MUST reject legacy provenance ${legacy}`);
    }

    // verified_derived on non-verified_analysis MUST be rejected
    const badVd = await runFactCheck([
      'ledger', 'register', idxPath, '--id', 'bad-vd', '--path', 'a.md', '--provenance', 'verified_derived',
    ]);
    assert.notEqual(badVd.code, 0, 'register MUST reject verified_derived on mode=source_file');

    // --json-stdin MUST reject legacy provenance atomically
    const badJson = await runFactCheck(
      ['ledger', 'register', idxPath, '--json-stdin', '--stamp'],
      { input: JSON.stringify([{ source_id: 'src-leg', origin: { path: 'a.md' }, provenance: 'primary' }]) },
    );
    assert.notEqual(badJson.code, 0, 'register --json-stdin MUST reject legacy provenance primary');

    // Valid 4.0.0 registration succeeds
    const goodReg = await runFactCheck([
      'ledger', 'register', idxPath, '--id', 'src-a', '--path', 'a.md', '--provenance', 'source', '--stamp',
    ]);
    assert.equal(goodReg.code, 0, `${goodReg.stderr} ${goodReg.stdout}`);
    const afterGood = JSON.parse(readFileSync(idxPath, 'utf8'));
    assert.equal(afterGood.contract_version, 'source-index/4.0.0');
    assert.equal(afterGood.sources[0].provenance, 'source');

    // Hand-written source-index/4.0.0 with legacy provenance MUST fail validate
    const badDoc = JSON.parse(JSON.stringify(afterGood));
    badDoc.sources[0].provenance = 'primary';
    badDoc.index_sha256 = computeIndexSha256(badDoc);
    const badIdxPath = join(dir, 'bad-v4.json');
    writeFileSync(badIdxPath, JSON.stringify(badDoc, null, 2), 'utf8');
    const badVal = await runFactCheck(['ledger', 'validate', badIdxPath]);
    assert.notEqual(badVal.code, 0, 'source-index/4.0.0 with legacy provenance=primary MUST fail validate');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5.2: legacy source-index/2.0.0, 2.1.0, and 3.0.0 ledgers fail fast with upgrade error across ALL read & write commands without mutating disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-legacy-retire-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'p.md'), '2024 年销量 1200 台。\n', 'utf8');
    writeFileSync(join(dir, 'raw', 'new.md'), '新资料 300 台。\n', 'utf8');
    const mdPath = join(dir, 'deliverable.md');
    writeFileSync(mdPath, '2024 年销量 1200 台。\n', 'utf8');
    const pSha = (await runFactCheck(['surface', join(dir, 'raw', 'p.md')])).out.artifact.sha256;

    for (const ver of ['source-index/2.0.0', 'source-index/2.1.0', 'source-index/3.0.0']) {
      const legacyDoc = {
        contract_version: ver,
        source_root: 'raw',
        index_sha256: null,
        sources: [{
          source_id: 'src-p',
          origin: { path: 'p.md', sha256: pSha },
          kind: 'document',
          role: '旧版资料',
          ...(ver === 'source-index/2.0.0' ? {} : { provenance: ver === 'source-index/2.1.0' ? 'secondary' : 'source' }),
          audit_layer: { mode: 'source_file', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null },
          coverage: { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null, counts: null },
        }],
        blind_spots: [],
      };
      legacyDoc.index_sha256 = computeIndexSha256(legacyDoc);
      const tag = ver.replace(/[^\w]+/g, '-');
      const idxPath = join(dir, `legacy-${tag}.json`);
      const originalRaw = JSON.stringify(legacyDoc, null, 2) + '\n';
      writeFileSync(idxPath, originalRaw, 'utf8');

      // 1) validate & validate --stamp MUST fail with unsupported_contract_version
      const valRes = await runFactCheck(['ledger', 'validate', idxPath]);
      assert.notEqual(valRes.code, 0, `validate on ${ver} MUST fail`);
      assert.ok((valRes.out?.errors || []).some((e) => e.code === 'unsupported_contract_version'), `expected unsupported_contract_version on ${ver}`);

      const valStampRes = await runFactCheck(['ledger', 'validate', idxPath, '--stamp']);
      assert.notEqual(valStampRes.code, 0, `validate --stamp on ${ver} MUST fail`);
      assert.ok((valStampRes.out?.errors || []).some((e) => e.code === 'unsupported_contract_version'));
      assert.equal(readFileSync(idxPath, 'utf8'), originalRaw);

      // 2) surface --source-index MUST fail fast
      const surfRes = await runFactCheck(['surface', mdPath, '--source-index', idxPath]);
      assert.notEqual(surfRes.code, 0, `surface on ${ver} MUST fail`);
      assert.match(surfRes.stderr, /unsupported_contract_version/);

      // 3) write commands (register, remove, blind-spot) MUST all fail and leave disk untouched
      const regRes = await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-new', '--path', 'new.md', '--provenance', 'source']);
      assert.notEqual(regRes.code, 0, `register on ${ver} MUST fail`);
      assert.match(regRes.stderr, /unsupported_contract_version/);
      assert.equal(readFileSync(idxPath, 'utf8'), originalRaw);

      const remRes = await runFactCheck(['ledger', 'remove', idxPath, '--id', 'src-p']);
      assert.notEqual(remRes.code, 0, `remove on ${ver} MUST fail`);
      assert.match(remRes.stderr, /unsupported_contract_version/);
      assert.equal(readFileSync(idxPath, 'utf8'), originalRaw);

      const bsRes = await runFactCheck(['ledger', 'blind-spot', idxPath, '--gap-scope', '附录', '--reason', '未读', '--impact', '缺口']);
      assert.notEqual(bsRes.code, 0, `blind-spot on ${ver} MUST fail`);
      assert.match(bsRes.stderr, /unsupported_contract_version/);
      assert.equal(readFileSync(idxPath, 'utf8'), originalRaw);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5.3: weakest-link anti-laundering blocks mixing source + unverified_summary into verified_derived (and rejects legacy enums)', async () => {
  // Pure function check (strict 3-value only!)
  assert.equal(computeProvenanceCeiling(['source']), 'verified_derived');
  assert.equal(computeProvenanceCeiling(['source', 'verified_derived']), 'verified_derived');
  assert.equal(computeProvenanceCeiling(['source', 'unverified_summary']), 'unverified_summary');
  assert.equal(computeProvenanceCeiling(['verified_derived', 'unverified_summary']), 'unverified_summary');
  assert.equal(computeProvenanceCeiling(['unverified_summary']), 'unverified_summary');
  assert.equal(computeProvenanceCeiling(['primary']), null);
  assert.equal(computeProvenanceCeiling(['summary']), null);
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
    await runFactCheck(['ledger', 'register', upIdx, '--id', 'src-good', '--path', 'good.md', '--provenance', 'source']);
    await runFactCheck(['ledger', 'register', upIdx, '--id', 'src-sum', '--path', 'sum.md', '--provenance', 'unverified_summary', '--stamp']);

    // Mixing source + unverified_summary and claiming verified_derived MUST FAIL
    const launderRes = await runFactCheck(
      ['ledger', 'register', upIdx, '--json-stdin', '--stamp'],
      {
        input: JSON.stringify({
          source_id: 'va-mixed',
          origin: { path: '../report.md' },
          provenance: 'verified_derived',
          audit_layer: {
            mode: 'verified_analysis',
            method: 'test-box/v4',
            artifacts: [{ path: 'results.json' }],
            derived_from_sources: ['src-good', 'src-sum'],
          },
        }),
      },
    );
    assert.notEqual(launderRes.code, 0, 'mixed source + unverified_summary MUST NOT be allowed to register as verified_derived');
    assert.ok(
      (launderRes.out?.errors || []).some((e) => e.code === 'verified_analysis_provenance_laundered')
        || launderRes.stderr.includes('verified_analysis_provenance_laundered'),
      `expected verified_analysis_provenance_laundered, got stdout=${launderRes.stdout} stderr=${launderRes.stderr}`,
    );

    // Trying to register verified_analysis as provenance=source MUST ALSO FAIL
    const asSourceRes = await runFactCheck(
      ['ledger', 'register', upIdx, '--json-stdin', '--stamp'],
      {
        input: JSON.stringify({
          source_id: 'va-as-src',
          origin: { path: '../report.md' },
          provenance: 'source',
          audit_layer: {
            mode: 'verified_analysis',
            method: 'test-box/v4',
            artifacts: [{ path: 'results.json' }],
            derived_from_sources: ['src-good'],
          },
        }),
      },
    );
    assert.notEqual(asSourceRes.code, 0, 'verified_analysis MUST NOT be allowed to claim provenance=source');

    // Cross-project import-analysis on mixed manifest MUST downgrade to unverified_summary and reject --provenance verified_derived
    const manifestPath = join(dir, 'run', 'verified-analysis.json');
    writeFileSync(manifestPath, JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'va-mixed-imp',
      report_path: 'report.md',
      kind: 'document',
      role: '混源导入',
      method: 'test-box/v4',
      source_index: 'source-index.json',
      derived_from_sources: ['src-good', 'src-sum'],
      artifacts: [{ path: 'results.json' }],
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
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-good', '--path', 'good.md', '--provenance', 'source']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-unread', '--path', 'missing.mp4', '--coverage', 'unread', '--reason', '未转写', '--impact', '缺访谈']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-excl', '--path', 'out.csv', '--coverage', 'excluded', '--reason', '口径不符', '--impact', '缺海外', '--stamp']);

    // 1. verified_analysis referencing unread OR excluded (even alongside src-good!) MUST FAIL
    for (const [vid, upId] of [['va-bad-unread', 'src-unread'], ['va-bad-excl', 'src-excl']]) {
      const vaBad = await runFactCheck(
        ['ledger', 'register', idxPath, '--json-stdin', '--stamp'],
        {
          input: JSON.stringify({
            source_id: vid,
            origin: { path: 'good.md' },
            provenance: 'verified_derived',
            audit_layer: {
              mode: 'verified_analysis',
              method: 'test-box/v4',
              artifacts: [{ path: 'raw/results.json' }],
              derived_from_sources: ['src-good', upId],
            },
          }),
        },
      );
      assert.notEqual(vaBad.code, 0, `verified_analysis with ${upId} upstream MUST fail`);
      assert.ok(
        (vaBad.out?.errors || []).some((e) => e.code === 'verified_analysis_skipped_upstream'),
        `expected verified_analysis_skipped_upstream, got ${vaBad.stdout} ${vaBad.stderr}`,
      );
    }

    // 2. Citing unread OR excluded as evidence in audit / gate MUST FAIL
    const idxDoc = JSON.parse(readFileSync(idxPath, 'utf8'));
    const mdPath = join(dir, 'deliverable.md');
    writeFileSync(mdPath, '销量 1200 台。\n', 'utf8');
    const surfPath = join(dir, 'surface.json');
    const surf = (await runFactCheck(['surface', mdPath, '--source-index', idxPath, '--out', surfPath])).out;

    for (const badSrcId of ['src-unread', 'src-excl']) {
      const auditPath = join(dir, `audit-${badSrcId}.json`);
      writeFileSync(auditPath, JSON.stringify({
        contract_version: 'fact-audit/2.0.0',
        artifact: { path: 'deliverable.md', sha256: surf.artifact.sha256 },
        source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-14' },
        surface: { path: 'surface.json', sha256: surf.surface_sha256, unmatched_count: 0 },
        checker: 'hardening.test',
        checked_at: '2026-12-14',
        findings: [{
          id: 'f1',
          surface: '1200',
          kind: 'unsourced',
          verdict: 'accepted_with_caveat',
          decided_by: 'human',
          note: '测试引用禁用来源',
          evidence: { source_id: badSrcId, anchor: { kind: 'line', value: '1' } },
        }],
        orphan_notes: [],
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
      'ledger', 'register', idx0, '--id', 'src-interviews', '--path', 'interviews.csv', '--provenance', 'source',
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
      method: 'planners-quali-box/v4',
      source_index: 'source-index.json',
      derived_from_sources: ['src-interviews'],
      artifacts: [{ path: 'metrics.json' }],
    }, null, 2), 'utf8');

    // Hop 1 (Quanti): imports va-quali AND registers its own partial sales table (BS_HOP1)
    writeFileSync(join(hop1, 'raw', 'sales.csv'), 'm,v\n1,100\n', 'utf8');
    writeFileSync(join(hop1, 'quanti-report.md'), '# 定量报告\n\n销量 100，提及 20。\n', 'utf8');
    writeFileSync(join(hop1, 'results.json'), JSON.stringify({ sales: 100 }), 'utf8');
    const idx1 = join(hop1, 'source-index.json');
    await runFactCheck(['ledger', 'init', idx1, '--source-root', 'raw']);
    const imp1 = await runFactCheck(['ledger', 'import-analysis', idx1, '--from-analysis', hop0, '--stamp']);
    assert.equal(imp1.code, 0, `${imp1.stderr} ${imp1.stdout}`);
    const regSales = await runFactCheck([
      'ledger', 'register', idx1, '--id', 'src-sales', '--path', 'sales.csv', '--provenance', 'source',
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
      method: 'planners-quanti-box/v4',
      source_index: 'source-index.json',
      derived_from_sources: ['va-quali', 'src-sales'],
      artifacts: [{ path: 'results.json' }],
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
      contract_version: 'source-index/4.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [{
        source_id: 'va-a',
        origin: { path: 'a.json', sha256: shaA },
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          method: 'cyc',
          artifacts: [{ path: 'a.json', sha256: shaA }],
          derived_from_sources: ['va-b'],
          upstream_source_index: { path: '../cycB/source-index.json' },
        },
        coverage: { status: 'full' },
      }],
      blind_spots: [],
    }, null, 2), 'utf8');
    writeFileSync(join(cycB, 'source-index.json'), JSON.stringify({
      contract_version: 'source-index/4.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [{
        source_id: 'va-b',
        origin: { path: 'b.json', sha256: shaB },
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          method: 'cyc',
          artifacts: [{ path: 'b.json', sha256: shaB }],
          derived_from_sources: ['va-a'],
          upstream_source_index: { path: '../cycA/source-index.json' },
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
    await runFactCheck(['ledger', 'register', idxD, '--id', 'src-base', '--path', 'base.md', '--provenance', 'source']);
    const topRes = await runFactCheck(
      ['ledger', 'register', idxD, '--json-stdin', '--stamp'],
      {
        input: JSON.stringify([
          {
            source_id: 'va-left',
            origin: { path: 'res.json' },
            provenance: 'verified_derived',
            audit_layer: { mode: 'verified_analysis', method: 'm', artifacts: [{ path: 'res.json' }], derived_from_sources: ['src-base'] },
          },
          {
            source_id: 'va-right',
            origin: { path: 'res.json' },
            provenance: 'verified_derived',
            audit_layer: { mode: 'verified_analysis', method: 'm', artifacts: [{ path: 'res.json' }], derived_from_sources: ['src-base'] },
          },
          {
            source_id: 'va-top',
            origin: { path: 'res.json' },
            provenance: 'verified_derived',
            audit_layer: { mode: 'verified_analysis', method: 'm', artifacts: [{ path: 'res.json' }], derived_from_sources: ['va-left', 'va-right'] },
          },
        ]),
      },
    );
    assert.equal(topRes.code, 0, `diamond DAG must pass cleanly: ${topRes.stdout} ${topRes.stderr}`);

    // Same-ledger 2-node cycle (va-left -> va-right -> va-left) MUST be detected as verified_analysis_cycle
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

test('Slice 5.6: import-analysis rejects legacy 2.1.0/3.0.0 upstreams AND propagates 3-hop unverified_summary taint under source-index/4.0.0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-bridge-taint-'));
  try {
    // 1. Legacy 2.1.0 upstream run MUST be rejected by import-analysis
    const legacyRun = join(dir, 'legacy-21-run');
    const target40 = join(dir, 'target-40');
    mkdirSync(join(legacyRun, 'raw'), { recursive: true });
    mkdirSync(join(target40, 'raw'), { recursive: true });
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
      artifacts: [{ path: 'res.json' }],
    }, null, 2), 'utf8');

    const idx40 = join(target40, 'source-index.json');
    await runFactCheck(['ledger', 'init', idx40, '--source-root', 'raw']);
    const impLegacy = await runFactCheck(['ledger', 'import-analysis', idx40, '--from-analysis', legacyRun, '--stamp', '--strict-files']);
    assert.notEqual(impLegacy.code, 0, 'import-analysis MUST reject legacy 2.1.0 upstream ledger');
    assert.match(impLegacy.stderr, /unsupported_contract_version/);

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
    await runFactCheck(['ledger', 'register', i0, '--id', 'src-sum', '--path', 'sum.md', '--provenance', 'unverified_summary', '--stamp']);
    writeFileSync(join(t0, 'verified-analysis.json'), JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'va-t0',
      report_path: 'r0.md',
      method: 'm',
      source_index: 'source-index.json',
      derived_from_sources: ['src-sum'],
      artifacts: [{ path: 'a0.json' }],
    }, null, 2), 'utf8');

    writeFileSync(join(t1, 'raw', 'good.md'), '真数据 200。\n', 'utf8');
    writeFileSync(join(t1, 'r1.md'), 'r1\n', 'utf8');
    writeFileSync(join(t1, 'a1.json'), '{"v":200}', 'utf8');
    const i1 = join(t1, 'source-index.json');
    await runFactCheck(['ledger', 'init', i1, '--source-root', 'raw']);
    const impT1 = await runFactCheck(['ledger', 'import-analysis', i1, '--from-analysis', t0, '--stamp']);
    assert.equal(impT1.code, 0, impT1.stderr);
    assert.equal(impT1.out?.provenance, 'unverified_summary');
    await runFactCheck(['ledger', 'register', i1, '--id', 'src-good', '--path', 'good.md', '--provenance', 'source', '--stamp']);
    writeFileSync(join(t1, 'verified-analysis.json'), JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'va-t1',
      report_path: 'r1.md',
      method: 'm',
      source_index: 'source-index.json',
      derived_from_sources: ['va-t0', 'src-good'],
      artifacts: [{ path: 'a1.json' }],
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

test('Slice 5.7 (B.1): register (--json-stdin single & array) enforces verified_analysis lineage even WITHOUT --stamp', async () => {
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
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-good', '--path', 'good.md', '--provenance', 'source']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-sum', '--path', 'sum.md', '--provenance', 'unverified_summary']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-unread', '--path', 'missing.mp4', '--coverage', 'unread', '--reason', '未读', '--impact', '缺音频']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-excl', '--path', 'out.csv', '--coverage', 'excluded', '--reason', '排除', '--impact', '缺海外', '--stamp']);

    const baselineRaw = readFileSync(idxPath, 'utf8');

    const regJson = (payload) => runFactCheck(['ledger', 'register', idxPath, '--json-stdin'], { input: JSON.stringify(payload) });

    // 1) mixed source + unverified_summary -> verified_derived MUST FAIL without --stamp
    const mixedNoStamp = await regJson({
      source_id: 'va-mixed-ns',
      origin: { path: '../report.md' },
      provenance: 'verified_derived',
      audit_layer: { mode: 'verified_analysis', method: 'test-box/v4', artifacts: [{ path: 'results.json' }], derived_from_sources: ['src-good', 'src-sum'] },
    });
    assert.notEqual(mixedNoStamp.code, 0, 'register without --stamp MUST reject mixed unverified_summary laundering');
    assert.match(`${mixedNoStamp.stdout}\n${mixedNoStamp.stderr}`, /verified_analysis_provenance_laundered/);
    assert.equal(readFileSync(idxPath, 'utf8'), baselineRaw, 'failed register must not mutate ledger');

    // 2) pure unverified_summary -> verified_derived MUST FAIL without --stamp
    const sumNoStamp = await regJson({
      source_id: 'va-sum-ns',
      origin: { path: '../report.md' },
      provenance: 'verified_derived',
      audit_layer: { mode: 'verified_analysis', method: 'test-box/v4', artifacts: [{ path: 'results.json' }], derived_from_sources: ['src-sum'] },
    });
    assert.notEqual(sumNoStamp.code, 0);
    assert.match(`${sumNoStamp.stdout}\n${sumNoStamp.stderr}`, /verified_analysis_provenance_laundered/);
    assert.equal(readFileSync(idxPath, 'utf8'), baselineRaw);

    // 3) unread or excluded upstream MUST FAIL without --stamp
    for (const [vid, upId] of [['va-unread-ns', 'src-unread'], ['va-excl-ns', 'src-excl']]) {
      const skippedRes = await regJson({
        source_id: vid,
        origin: { path: '../report.md' },
        provenance: 'verified_derived',
        audit_layer: { mode: 'verified_analysis', method: 'test-box/v4', artifacts: [{ path: 'results.json' }], derived_from_sources: ['src-good', upId] },
      });
      assert.notEqual(skippedRes.code, 0, `register without --stamp MUST reject ${upId}`);
      assert.match(`${skippedRes.stdout}\n${skippedRes.stderr}`, /verified_analysis_skipped_upstream/);
      assert.equal(readFileSync(idxPath, 'utf8'), baselineRaw);
    }

    // 4) unknown upstream MUST FAIL without --stamp
    const unkRes = await regJson({
      source_id: 'va-unk-ns',
      origin: { path: '../report.md' },
      provenance: 'verified_derived',
      audit_layer: { mode: 'verified_analysis', method: 'test-box/v4', artifacts: [{ path: 'results.json' }], derived_from_sources: ['src-does-not-exist'] },
    });
    assert.notEqual(unkRes.code, 0);
    assert.match(`${unkRes.stdout}\n${unkRes.stderr}`, /verified_analysis_unknown_source/);
    assert.equal(readFileSync(idxPath, 'utf8'), baselineRaw);

    // 5) array --json <file> without --stamp: laundering & unread upstream MUST FAIL atomically
    const badBatchPath = join(dir, 'bad-batch.json');
    writeFileSync(badBatchPath, JSON.stringify([
      { source_id: 'src-batch-ok', origin: { path: 'extra.md' }, provenance: 'source' },
      {
        source_id: 'va-batch-launder',
        origin: { path: '../report.md' },
        provenance: 'verified_derived',
        audit_layer: { mode: 'verified_analysis', method: 'test-box/v4', artifacts: [{ path: 'results.json' }], derived_from_sources: ['src-batch-ok', 'src-sum'] },
      },
    ]), 'utf8');
    const badBatchRes = await runFactCheck(['ledger', 'register', idxPath, '--json', badBatchPath]);
    assert.notEqual(badBatchRes.code, 0);
    assert.match(`${badBatchRes.stdout}\n${badBatchRes.stderr}`, /verified_analysis_provenance_laundered/);
    assert.equal(readFileSync(idxPath, 'utf8'), baselineRaw);

    const badBatchSkippedPath = join(dir, 'bad-batch-skipped.json');
    writeFileSync(badBatchSkippedPath, JSON.stringify([
      {
        source_id: 'va-batch-unread',
        origin: { path: '../report.md' },
        provenance: 'verified_derived',
        audit_layer: { mode: 'verified_analysis', method: 'test-box/v4', artifacts: [{ path: 'results.json' }], derived_from_sources: ['src-good', 'src-unread'] },
      },
    ]), 'utf8');
    const badBatchSkippedRes = await runFactCheck(['ledger', 'register', idxPath, '--json', badBatchSkippedPath]);
    assert.notEqual(badBatchSkippedRes.code, 0);
    assert.match(`${badBatchSkippedRes.stdout}\n${badBatchSkippedRes.stderr}`, /verified_analysis_skipped_upstream/);
    assert.equal(readFileSync(idxPath, 'utf8'), baselineRaw);

    // 6) Positive: array --json without --stamp with new source + verified_derived referencing it in same batch MUST SUCCEED
    const okBatchPath = join(dir, 'ok-batch.json');
    writeFileSync(okBatchPath, JSON.stringify([
      { source_id: 'src-batch-good', origin: { path: 'extra.md' }, provenance: 'source' },
      {
        source_id: 'va-batch-ok',
        origin: { path: '../report.md' },
        provenance: 'verified_derived',
        audit_layer: { mode: 'verified_analysis', method: 'test-box/v4', artifacts: [{ path: 'results.json' }], derived_from_sources: ['src-good', 'src-batch-good'] },
      },
    ]), 'utf8');
    const okBatchRes = await runFactCheck(['ledger', 'register', idxPath, '--json', okBatchPath]);
    assert.equal(okBatchRes.code, 0, `valid array register without --stamp must succeed: ${okBatchRes.stdout} ${okBatchRes.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5.8 (Ticket #02): ledger remove & declarative replaces[] enforce dependency protection while cross-project verified_analysis permits dirname(upstream_source_index) artifacts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-remove-replaces-'));
  try {
    const upDir = join(dir, 'up-proj');
    const downDir = join(dir, 'down-proj');
    const alienDir = join(dir, 'alien-proj');
    mkdirSync(join(upDir, 'raw'), { recursive: true });
    mkdirSync(join(downDir, 'raw'), { recursive: true });
    mkdirSync(alienDir, { recursive: true });

    writeFileSync(join(upDir, 'raw', 'a.md'), '销量 100。\n', 'utf8');
    writeFileSync(join(upDir, 'rep.md'), '汇总 100。\n', 'utf8');
    writeFileSync(join(upDir, 'res.json'), '{"v":100}\n', 'utf8');
    writeFileSync(join(alienDir, 'leak.json'), '{"secret":999}\n', 'utf8');

    const upIdx = join(upDir, 'source-index.json');
    await runFactCheck(['ledger', 'init', upIdx, '--source-root', 'raw']);
    await runFactCheck(['ledger', 'register', upIdx, '--id', 'src-a', '--path', 'a.md', '--provenance', 'source', '--stamp']);
    const regVa = await runFactCheck(['ledger', 'register', upIdx, '--json-stdin', '--stamp'], {
      input: JSON.stringify({
        source_id: 'va-up',
        origin: { path: '../rep.md' },
        provenance: 'verified_derived',
        audit_layer: { mode: 'verified_analysis', method: 'box/v4', artifacts: [{ path: 'res.json' }], derived_from_sources: ['src-a'] },
      }),
    });
    assert.equal(regVa.code, 0, regVa.stderr);

    // 1. Atomic batch replacing BOTH src-a and va-up simultaneously succeeds
    const swapBoth = await runFactCheck(['ledger', 'register', upIdx, '--json-stdin', '--stamp'], {
      input: JSON.stringify([
        { source_id: 'src-a-v2', origin: { path: 'a.md' }, provenance: 'source', replaces: ['src-a'] },
        {
          source_id: 'va-up-v2',
          origin: { path: '../rep.md' },
          provenance: 'verified_derived',
          audit_layer: { mode: 'verified_analysis', method: 'box/v4', artifacts: [{ path: 'res.json' }], derived_from_sources: ['src-a-v2'] },
          replaces: ['va-up'],
        },
      ]),
    });
    assert.equal(swapBoth.code, 0, `atomic multi-entry replaces swap should succeed: ${swapBoth.stderr} ${swapBoth.stdout}`);

    // 2. Cross-project verified_analysis permits ../up-proj/res.json (inside dirname(upstream_source_index)) but rejects ../alien-proj/leak.json!
    const downIdx = join(downDir, 'source-index.json');
    await runFactCheck(['ledger', 'init', downIdx, '--source-root', 'raw']);
    const okCross = await runFactCheck(['ledger', 'register', downIdx, '--json-stdin', '--stamp', '--strict-files'], {
      input: JSON.stringify({
        source_id: 'va-cross-ok',
        origin: { path: '../../up-proj/rep.md' },
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          method: 'box/v4',
          artifacts: [{ path: '../up-proj/res.json', non_empty: true }],
          derived_from_sources: ['src-a-v2'],
          upstream_source_index: { path: '../up-proj/source-index.json' },
        },
      }),
    });
    assert.equal(okCross.code, 0, `artifact inside dirname(upstream_source_index) must be allowed: ${okCross.stderr} ${okCross.stdout}`);

    const badCross = await runFactCheck(['ledger', 'register', downIdx, '--json-stdin', '--stamp', '--strict-files'], {
      input: JSON.stringify({
        source_id: 'va-cross-alien',
        origin: { path: '../../up-proj/rep.md' },
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          method: 'box/v4',
          artifacts: [{ path: '../alien-proj/leak.json' }],
          derived_from_sources: ['src-a-v2'],
          upstream_source_index: { path: '../up-proj/source-index.json' },
        },
      }),
    });
    assert.notEqual(badCross.code, 0, 'artifact outside both target project root and dirname(upstream_source_index) MUST be rejected');
    assert.match(`${badCross.stderr}\n${badCross.stdout}`, /artifact_path_invalid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 6.1 (Ticket #02): generic audit_layer.artifacts[] persists, auto-hashes, preserves on meta update, enforces non_empty & containment without any repaired_from 3-role hardcoding (CLI & ESM parity)', async () => {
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

  const dir = mkdtempSync(join(tmpdir(), 'fc-generic-artifacts-reg-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'fc-generic-artifacts-out-'));
  try {
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret\n', 'utf8');

    const setupWorkspace = (subName) => {
      const base = join(dir, subName);
      mkdirSync(join(base, 'raw'), { recursive: true });
      mkdirSync(join(base, 'work'), { recursive: true });
      mkdirSync(join(base, 'run'), { recursive: true });

      const dirtyRaw = 'id,text,score\n1,好用,9\nid,text,score\n2,一般,6\n';
      const cleanWork = 'id,text,score\n1,好用,9\n2,一般,6\n';
      const noteLog = '# Log\n\n- Verified cleaning.\n';
      const normCorpus = '{"record_id":"r1","text":"好用","score":9}\n{"record_id":"r2","text":"一般","score":6}\n';
      const normTable = '{"record_id":"r1","score":9}\n{"record_id":"r2","score":6}\n';

      writeFileSync(join(base, 'raw', 'dirty.csv'), dirtyRaw, 'utf8');
      writeFileSync(join(base, 'work', 'clean.csv'), cleanWork, 'utf8');
      writeFileSync(join(base, 'work', 'note-log.md'), noteLog, 'utf8');
      writeFileSync(join(base, 'run', 'normalized-corpus.jsonl'), normCorpus, 'utf8');
      writeFileSync(join(base, 'run', 'normalized-table.jsonl'), normTable, 'utf8');

      return {
        base,
        idxPath: join(base, 'run', 'source-index.json'),
        hashes: {
          raw: sha(Buffer.from(dirtyRaw, 'utf8')),
          working: sha(Buffer.from(cleanWork, 'utf8')),
          log: sha(Buffer.from(noteLog, 'utf8')),
        },
      };
    };

    const esmWs = setupWorkspace('esm');
    const cliWs = setupWorkspace('cli');

    await runFactCheck(['ledger', 'init', esmWs.idxPath, '--source-root', '..']);
    runSubproc(['ledger', 'init', cliWs.idxPath, '--source-root', '..']);

    // 1. Register normalized_corpus with ONLY 2 arbitrary artifacts (no 3-role requirement!) + auto-stamping omitted sha256 (ESM & CLI parity)
    const singlePayload = JSON.stringify({
      source_id: 'src-corpus-art',
      origin: { path: 'raw/dirty.csv' },
      provenance: 'source',
      audit_layer: {
        mode: 'normalized_corpus',
        path: 'normalized-corpus.jsonl',
        method: 'custom-ingest/4.0 | repaired_from: 仅验证无硬编码鸭子类型',
        snapshot_sha256: esmWs.hashes.working,
        artifacts: [
          { path: '../work/clean.csv', role: 'custom_working' },
          { path: '../work/note-log.md', non_empty: true, role: 'custom_log' },
        ],
      },
      meta: { kind: 'corpus', role: '原始评论导出', notes: '初版备注' },
    });
    const regEsm = await runFactCheck(['ledger', 'register', esmWs.idxPath, '--json-stdin', '--stamp', '--strict-files'], { input: singlePayload });
    const regCli = runSubproc(['ledger', 'register', cliWs.idxPath, '--json-stdin', '--stamp', '--strict-files'], { input: singlePayload });
    assert.equal(regEsm.code, 0, `ESM register failed: ${regEsm.stderr}\n${regEsm.stdout}`);
    assert.equal(regCli.code, 0, `CLI register failed: ${regCli.stderr}\n${regCli.stdout}`);
    assert.equal(readFileSync(esmWs.idxPath, 'utf8'), readFileSync(cliWs.idxPath, 'utf8'), 'ESM and CLI must write byte-identical source-index.json');

    const docAfterReg = JSON.parse(readFileSync(esmWs.idxPath, 'utf8'));
    const corpusSrc = docAfterReg.sources.find((s) => s.source_id === 'src-corpus-art');
    assert.deepEqual(corpusSrc.audit_layer.artifacts, [
      { path: '../work/clean.csv', sha256: esmWs.hashes.working, role: 'custom_working' },
      { path: '../work/note-log.md', sha256: esmWs.hashes.log, non_empty: true, role: 'custom_log' },
    ]);

    // 2. Array --json-stdin on mode=source_file AND normalized_table persists artifacts uniformly
    const batchPayload = JSON.stringify([
      {
        source_id: 'src-table-art',
        origin: { path: 'raw/dirty.csv' },
        provenance: 'source',
        audit_layer: {
          mode: 'normalized_table',
          path: 'normalized-table.jsonl',
          method: 'custom-table/4.0',
          snapshot_sha256: esmWs.hashes.working,
          artifacts: [{ path: '../work/note-log.md', sha256: esmWs.hashes.log, non_empty: true }],
        },
        meta: { kind: 'workbook', role: '原始渠道表' },
      },
    ]);
    const batchEsm = await runFactCheck(['ledger', 'register', esmWs.idxPath, '--json-stdin', '--stamp'], { input: batchPayload });
    const batchCli = runSubproc(['ledger', 'register', cliWs.idxPath, '--json-stdin', '--stamp'], { input: batchPayload });
    assert.equal(batchEsm.code, 0, `${batchEsm.stderr}\n${batchEsm.stdout}`);
    assert.equal(batchCli.code, 0, `${batchCli.stderr}\n${batchCli.stdout}`);
    assert.equal(readFileSync(esmWs.idxPath, 'utf8'), readFileSync(cliWs.idxPath, 'utf8'));

    // 3a. Partial metadata update omitting audit_layer preserves existing audit_layer & artifacts[]
    const metaUpdatePayload = JSON.stringify({
      source_id: 'src-corpus-art',
      origin: { path: 'raw/dirty.csv' },
      provenance: 'source',
      meta: { kind: 'corpus', role: '更新后的评论导出角色', notes: '补充了人工核对说明' },
    });
    const upd1Esm = await runFactCheck(['ledger', 'register', esmWs.idxPath, '--json-stdin', '--stamp'], { input: metaUpdatePayload });
    const upd1Cli = runSubproc(['ledger', 'register', cliWs.idxPath, '--json-stdin', '--stamp'], { input: metaUpdatePayload });
    assert.equal(upd1Esm.code, 0, `${upd1Esm.stderr}\n${upd1Esm.stdout}`);
    assert.equal(upd1Cli.code, 0, `${upd1Cli.stderr}\n${upd1Cli.stdout}`);
    const afterUpd1 = JSON.parse(readFileSync(esmWs.idxPath, 'utf8')).sources.find((s) => s.source_id === 'src-corpus-art');
    assert.equal(afterUpd1.meta.notes, '补充了人工核对说明');
    assert.equal(afterUpd1.audit_layer.mode, 'normalized_corpus');
    assert.deepEqual(afterUpd1.audit_layer.artifacts, corpusSrc.audit_layer.artifacts);

    // 3b. Explicit audit_layer reset (`audit_layer: { mode: 'source_file' }`) clears artifacts cleanly
    const resetRes = await runFactCheck(['ledger', 'register', esmWs.idxPath, '--json-stdin', '--stamp'], {
      input: JSON.stringify({
        source_id: 'src-table-art',
        origin: { path: 'raw/dirty.csv' },
        provenance: 'source',
        audit_layer: { mode: 'source_file' },
      }),
    });
    assert.equal(resetRes.code, 0, `${resetRes.stderr}\n${resetRes.stdout}`);
    const afterReset = JSON.parse(readFileSync(esmWs.idxPath, 'utf8')).sources.find((s) => s.source_id === 'src-table-art');
    assert.equal(afterReset.audit_layer.mode, 'source_file');
    assert.equal(afterReset.audit_layer.artifacts, undefined);

    // 4. Reject invalid artifacts: wrong pre-supplied sha256, non_empty=true on whitespace-only file, escaping traversal, escaping symlink
    const badHashRes = await runFactCheck(['ledger', 'register', esmWs.idxPath, '--json-stdin'], {
      input: JSON.stringify({
        source_id: 'bad-hash',
        origin: { path: 'raw/dirty.csv' },
        provenance: 'source',
        audit_layer: { mode: 'source_file', artifacts: [{ path: '../work/note-log.md', sha256: '0'.repeat(64) }] },
      }),
    });
    assert.notEqual(badHashRes.code, 0);
    assert.match(badHashRes.stderr, /artifact_hash_mismatch/);

    writeFileSync(join(esmWs.base, 'work', 'empty-log.md'), '   \n', 'utf8');
    const emptyLogRes = await runFactCheck(['ledger', 'register', esmWs.idxPath, '--json-stdin'], {
      input: JSON.stringify({
        source_id: 'bad-empty-log',
        origin: { path: 'raw/dirty.csv' },
        provenance: 'source',
        audit_layer: { mode: 'source_file', artifacts: [{ path: '../work/empty-log.md', non_empty: true }] },
      }),
    });
    assert.notEqual(emptyLogRes.code, 0);
    assert.match(emptyLogRes.stderr, /artifact_empty/);

    const escTravRes = await runFactCheck(['ledger', 'register', esmWs.idxPath, '--json-stdin'], {
      input: JSON.stringify({
        source_id: 'bad-esc-trav',
        origin: { path: 'raw/dirty.csv' },
        provenance: 'source',
        audit_layer: { mode: 'source_file', artifacts: [{ path: '../../outside.txt' }] },
      }),
    });
    assert.notEqual(escTravRes.code, 0);
    assert.match(escTravRes.stderr, /artifact_path_invalid/);

    symlinkSync(join(outsideDir, 'secret.txt'), join(esmWs.base, 'work', 'escape-link.txt'));
    const escLinkRes = await runFactCheck(['ledger', 'register', esmWs.idxPath, '--json-stdin'], {
      input: JSON.stringify({
        source_id: 'bad-esc-link',
        origin: { path: 'raw/dirty.csv' },
        provenance: 'source',
        audit_layer: { mode: 'source_file', artifacts: [{ path: '../work/escape-link.txt' }] },
      }),
    });
    assert.notEqual(escLinkRes.code, 0);
    assert.match(escLinkRes.stderr, /artifact_path_invalid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('Slice 6.2 (Ticket #02): ledger validate --strict-files & fact-check gate uniformly enforce audit_layer.artifacts[] disk existence, non_empty & SHA-256 (direct & transitive)', async () => {
  const { createHash } = await import('node:crypto');
  const { unlinkSync } = await import('node:fs');
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');

  const dir = mkdtempSync(join(tmpdir(), 'fc-artifacts-gate-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    mkdirSync(join(dir, 'work'), { recursive: true });
    mkdirSync(join(dir, 'run'), { recursive: true });
    mkdirSync(join(dir, 'downstream', 'raw'), { recursive: true });

    const dirtyRaw = 'id,comment,amount\n1,续航给力,1200\nid,comment,amount\n2,充电快,800\n';
    const cleanWork = 'id,comment,amount\n1,续航给力,1200\n2,充电快,800\n';
    const checkLog = '# Check Log\n\n- Verified rows 1-2.\n';
    const normCorpus = '{"record_id":"r1","text":"续航给力","amount":1200}\n{"record_id":"r2","text":"充电快","amount":800}\n';

    const rawPath = join(dir, 'raw', 'dirty.csv');
    const cleanPath = join(dir, 'work', 'clean.csv');
    const logPath = join(dir, 'work', 'check-log.md');
    const corpusPath = join(dir, 'run', 'normalized-corpus.jsonl');

    const restoreDiskFiles = () => {
      writeFileSync(rawPath, dirtyRaw, 'utf8');
      writeFileSync(cleanPath, cleanWork, 'utf8');
      writeFileSync(logPath, checkLog, 'utf8');
      writeFileSync(corpusPath, normCorpus, 'utf8');
    };
    restoreDiskFiles();

    const idxPath = join(dir, 'run', 'source-index.json');
    await runFactCheck(['ledger', 'init', idxPath, '--source-root', '..']);
    const regRes = await runFactCheck(['ledger', 'register', idxPath, '--json-stdin', '--stamp', '--strict-files'], {
      input: JSON.stringify({
        source_id: 'src-corpus',
        origin: { path: 'raw/dirty.csv' },
        provenance: 'source',
        audit_layer: {
          mode: 'normalized_corpus',
          path: 'normalized-corpus.jsonl',
          method: 'quali-ingest/4.0',
          snapshot_sha256: sha(Buffer.from(cleanWork, 'utf8')),
          artifacts: [
            { path: '../work/clean.csv', role: 'working_copy' },
            { path: '../work/check-log.md', non_empty: true, role: 'audit_log' },
          ],
        },
        meta: { kind: 'corpus', role: '清洗后评论语料' },
      }),
    });
    assert.equal(regRes.code, 0, `${regRes.stderr}\n${regRes.stdout}`);
    const cleanIdxRaw = readFileSync(idxPath, 'utf8');
    const cleanIdxDoc = JSON.parse(cleanIdxRaw);

    const draftPath = join(dir, 'run', 'deliverable.md');
    writeFileSync(draftPath, '# 结论\n\n核心销售额 1200 元，次席 800 元。\n', 'utf8');
    const surfPath = join(dir, 'run', 'surface.json');
    const surfRes = await runFactCheck(['surface', draftPath, '--source-index', idxPath, '--out', surfPath]);
    assert.equal(surfRes.code, 0, surfRes.stderr);

    const auditPath = join(dir, 'run', 'fact-audit.json');
    const writeAuditForIdx = (indexSha) => {
      writeFileSync(auditPath, JSON.stringify({
        contract_version: 'fact-audit/2.0.0',
        artifact: { path: 'deliverable.md', sha256: surfRes.out.artifact.sha256 },
        source_index: { path: 'source-index.json', index_sha256: indexSha, read_at: '2026-12-14' },
        surface: { path: 'surface.json', sha256: surfRes.out.surface_sha256, unmatched_count: 0 },
        checker: 'hardening.test',
        checked_at: '2026-12-14',
        findings: [],
        orphan_notes: [],
      }, null, 2), 'utf8');
    };
    writeAuditForIdx(cleanIdxDoc.index_sha256);

    assert.equal((await runFactCheck(['ledger', 'validate', idxPath, '--strict-files'])).code, 0);
    assert.equal((await runFactCheck(['gate', auditPath])).code, 0);

    // Downstream project importing verified_analysis from `run/` to verify transitive gate enforcement
    writeFileSync(join(dir, 'run', 'analysis-report.md'), '# 分析\n\n总额 2000 元。\n', 'utf8');
    writeFileSync(join(dir, 'run', 'analysis-results.json'), JSON.stringify({ total: 2000 }), 'utf8');
    writeFileSync(join(dir, 'run', 'verified-analysis.json'), JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'va-attached',
      report_path: 'analysis-report.md',
      kind: 'document',
      role: '基于附挂产物源的分析结果',
      method: 'planners-quanti-box/v4',
      source_index: 'source-index.json',
      derived_from_sources: ['src-corpus'],
      artifacts: [{ role: 'results', path: 'analysis-results.json' }],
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
      contract_version: 'fact-audit/2.0.0',
      artifact: { path: 'deck.md', sha256: downSurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: downIdxDoc.index_sha256, read_at: '2026-12-14' },
      surface: { path: 'surface.json', sha256: downSurf.surface_sha256, unmatched_count: 0 },
      checker: 'hardening.test',
      checked_at: '2026-12-14',
      findings: [],
      orphan_notes: [],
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

    // Negative 1: Missing artifact on disk -> artifact_missing (direct + transitive)
    for (const [targetFile, label] of [[logPath, 'deleted check-log.md'], [cleanPath, 'deleted clean.csv']]) {
      restoreDiskFiles();
      writeFileSync(idxPath, cleanIdxRaw, 'utf8');
      writeAuditForIdx(cleanIdxDoc.index_sha256);
      unlinkSync(targetFile);
      await assertBlockedBoth(label, 'artifact_missing');
      const downGate = await runFactCheck(['gate', downAuditPath]);
      assert.notEqual(downGate.code, 0, `${label}: transitive downstream gate MUST also fail`);
    }

    // Negative 2: Byte tampering -> artifact_hash_mismatch (direct + transitive)
    for (const [targetFile, mutatedContent, label] of [
      [logPath, `${checkLog}\n- stealth edit\n`, 'tampered check-log.md'],
      [cleanPath, `${cleanWork}3,伪造,999\n`, 'tampered clean.csv'],
    ]) {
      restoreDiskFiles();
      writeFileSync(idxPath, cleanIdxRaw, 'utf8');
      writeAuditForIdx(cleanIdxDoc.index_sha256);
      writeFileSync(targetFile, mutatedContent, 'utf8');
      await assertBlockedBoth(label, 'artifact_hash_mismatch');
      const downGate = await runFactCheck(['gate', downAuditPath]);
      assert.notEqual(downGate.code, 0, `${label}: transitive downstream gate MUST also fail`);
    }

    // Negative 3: Whitespace-only file on non_empty=true artifact even with matching SHA-256 -> artifact_empty
    restoreDiskFiles();
    writeFileSync(logPath, '   \n', 'utf8');
    const emptyLogSha = sha(readFileSync(logPath));
    const emptyLogDoc = JSON.parse(cleanIdxRaw);
    emptyLogDoc.sources[0].audit_layer.artifacts[1].sha256 = emptyLogSha;
    emptyLogDoc.index_sha256 = computeIndexSha256(emptyLogDoc);
    writeFileSync(idxPath, JSON.stringify(emptyLogDoc, null, 2) + '\n', 'utf8');
    const emptySurf = (await runFactCheck(['surface', draftPath, '--source-index', idxPath, '--out', surfPath])).out;
    writeFileSync(auditPath, JSON.stringify({
      contract_version: 'fact-audit/2.0.0',
      artifact: { path: 'deliverable.md', sha256: emptySurf.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: emptyLogDoc.index_sha256, read_at: '2026-12-14' },
      surface: { path: 'surface.json', sha256: emptySurf.surface_sha256, unmatched_count: 0 },
      checker: 'hardening.test',
      checked_at: '2026-12-14',
      findings: [],
      orphan_notes: [],
    }, null, 2), 'utf8');
    await assertBlockedBoth('whitespace-only non_empty=true artifact', 'artifact_empty');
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
      contract_version: 'source-index/4.0.0',
      source_root: 'raw',
      index_sha256: null,
      sources: [
        {
          source_id: 'src-good',
          origin: { path: 'good.md', sha256: null },
          provenance: 'source',
          audit_layer: { mode: 'source_file' },
          coverage: { status: 'full' },
        },
        {
          source_id: 'src-sum',
          origin: { path: 'sum.md', sha256: null },
          provenance: 'unverified_summary',
          audit_layer: { mode: 'source_file' },
          coverage: { status: 'full' },
        },
        {
          source_id: 'src-unread',
          origin: { path: 'missing.mp4', sha256: null },
          coverage: { status: 'unread', reason: '未转写', impact_if_incomplete: '缺访谈' },
        },
        {
          source_id: 'src-excl',
          origin: { path: 'out.csv', sha256: null },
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
        contract_version: 'source-index/4.0.0',
        source_root: '.',
        index_sha256: null,
        sources: [
          {
            source_id: `va-${label}`,
            origin: { path: 'results.json', sha256: null },
            provenance: 'verified_derived',
            audit_layer: {
              mode: 'verified_analysis',
              artifacts: [{ path: 'results.json', sha256: '0'.repeat(64) }],
              derived_from_sources: derivedFromSources,
              upstream_source_index: { path: '../upstream/source-index.json' },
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

    // 3. 2-hop cross-project recursion: hop0 (unverified_summary) -> hop1 (omits upstream_provenance) -> hop2 (omits upstream_provenance)
    const hop0 = join(dir, 'hop0');
    const hop1 = join(dir, 'hop1');
    const hop2 = join(dir, 'hop2');
    mkdirSync(hop0, { recursive: true });
    mkdirSync(hop1, { recursive: true });
    mkdirSync(hop2, { recursive: true });
    writeFileSync(join(hop2, 'hop2-res.json'), JSON.stringify({ deep_tainted: 6543 }), 'utf8');
    writeFileSync(join(hop1, 'hop1-res.json'), JSON.stringify({ deep_tainted: 6543 }), 'utf8');
    writeFileSync(join(hop0, 'source-index.json'), JSON.stringify({
      contract_version: 'source-index/4.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [{
        source_id: 'src-deep-sum',
        origin: { path: 's.md', sha256: null },
        provenance: 'unverified_summary',
        audit_layer: { mode: 'source_file' },
        coverage: { status: 'full' },
      }],
      blind_spots: [],
    }, null, 2), 'utf8');
    writeFileSync(join(hop1, 'source-index.json'), JSON.stringify({
      contract_version: 'source-index/4.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [{
        source_id: 'va-hop1',
        origin: { path: 'hop1-res.json', sha256: null },
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          artifacts: [{ path: 'hop1-res.json', sha256: '0'.repeat(64) }],
          derived_from_sources: ['src-deep-sum'],
          upstream_source_index: { path: '../hop0/source-index.json' },
        },
        coverage: { status: 'full' },
      }],
      blind_spots: [],
    }, null, 2), 'utf8');
    const hop2Idx = join(hop2, 'source-index.json');
    writeFileSync(hop2Idx, JSON.stringify({
      contract_version: 'source-index/4.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [{
        source_id: 'va-hop2',
        origin: { path: 'hop2-res.json', sha256: null },
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          artifacts: [{ path: 'hop2-res.json', sha256: '0'.repeat(64) }],
          derived_from_sources: ['va-hop1'],
          upstream_source_index: { path: '../hop1/source-index.json' },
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
      '2-hop recursive taint from unverified_summary MUST exclude hop2 verified_analysis numbers',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 6.4 (Ticket #03): README & architecture document scripts/api.mjs ESM seam and entire package has zero forbidden glossary terms', async () => {
  const skillRoot = resolve(HERE, '..');
  const readmeText = readFileSync(join(skillRoot, 'TECHNICAL.md'), 'utf8');
  const archText = readFileSync(join(skillRoot, 'references', 'architecture.md'), 'utf8');

  // 1. In-process ESM interface documented in README directory tree & architecture module/seam tables
  assert.match(readmeText, /api\.mjs/, 'TECHNICAL.md directory structure must document scripts/api.mjs');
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
      contract_version: 'source-index/4.0.0',
      source_root: 'raw',
      index_sha256: null,
      sources: [{
        source_id: 'va-dangling',
        origin: { path: '../report.md', sha256: repSha },
        provenance: 'verified_derived',
        audit_layer: {
          mode: 'verified_analysis',
          method: 'test-box/v4',
          artifacts: [{ path: 'results.json', sha256: '0'.repeat(64) }],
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

test('Slice 7 (Ticket #01): ledger CLI supplies --scope / --coverage-scope migration hints via deprecatedFlags while non-ledger commands emit generic unknown-flag errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-deprecated-flags-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'doc.md'), '# 测试\n\n销售额 120 万。\n', 'utf8');
    const idxPath = join(dir, 'source-index.json');
    const initRes = await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
    assert.equal(initRes.code, 0, initRes.stderr);

    for (const [label, argv] of [
      ['register --scope', ['ledger', 'register', idxPath, '--id', 's1', '--path', 'doc.md', '--provenance', 'source', '--scope', '仅正文']],
      ['register --coverage-scope=...', ['ledger', 'register', idxPath, '--id', 's1', '--path', 'doc.md', '--provenance', 'source', '--coverage-scope=仅正文']],
      ['blind-spot --scope', ['ledger', 'blind-spot', idxPath, '--scope', '附录', '--reason', '未读', '--impact', '缺分渠道']],
      ['blind-spot --coverage-scope', ['ledger', 'blind-spot', idxPath, '--coverage-scope', '附录', '--reason', '未读', '--impact', '缺分渠道']],
    ]) {
      const res = await runFactCheck(argv);
      assert.equal(res.code, 2, `${label} must exit 2, got ${res.code} (${res.stderr})`);
      assert.match(res.stderr, /已退役/, `${label} stderr must mark flag deprecated: ${res.stderr}`);
      assert.match(res.stderr, /--read-scope.*--gap-scope|--gap-scope/, `${label} stderr must provide actionable scope migration hint: ${res.stderr}`);
    }

    const surfScope = await runFactCheck(['surface', join(dir, 'raw', 'doc.md'), '--scope', 'all']);
    assert.equal(surfScope.code, 2, `surface --scope must exit 2, got ${surfScope.code}`);
    assert.match(surfScope.stderr, /未知参数/, `surface --scope should report generic unknown flag: ${surfScope.stderr}`);
    assert.doesNotMatch(surfScope.stderr, /--read-scope|--gap-scope/, `surface --scope must not leak ledger migration hint: ${surfScope.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 8.1 (Ticket #05): fact-audit/2.0.0 retires 1.0.0/1.1.0, separates findings[] & orphan_notes[], omits blind_spots[], and enforces strict 1:1 surface_id reconciliation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-audit-v2-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'primary.md'), '样本 1000 人，其中 74 人满意；2023 年基期 100，2024 年 200。\n', 'utf8');
    writeFileSync(join(dir, 'raw', 'digest.md'), '二手摘要：市场 999 亿。\n', 'utf8');

    const idxPath = join(dir, 'source-index.json');
    await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
    await runFactCheck([
      'ledger', 'register', idxPath, '--id', 'src-primary', '--path', 'primary.md', '--provenance', 'source',
      '--coverage', 'partial', '--read-scope', '仅正文', '--gap-scope', '附录未读', '--reason', '未提供', '--impact', '缺分渠道明细',
    ]);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-digest', '--path', 'digest.md', '--provenance', 'unverified_summary']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-unread', '--path', 'missing.mp4', '--coverage', 'unread', '--reason', '未转写', '--impact', '缺音频']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-excl', '--path', 'out.csv', '--coverage', 'excluded', '--reason', '排除', '--impact', '缺海外', '--stamp']);
    const idxDoc = JSON.parse(readFileSync(idxPath, 'utf8'));

    const draftPath = join(dir, 'deliverable.md');
    writeFileSync(
      draftPath,
      [
        '满意度约 7%（74/1000），三年复合增速 26.0%。',
        '明年计划投入 5000 万元，详见第 9 节框架说明。',
      ].join('\n') + '\n',
      'utf8',
    );
    const surfPath = join(dir, 'surface.json');
    const surfRes = await runFactCheck(['surface', draftPath, '--source-index', idxPath, '--out', surfPath]);
    assert.equal(surfRes.code, 0, surfRes.stderr);
    const surfDoc = surfRes.out;
    const u7 = surfDoc.unmatched_in_sources.find((u) => u.surface === '7');
    const u26 = surfDoc.unmatched_in_sources.find((u) => u.surface === '26.0');
    const u5000 = surfDoc.unmatched_in_sources.find((u) => u.surface === '5000');
    const u9 = surfDoc.unmatched_in_sources.find((u) => u.surface === '9');
    assert.ok(u7 && u26 && u5000 && u9, `expected 4 orphans, got ${JSON.stringify(surfDoc.unmatched_in_sources)}`);

    const makeAudit = (over = {}) => ({
      contract_version: 'fact-audit/2.0.0',
      artifact: { path: 'deliverable.md', sha256: surfDoc.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-14T00:00:00Z' },
      surface: { path: 'surface.json', sha256: surfDoc.surface_sha256, unmatched_count: surfDoc.unmatched_in_sources.length },
      checker: 'hardening-v2',
      checked_at: '2026-12-14T00:00:00Z',
      findings: [],
      orphan_notes: [
        {
          surface_id: u7.id,
          surface: u7.surface,
          line: u7.line,
          category: 'derived',
          check: { op: 'pct', numerator: 74, denominator: 1000, reported: '7%' },
          evidence: { source_id: 'src-primary', anchor: { kind: 'line', value: '1' } },
          note: '74/1000=7.4% 四舍五入为 7%',
        },
        {
          surface_id: u26.id,
          surface: u26.surface,
          line: u26.line,
          category: 'derived',
          check: { formula: '(200 / 100) ^ (1 / 3) - 1', reported: '26.0%' },
          evidence: { source_id: 'src-primary', anchor: { kind: 'line', value: '1' } },
          note: '三年 CAGR 复算',
        },
        {
          surface_id: u5000.id,
          surface: u5000.surface,
          line: u5000.line,
          category: 'planned',
          note: '方案拟定明年预算目标',
        },
        {
          surface_id: u9.id,
          surface: u9.surface,
          line: u9.line,
          category: 'non_factual',
          note: '章节编号非业务指标',
        },
      ],
      ...over,
    });

    const runCase = async (name, doc, cmd = 'gate') => {
      const p = join(dir, `${name}.json`);
      writeFileSync(p, JSON.stringify(doc, null, 2), 'utf8');
      const r = await runFactCheck([cmd, p]);
      return { ...r, codes: (r.out?.errors || []).map((e) => e.code), warnCodes: (r.out?.warnings || []).map((w) => w.code) };
    };

    // 1. Clean v2.0.0 passes both audit & gate WITHOUT blind_spots[], WITHOUT recomputed/agrees, with <10% rounding & CAGR ^
    const okAudit = await runCase('clean-v2', makeAudit(), 'audit');
    assert.equal(okAudit.code, 0, `clean v2 audit failed: ${JSON.stringify(okAudit.out)}`);
    const okGate = await runCase('clean-v2', makeAudit(), 'gate');
    assert.equal(okGate.code, 0, `clean v2 gate failed: ${JSON.stringify(okGate.out)}`);
    assert.equal(okGate.out?.findings, 0);
    assert.equal(okGate.out?.orphan_notes, 4);

    // 2. Retire 1.0.0 AND 1.1.0 cleanly in both audit & gate
    for (const oldVer of ['fact-audit/1.0.0', 'fact-audit/1.1.0']) {
      for (const cmd of ['audit', 'gate']) {
        const res = await runCase(`retire-${oldVer.replace(/\W+/g, '-')}`, {
          contract_version: oldVer,
          artifact: { path: 'deliverable.md', sha256: surfDoc.artifact.sha256 },
          source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256 },
          suspects: [],
        }, cmd);
        assert.notEqual(res.code, 0, `${oldVer} must fail ${cmd}`);
        assert.ok(res.codes.includes('retired_fact_audit_contract'), `${oldVer} ${cmd} expected retired_fact_audit_contract, got ${JSON.stringify(res.codes)}`);
      }
    }

    // 3. Reject legacy blind_spots[] and suspects[] on fact-audit/2.0.0
    const withBlindSpots = await runCase('legacy-bs', makeAudit({ blind_spots: idxDoc.blind_spots }), 'gate');
    assert.notEqual(withBlindSpots.code, 0);
    assert.ok(withBlindSpots.codes.includes('additionalProperties'));

    const withSuspects = await runCase('legacy-susp', makeAudit({ suspects: [] }), 'gate');
    assert.notEqual(withSuspects.code, 0);
    assert.ok(withSuspects.codes.includes('additionalProperties'));

    // 4. Gate verifies blind spots directly against source-index.json (dropping blind_spot in source-index fails gate!)
    const badIdxDoc = structuredClone(idxDoc);
    badIdxDoc.blind_spots = [];
    badIdxDoc.index_sha256 = computeIndexSha256(badIdxDoc);
    const badIdxPath = join(dir, 'bad-bs-index.json');
    writeFileSync(badIdxPath, JSON.stringify(badIdxDoc, null, 2), 'utf8');
    const badIdxSurfPath = join(dir, 'bad-bs-surface.json');
    const badIdxSurf = (await runFactCheck(['surface', draftPath, '--source-index', badIdxPath, '--out', badIdxSurfPath])).out;
    const badIdxGate = await runCase('bad-idx-bs', makeAudit({
      source_index: { path: 'bad-bs-index.json', index_sha256: badIdxDoc.index_sha256, read_at: '2026-12-14T00:00:00Z' },
      surface: { path: 'bad-bs-surface.json', sha256: badIdxSurf.surface_sha256, unmatched_count: badIdxSurf.unmatched_in_sources.length },
    }), 'gate');
    assert.notEqual(badIdxGate.code, 0);
    assert.ok(badIdxGate.codes.includes('source_index_invalid'), `expected source_index_invalid, got ${JSON.stringify(badIdxGate.codes)}`);

    // 5. Strict 1:1 surface_id reconciliation: missing, fuzzy fallback rejected, duplicate, unknown, literal mismatch
    const missingOrphan = makeAudit();
    missingOrphan.orphan_notes = missingOrphan.orphan_notes.slice(0, 3);
    assert.ok((await runCase('missing-orphan', missingOrphan, 'gate')).codes.includes('unmatched_number_unaccounted'));

    // Zero fuzzy fallback: finding with id === u9.id and location.line === u9.line but NO surface_id MUST STILL FAIL
    const fuzzyAttempt = makeAudit();
    fuzzyAttempt.orphan_notes = fuzzyAttempt.orphan_notes.slice(0, 3);
    fuzzyAttempt.findings = [{
      id: u9.id,
      surface: u9.surface,
      location: { line: u9.line },
      kind: 'unsourced',
      verdict: 'accepted_with_caveat',
      decided_by: 'human',
      note: '试图靠行号与 id 模糊匹配',
    }];
    assert.ok((await runCase('fuzzy-fallback', fuzzyAttempt, 'gate')).codes.includes('unmatched_number_unaccounted'), 'fuzzy matching without explicit surface_id MUST be rejected');

    // Duplicate surface_id within orphan_notes[]
    const dupOrphan = makeAudit();
    dupOrphan.orphan_notes.push({ ...dupOrphan.orphan_notes[3] });
    assert.ok((await runCase('dup-orphan', dupOrphan, 'gate')).codes.includes('duplicate_surface_id'));

    // Duplicate surface_id across orphan_notes[] AND findings[]
    const dupCross = makeAudit();
    dupCross.findings = [{
      id: 'f-dup',
      surface_id: u5000.id,
      surface: '明年计划投入 5000 万元',
      kind: 'unsourced',
      verdict: 'accepted_with_caveat',
      decided_by: 'human',
      note: '人工保留',
    }];
    assert.ok((await runCase('dup-cross', dupCross, 'gate')).codes.includes('duplicate_surface_id'));

    // Unknown surface_id in orphan_notes[] and in findings[]
    const unkOrphan = makeAudit();
    unkOrphan.orphan_notes.push({ surface_id: 'u999', surface: '999', line: 1, category: 'non_factual', note: '幽灵编号' });
    assert.ok((await runCase('unk-orphan', unkOrphan, 'gate')).codes.includes('unknown_surface_id'));

    const unkFinding = makeAudit({
      findings: [{
        id: 'f-unk',
        surface_id: 'u888',
        surface: '888',
        kind: 'unsourced',
        verdict: 'accepted_with_caveat',
        decided_by: 'human',
        note: '人工保留',
      }],
    });
    assert.ok((await runCase('unk-finding', unkFinding, 'gate')).codes.includes('unknown_surface_id'));

    // Literal surface mismatch in orphan_notes[] and findings[]
    const litOrphan = makeAudit();
    litOrphan.orphan_notes[0] = { ...litOrphan.orphan_notes[0], surface: '7%' }; // u7.surface is '7', NOT '7%'
    assert.ok((await runCase('lit-orphan', litOrphan, 'gate')).codes.includes('orphan_surface_mismatch'));

    const litFinding = makeAudit();
    litFinding.orphan_notes = litFinding.orphan_notes.filter((n) => n.surface_id !== u5000.id);
    litFinding.findings = [{
      id: 'f-lit',
      surface_id: u5000.id,
      surface: '完全不相关的 1234',
      kind: 'unsourced',
      verdict: 'accepted_with_caveat',
      decided_by: 'human',
      note: '人工保留',
    }];
    assert.ok((await runCase('lit-finding', litFinding, 'gate')).codes.includes('orphan_surface_mismatch'));

    // Literal mismatch in findings[] also blocks accidental substring collision ("17%" must NOT match u7="7")
    const litSubstrFinding = makeAudit();
    litSubstrFinding.orphan_notes = litSubstrFinding.orphan_notes.filter((n) => n.surface_id !== u7.id);
    litSubstrFinding.findings = [{
      id: 'f-sub',
      surface_id: u7.id,
      surface: '误引用的 17%',
      kind: 'unsourced',
      verdict: 'accepted_with_caveat',
      decided_by: 'human',
      note: '人工保留',
    }];
    assert.ok((await runCase('lit-substr-finding', litSubstrFinding, 'gate')).codes.includes('orphan_surface_mismatch'));

    // Valid orphan accounted for inside findings[] (human accepted_with_caveat) passes gate!
    const validFindingOrphan = makeAudit();
    validFindingOrphan.orphan_notes = validFindingOrphan.orphan_notes.filter((n) => n.surface_id !== u5000.id);
    validFindingOrphan.findings = [{
      id: 'f-ok',
      surface_id: u5000.id,
      surface: '明年计划投入 5000 万元',
      kind: 'unsourced',
      verdict: 'accepted_with_caveat',
      decided_by: 'human',
      note: '管理层明确按预算口径保留',
    }];
    const okFindingOrphan = await runCase('valid-finding-orphan', validFindingOrphan, 'gate');
    assert.equal(okFindingOrphan.code, 0, `human-caveat finding reconciling orphan should pass: ${JSON.stringify(okFindingOrphan.out)}`);

    // 6. CLI check.tolerance emits derived_tolerance_forbidden
    const cliTol = makeAudit();
    cliTol.orphan_notes[0].check = { op: 'pct', numerator: 74, denominator: 1000, reported: '99%', tolerance: 1000 };
    const cliTolRes = await runCase('cli-tol', cliTol, 'gate');
    assert.notEqual(cliTolRes.code, 0);
    assert.ok(cliTolRes.codes.includes('derived_tolerance_forbidden'), `CLI gate must surface derived_tolerance_forbidden, got ${JSON.stringify(cliTolRes.codes)}`);

    // 7. Findings miscalc/confirmed in draft audit passes cleanly (does NOT falsely fail on wrong draft value), blocks gate!
    const miscalcDraft = makeAudit({
      findings: [{
        id: 'f-miscalc',
        surface: '满意度约 9%（实为 7.4%）',
        kind: 'miscalc',
        finding: '74/1000=7.4%，成稿错写为 9%',
        check: { op: 'pct', numerator: 74, denominator: 1000, reported: '9%' },
        verdict: 'confirmed',
        decided_by: 'agent',
        note: '改为 7% 或 7.4%',
      }],
    });
    const miscalcAuditRes = await runCase('miscalc-draft', miscalcDraft, 'audit');
    assert.equal(miscalcAuditRes.code, 0, `miscalc/confirmed with erroneous draft value must pass draft audit: ${JSON.stringify(miscalcAuditRes.out)}`);
    const miscalcGateRes = await runCase('miscalc-draft', miscalcDraft, 'gate');
    assert.notEqual(miscalcGateRes.code, 0);
    assert.ok(miscalcGateRes.codes.includes('confirmed_unresolved'));

    // Confirmed without note fails even in draft audit
    const confirmedNoNote = makeAudit({
      findings: [{ id: 'f-nn', surface: '错数', kind: 'drifting', verdict: 'confirmed', note: '' }],
    });
    assert.ok((await runCase('confirmed-no-note', confirmedNoNote, 'audit')).codes.includes('confirmed_without_note'));

    // Findings verdict='correct' rejected by schema
    const badVerdict = makeAudit({
      findings: [{ id: 'f-corr', surface: '7%', kind: 'miscalc', verdict: 'correct' }],
    });
    assert.ok((await runCase('verdict-correct', badVerdict, 'audit')).codes.includes('enum'));

    // Forbidden evidence citations in BOTH orphan_notes[] and findings[]
    for (const [badSrc, expectedCode] of [
      ['src-ghost', 'unknown_evidence_source'],
      ['src-unread', 'skipped_source_cited_as_evidence'],
      ['src-excl', 'skipped_source_cited_as_evidence'],
      ['src-digest', 'summary_cited_as_evidence'],
    ]) {
      const badOrphanEv = makeAudit();
      badOrphanEv.orphan_notes[0].evidence = { source_id: badSrc, anchor: { kind: 'line', value: '1' } };
      assert.ok((await runCase(`orphan-ev-${badSrc}`, badOrphanEv, 'gate')).codes.includes(expectedCode), `orphan_notes citing ${badSrc} must fail with ${expectedCode}`);

      const badFindingEv = makeAudit({
        findings: [{
          id: 'f-ev',
          surface: '某断言',
          kind: 'unsourced',
          evidence: { source_id: badSrc, anchor: { kind: 'line', value: '1' } },
          verdict: 'accepted_with_caveat',
          decided_by: 'human',
          note: '人工保留',
        }],
      });
      assert.ok((await runCase(`finding-ev-${badSrc}`, badFindingEv, 'gate')).codes.includes(expectedCode), `findings citing ${badSrc} must fail with ${expectedCode}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 8.2 (Ticket #05): fact-check audit init verifies all 3 SHA-256 bindings, writes relative paths & surface_id orphan slots, and blocks tampered/mismatched inputs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-audit-init-'));
  try {
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'survey.md'), '样本 120 人，其中 78 人愿意复购。\n', 'utf8');

    const idxPath = join(dir, 'source-index.json');
    await runFactCheck(['ledger', 'init', idxPath, '--source-root', 'raw']);
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-survey', '--path', 'survey.md', '--provenance', 'source', '--stamp']);
    const idxDoc = JSON.parse(readFileSync(idxPath, 'utf8'));

    const draftPath = join(dir, 'deliverable.md');
    writeFileSync(draftPath, '120 人中 78 人愿意复购（占 65%），明年计划投入 3000 万元。\n', 'utf8');
    const surfPath = join(dir, 'surface.json');
    const surfRes = await runFactCheck(['surface', draftPath, '--source-index', idxPath, '--out', surfPath]);
    assert.equal(surfRes.code, 0, surfRes.stderr);
    const surfDoc = surfRes.out;

    // 1. audit init --help exits 0
    const helpRes = await runFactCheck(['audit', 'init', '--help']);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /audit init/);

    // 2. Happy path into nested directory writes relative paths, all 3 SHA-256 bindings, and exact orphan_notes[] slots
    const nestedOut = join(dir, 'audit', 'pass-1', 'fact-audit.json');
    const initRes = await runFactCheck([
      'audit', 'init', draftPath,
      '--source-index', idxPath,
      '--surface', surfPath,
      '--out', nestedOut,
      '--checker', 'auditor-subagent-1',
    ]);
    assert.equal(initRes.code, 0, `audit init failed: ${initRes.stderr} ${initRes.stdout}`);
    assert.equal(existsSync(nestedOut), true);
    assert.equal(initRes.out?.ok, true);
    assert.equal(initRes.out?.contract_version, 'fact-audit/2.0.0');
    assert.equal(initRes.out?.artifact_sha256, surfDoc.artifact.sha256);
    assert.equal(initRes.out?.index_sha256, idxDoc.index_sha256);
    assert.equal(initRes.out?.surface_sha256, surfDoc.surface_sha256);
    assert.equal(initRes.out?.unmatched_count, 2);

    const scaffold = JSON.parse(readFileSync(nestedOut, 'utf8'));
    assert.equal(scaffold.contract_version, 'fact-audit/2.0.0');
    assert.equal(scaffold.artifact.path, '../../deliverable.md');
    assert.equal(scaffold.artifact.sha256, surfDoc.artifact.sha256);
    assert.equal(scaffold.source_index.path, '../../source-index.json');
    assert.equal(scaffold.source_index.index_sha256, idxDoc.index_sha256);
    assert.equal(scaffold.surface.path, '../../surface.json');
    assert.equal(scaffold.surface.sha256, surfDoc.surface_sha256);
    assert.equal(scaffold.surface.unmatched_count, 2);
    assert.equal(scaffold.checker, 'auditor-subagent-1');
    assert.equal(scaffold.blind_spots, undefined);
    assert.equal(scaffold.suspects, undefined);
    assert.deepEqual(scaffold.findings, []);
    assert.deepEqual(scaffold.orphan_notes, [
      { surface_id: 'u1', surface: '65', line: 1, category: null, note: '' },
      { surface_id: 'u2', surface: '3000', line: 1, category: null, note: '' },
    ]);

    // 3. Unfilled scaffold MUST NOT pass audit or gate (category: null blocks accidental rubber-stamping)
    assert.notEqual((await runFactCheck(['audit', nestedOut])).code, 0, 'unfilled scaffold must fail audit');
    assert.notEqual((await runFactCheck(['gate', nestedOut])).code, 0, 'unfilled scaffold must fail gate');

    // 4. Filling in the scaffolded orphan_notes[] slots passes gate cleanly using the relative paths!
    scaffold.orphan_notes[0] = {
      ...scaffold.orphan_notes[0],
      category: 'derived',
      check: { op: 'pct', numerator: 78, denominator: 120, reported: '65%' },
      evidence: { source_id: 'src-survey', anchor: { kind: 'line', value: '1' } },
      note: '78/120=65%',
    };
    scaffold.orphan_notes[1] = {
      ...scaffold.orphan_notes[1],
      category: 'planned',
      note: '明年预算计划',
    };
    writeFileSync(nestedOut, JSON.stringify(scaffold, null, 2) + '\n', 'utf8');
    const filledGate = await runFactCheck(['gate', nestedOut]);
    assert.equal(filledGate.code, 0, `filled scaffold from nested dir must pass gate: ${JSON.stringify(filledGate.out)}`);

    // 5. Default --checker omitted sets checker: null
    const noCheckerOut = join(dir, 'no-checker-audit.json');
    const noCheckerRes = await runFactCheck([
      'audit', 'init', draftPath, '--source-index', idxPath, '--surface', surfPath, '--out', noCheckerOut,
    ]);
    assert.equal(noCheckerRes.code, 0, noCheckerRes.stderr);
    const noCheckerDoc = JSON.parse(readFileSync(noCheckerOut, 'utf8'));
    assert.equal(noCheckerDoc.checker, null);
    assert.equal(noCheckerDoc.artifact.path, 'deliverable.md');
    assert.equal(noCheckerDoc.source_index.path, 'source-index.json');
    assert.equal(noCheckerDoc.surface.path, 'surface.json');

    // 5b. Zero-orphan deliverable: audit init creates empty orphan_notes[] and passes gate immediately
    const zeroDraft = join(dir, 'zero-orphan.md');
    writeFileSync(zeroDraft, '样本 120 人，其中 78 人愿意复购。\n', 'utf8');
    const zeroSurf = join(dir, 'zero-surface.json');
    assert.equal((await runFactCheck(['surface', zeroDraft, '--source-index', idxPath, '--out', zeroSurf])).code, 0);
    const zeroAudit = join(dir, 'zero-audit.json');
    const zeroInit = await runFactCheck(['audit', 'init', zeroDraft, '--source-index', idxPath, '--surface', zeroSurf, '--out', zeroAudit]);
    assert.equal(zeroInit.code, 0, zeroInit.stderr);
    assert.equal(zeroInit.out?.unmatched_count, 0);
    assert.equal((await runFactCheck(['gate', zeroAudit])).code, 0, 'zero-orphan audit init scaffold should pass gate directly');

    // 6. Negative checks: tampered surface, artifact mismatch, source_index mismatch, unstamped index, no-source-index surface
    const tamperSurfPath = join(dir, 'tampered-surface.json');
    writeFileSync(tamperSurfPath, JSON.stringify({ ...surfDoc, unmatched_in_sources: [] }, null, 2), 'utf8');
    const badOut1 = join(dir, 'should-not-exist-1.json');
    const rTamper = await runFactCheck(['audit', 'init', draftPath, '--source-index', idxPath, '--surface', tamperSurfPath, '--out', badOut1]);
    assert.notEqual(rTamper.code, 0);
    assert.match(rTamper.stderr, /surface_sha256_mismatch/);
    assert.equal(existsSync(badOut1), false);

    const otherDraft = join(dir, 'other-draft.md');
    writeFileSync(otherDraft, '改动后的成品 999。\n', 'utf8');
    const badOut2 = join(dir, 'should-not-exist-2.json');
    const rArtMis = await runFactCheck(['audit', 'init', otherDraft, '--source-index', idxPath, '--surface', surfPath, '--out', badOut2]);
    assert.notEqual(rArtMis.code, 0);
    assert.match(rArtMis.stderr, /surface_artifact_mismatch/);
    assert.equal(existsSync(badOut2), false);

    const unstampedIdxPath = join(dir, 'unstamped-index.json');
    writeFileSync(unstampedIdxPath, JSON.stringify({ ...idxDoc, index_sha256: null }, null, 2), 'utf8');
    const badOut3 = join(dir, 'should-not-exist-3.json');
    const rUnstamped = await runFactCheck(['audit', 'init', draftPath, '--source-index', unstampedIdxPath, '--surface', surfPath, '--out', badOut3]);
    assert.notEqual(rUnstamped.code, 0);
    assert.match(rUnstamped.stderr, /index_sha256_required/);
    assert.equal(existsSync(badOut3), false);

    const noIdxSurfPath = join(dir, 'standalone-surface.json');
    await runFactCheck(['surface', draftPath, '--out', noIdxSurfPath]);
    const badOut4 = join(dir, 'should-not-exist-4.json');
    const rNoUnmatched = await runFactCheck(['audit', 'init', draftPath, '--source-index', idxPath, '--surface', noIdxSurfPath, '--out', badOut4]);
    assert.notEqual(rNoUnmatched.code, 0);
    assert.match(rNoUnmatched.stderr, /surface_unmatched_missing/);
    assert.equal(existsSync(badOut4), false);

    // Restamp source-index after adding another source without re-running surface -> surface_source_index_mismatch
    writeFileSync(join(dir, 'raw', 'extra.md'), '新增来源 10。\n', 'utf8');
    await runFactCheck(['ledger', 'register', idxPath, '--id', 'src-extra', '--path', 'extra.md', '--provenance', 'source', '--stamp']);
    const badOut5 = join(dir, 'should-not-exist-5.json');
    const rIdxMis = await runFactCheck(['audit', 'init', draftPath, '--source-index', idxPath, '--surface', surfPath, '--out', badOut5]);
    assert.notEqual(rIdxMis.code, 0);
    assert.match(rIdxMis.stderr, /surface_source_index_mismatch/);
    assert.equal(existsSync(badOut5), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ticket 09 Doc Hygiene: active docs stay v4.0-clean, zero retired drift, valid internal links & SKILL.md <= 65 lines', () => {
  const skillRoot = resolve(HERE, '..');
  const activeDocs = [
    'SKILL.md',
    'README.md',
    'TECHNICAL.md',
    'GLOSSARY.md',
    'references/source-ledger.md',
    'references/fact-audit.md',
    'references/architecture.md',
  ];

  // 1. SKILL.md stays concise (<= 65 lines) under writing-for-agents discipline
  const skillMd = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8');
  const skillLines = skillMd.trimEnd().split(/\r?\n/);
  assert.ok(
    skillLines.length >= 40 && skillLines.length <= 65,
    `SKILL.md must stay concise (40..65 lines), got ${skillLines.length}`,
  );

  // 2. Zero retired pre-v4.0 contracts, flags, or removed heuristics in active docs
  const retiredPatterns = [
    ['source-index/2.0.0', /source-index\/2\.0\.0/],
    ['2.1.0', /\b2\.1\.0\b/],
    ['3.0.0', /\b3\.0\.0\b/],
    ['fact-audit/1.0.0', /fact-audit\/1\.0\.0/],
    ['1.1.0', /\b1\.1\.0\b/],
    ['register-batch', /register-batch/],
    ['--replace-ids', /--replace-ids/],
    ['verifyHint', /verifyHint/],
    ['CJK_NUM', /CJK_NUM/],
    ['repaired_from', /repaired_from/],
    ['analysis_artifacts', /analysis_artifacts/],
    ['ledger stamp', /\bledger\s+stamp\b/],
    ['suspects', /\bsuspects\b/],
    ['recomputed', /\brecomputed\b/],
    ['agrees', /\bagrees\b/],
  ];

  const markdownLinkRe = /\[[^\]]*\]\(([^)]+)\)/g;
  for (const relDoc of activeDocs) {
    const absDoc = join(skillRoot, relDoc);
    const text = readFileSync(absDoc, 'utf8');
    for (const [label, re] of retiredPatterns) {
      assert.equal(
        re.test(text),
        false,
        `${relDoc} contains retired pre-v4.0 token ${JSON.stringify(label)}`,
      );
    }
    // Verify all relative Markdown links stay contained within planners-fact-check and point to existing files
    const docDir = dirname(absDoc);
    for (const match of text.matchAll(markdownLinkRe)) {
      const rawTarget = match[1].trim().split(/\s+/)[0];
      if (!rawTarget || /^[a-z][a-z0-9+.-]*:/i.test(rawTarget) || rawTarget.startsWith('#')) continue;
      const cleanTarget = rawTarget.split('#')[0].split('?')[0];
      if (!cleanTarget) continue;
      const resolved = resolve(docDir, cleanTarget);
      assert.ok(
        resolved === skillRoot || resolved.startsWith(`${skillRoot}/`),
        `${relDoc} has Markdown link escaping skill root: ${rawTarget}`,
      );
      assert.ok(
        existsSync(resolved),
        `${relDoc} has broken internal Markdown link: ${rawTarget}`,
      );
    }
  }

  // 3. Required v4.0 anchors & canonical attribution present
  const requiredByDoc = {
    'SKILL.md': [
      '阿祖不看 TVC',
      '[demyth.info](https://demyth.info)',
      'source-index/4.0.0',
      'fact-surface/2.0.0',
      'fact-audit/2.0.0',
      '--json-stdin',
      'ledger remove',
      'ledger extract',
      'audit init',
      'findings[]',
      'orphan_notes[]',
    ],
    'references/source-ledger.md': [
      'source-index/4.0.0',
      'ledger extract',
      '多模态',
      'meta',
      'audit_layer.artifacts[]',
      'ledger remove',
      'replaces',
      '--json-stdin',
    ],
    'references/fact-audit.md': [
      'fact-surface/2.0.0',
      'fact-audit/2.0.0',
      'audit init',
      'findings[]',
      'orphan_notes[]',
      'surface_id',
      'derived_tolerance_forbidden',
      '多模态',
    ],
    'references/architecture.md': [
      'source-index/4.0.0',
      'fact-surface/2.0.0',
      'fact-audit/2.0.0',
      'extract-core.mjs',
      'audit init',
      'audit_layer.artifacts[]',
    ],
    'README.md': ['阿祖不看 TVC', '[demyth.info](https://demyth.info)', '](TECHNICAL.md)'],
    'TECHNICAL.md': [
      'source-index/4.0.0',
      'fact-surface/2.0.0',
      'fact-audit/2.0.0',
      'ledger extract',
      'audit init',
      'findings[]',
      'orphan_notes[]',
    ],
  };
  for (const [relDoc, tokens] of Object.entries(requiredByDoc)) {
    const text = readFileSync(join(skillRoot, relDoc), 'utf8');
    for (const tok of tokens) {
      assert.ok(text.includes(tok), `${relDoc} must document v4.0 anchor ${JSON.stringify(tok)}`);
    }
  }
});

test('Review Fix #1: getPermittedArtifactRoots does not widen to commonAncestorDir (rejects sibling-project escape under /tmp)', async () => {
  const { createHash } = await import('node:crypto');
  const { basename } = await import('node:path');
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');

  const dirA = mkdtempSync(join(tmpdir(), 'fc-sib-idx-'));
  const dirB = mkdtempSync(join(tmpdir(), 'fc-sib-src-'));
  const dirC = mkdtempSync(join(tmpdir(), 'fc-sib-victim-'));
  try {
    writeFileSync(join(dirB, 'input.md'), 'Revenue 120.\n', 'utf8');
    writeFileSync(join(dirB, 'allowed-in-src.txt'), 'ok in source_root\n', 'utf8');
    writeFileSync(join(dirA, 'allowed-in-idx.txt'), 'ok in indexDir\n', 'utf8');
    const secretContent = 'top-secret sibling project data\n';
    writeFileSync(join(dirC, 'secret.txt'), secretContent, 'utf8');

    const idxPath = join(dirA, 'source-index.json');
    const relSrcRoot = `../${basename(dirB)}`;
    const relVictimArt = `../${basename(dirC)}/secret.txt`;

    const initRes = await runFactCheck(['ledger', 'init', idxPath, '--source-root', relSrcRoot]);
    assert.equal(initRes.code, 0, initRes.stderr);

    // Registering artifacts inside indexDir or sourceRoot must succeed
    const okRes = await runFactCheck(['ledger', 'register', idxPath, '--json-stdin', '--stamp', '--strict-files'], {
      input: JSON.stringify({
        source_id: 'src-legit',
        origin: { path: 'input.md' },
        provenance: 'source',
        audit_layer: {
          mode: 'source_file',
          artifacts: [
            { path: 'allowed-in-idx.txt' },
            { path: `${relSrcRoot}/allowed-in-src.txt` },
          ],
        },
      }),
    });
    assert.equal(okRes.code, 0, `legit artifacts in indexDir/sourceRoot should succeed: ${okRes.stderr}\n${okRes.stdout}`);

    // Registering artifact in sibling /tmp project dirC must be rejected with artifact_path_invalid
    const escReg = await runFactCheck(['ledger', 'register', idxPath, '--json-stdin'], {
      input: JSON.stringify({
        source_id: 'src-escape',
        origin: { path: 'input.md' },
        provenance: 'source',
        audit_layer: {
          mode: 'source_file',
          artifacts: [{ path: relVictimArt }],
        },
      }),
    });
    assert.notEqual(escReg.code, 0, 'sibling-project artifact escape during register must be rejected');
    assert.match(`${escReg.stderr}\n${escReg.stdout}`, /artifact_path_invalid/);

    // Direct tampering of source-index.json pointing to sibling dirC must fail ledger validate
    const doc = JSON.parse(readFileSync(idxPath, 'utf8'));
    doc.index_sha256 = null;
    doc.sources[0].audit_layer.artifacts.push({
      path: relVictimArt,
      sha256: sha(Buffer.from(secretContent, 'utf8')),
    });
    writeFileSync(idxPath, JSON.stringify(doc, null, 2));
    const escVal = await runFactCheck(['ledger', 'validate', idxPath, '--strict-files']);
    assert.notEqual(escVal.code, 0, 'sibling-project artifact escape during validate must be rejected');
    assert.match(`${escVal.stderr}\n${escVal.stdout}`, /artifact_path_invalid/);
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(dirC, { recursive: true, force: true });
  }
});

test('Review Fix #2: evalSafeFormula unary vs exponentiation precedence (-2 ^ 2 === -4)', () => {
  assert.equal(evalSafeFormula('-2 ^ 2'), -4, '-2 ^ 2 must evaluate as -(2 ** 2) = -4');
  assert.equal(evalSafeFormula('0 - 2 ^ 2'), -4, '0 - 2 ^ 2 must match -2 ^ 2 = -4');
  assert.equal(evalSafeFormula('(-2) ^ 2'), 4, 'parenthesized (-2) ^ 2 must equal 4');
  assert.equal(evalSafeFormula('2 ^ -3'), 0.125, '2 ^ -3 must evaluate unary minus in exponent = 0.125');
  assert.equal(evalSafeFormula('2 ^ 3 ^ 2'), 512, '2 ^ 3 ^ 2 must remain right-associative = 512');
  assert.equal(evalSafeFormula('3 * -2 ^ 2'), -12, '3 * -2 ^ 2 must equal 3 * (-(2^2)) = -12');
});

test('Review Fix #3: surface loudly rejects missing, null, or legacy/invalid provenance on non-skipped sources', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-surface-prov-'));
  try {
    writeFileSync(join(dir, 'src.md'), '营收 888 亿元。\n', 'utf8');
    writeFileSync(join(dir, 'draft.md'), '营收 888 亿元。\n', 'utf8');

    const badValues = [
      ['legacy summary', { provenance: 'summary' }],
      ['null provenance', { provenance: null }],
      ['missing provenance', {}],
      ['bogus provenance', { provenance: 'primary' }],
    ];
    for (const [label, provPatch] of badValues) {
      const idxPath = join(dir, 'source-index.json');
      const idxDoc = {
        contract_version: 'source-index/4.0.0',
        source_root: '.',
        index_sha256: null,
        sources: [
          {
            source_id: 'src-bad-prov',
            origin: { path: 'src.md', sha256: 'a'.repeat(64) },
            ...provPatch,
            coverage: { status: 'full' },
            audit_layer: { mode: 'source_file' },
          },
        ],
        blind_spots: [],
      };
      writeFileSync(idxPath, JSON.stringify(idxDoc, null, 2));
      const res = await runFactCheck(['surface', join(dir, 'draft.md'), '--source-index', idxPath]);
      assert.notEqual(res.code, 0, `surface must loudly reject ${label} instead of admitting into readable_sources`);
      assert.match(`${res.stderr}\n${res.stdout}`, /invalid_provenance|provenance/i);
    }

    // Skipped (unread/excluded) source without provenance MUST still succeed in surface
    const okIdxPath = join(dir, 'source-index-ok.json');
    writeFileSync(okIdxPath, JSON.stringify({
      contract_version: 'source-index/4.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [
        {
          source_id: 'src-unread',
          origin: { path: 'missing.md', sha256: null },
          coverage: { status: 'unread', reason: '未交付', impact_if_incomplete: '缺数据' },
        },
        {
          source_id: 'src-valid',
          origin: { path: 'src.md', sha256: 'a'.repeat(64) },
          provenance: 'source',
          coverage: { status: 'full' },
          audit_layer: { mode: 'source_file' },
        },
      ],
      blind_spots: [],
    }, null, 2));
    const okRes = await runFactCheck(['surface', join(dir, 'draft.md'), '--source-index', okIdxPath]);
    assert.equal(okRes.code, 0, `surface should allow skipped source without provenance: ${okRes.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Review Fix #4: findingContainsExactLiteral respects comma-grouped numeric boundaries (1,200 never matches orphan 200 or 1)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-comma-boundary-'));
  try {
    writeFileSync(join(dir, 'src.md'), '基线指标为 999。\n', 'utf8');
    const draftPath = join(dir, 'draft.md');
    writeFileSync(draftPath, '指标一为 200，指标二为 1，指标三为 1,200。\n', 'utf8');
    const idxPath = join(dir, 'source-index.json');
    const surfPath = join(dir, 'surface.json');
    const auditPath = join(dir, 'fact-audit.json');

    assert.equal((await runFactCheck(['ledger', 'init', idxPath, '--source-root', '.'])).code, 0);
    assert.equal((await runFactCheck([
      'ledger', 'register', idxPath,
      '--id', 'src-1', '--path', 'src.md', '--provenance', 'source', '--stamp',
    ])).code, 0);
    assert.equal((await runFactCheck([
      'surface', draftPath, '--source-index', idxPath, '--out', surfPath,
    ])).code, 0);
    assert.equal((await runFactCheck([
      'audit', 'init', draftPath, '--source-index', idxPath, '--surface', surfPath, '--out', auditPath,
    ])).code, 0);

    const baseAudit = JSON.parse(readFileSync(auditPath, 'utf8'));
    const u200 = baseAudit.orphan_notes.find((n) => n.surface === '200');
    const u1 = baseAudit.orphan_notes.find((n) => n.surface === '1');
    const u1200 = baseAudit.orphan_notes.find((n) => n.surface === '1,200');
    assert.ok(u200 && u1 && u1200, 'expected orphans 200, 1, and 1,200 in surface');

    const runAuditDoc = async (name, doc) => {
      const p = join(dir, `${name}.json`);
      writeFileSync(p, JSON.stringify(doc, null, 2));
      const r = await runFactCheck(['gate', p]);
      const parsed = JSON.parse(r.stdout || '{}');
      return { code: r.code, codes: (parsed.errors || []).map((e) => e.code) };
    };

    // Orphan "200" MUST NOT match inside "1,200"
    const bad200 = structuredClone(baseAudit);
    bad200.orphan_notes = bad200.orphan_notes
      .filter((n) => n.surface_id !== u200.surface_id)
      .map((n) => ({ ...n, category: 'non_factual', note: '示例编号' }));
    bad200.findings = [{
      id: 'f-comma-200',
      surface_id: u200.surface_id,
      surface: '成本 1,200 万元',
      kind: 'unsourced',
      verdict: 'accepted_with_caveat',
      decided_by: 'human',
      note: '人工保留',
    }];
    const res200 = await runAuditDoc('bad-200', bad200);
    assert.ok(res200.codes.includes('orphan_surface_mismatch'), `orphan "200" must NOT match "1,200", got codes=${JSON.stringify(res200.codes)}`);

    // Orphan "1" MUST NOT match inside "1,200"
    const bad1 = structuredClone(baseAudit);
    bad1.orphan_notes = bad1.orphan_notes
      .filter((n) => n.surface_id !== u1.surface_id)
      .map((n) => ({ ...n, category: 'non_factual', note: '示例编号' }));
    bad1.findings = [{
      id: 'f-comma-1',
      surface_id: u1.surface_id,
      surface: '成本 1,200 万元',
      kind: 'unsourced',
      verdict: 'accepted_with_caveat',
      decided_by: 'human',
      note: '人工保留',
    }];
    const res1 = await runAuditDoc('bad-1', bad1);
    assert.ok(res1.codes.includes('orphan_surface_mismatch'), `orphan "1" must NOT match "1,200", got codes=${JSON.stringify(res1.codes)}`);

    // Exact comma-grouped orphan "1,200" inside "成本 1,200 万元" AND "200" followed by ", " MUST PASS
    const good = structuredClone(baseAudit);
    good.orphan_notes = good.orphan_notes
      .filter((n) => n.surface_id !== u1200.surface_id && n.surface_id !== u200.surface_id)
      .map((n) => ({ ...n, category: 'non_factual', note: '示例编号' }));
    good.findings = [
      {
        id: 'f-ok-1200',
        surface_id: u1200.surface_id,
        surface: '成本 1,200 万元',
        kind: 'unsourced',
        verdict: 'accepted_with_caveat',
        decided_by: 'human',
        note: '人工保留',
      },
      {
        id: 'f-ok-200',
        surface_id: u200.surface_id,
        surface: '营收 200, 利润 300',
        kind: 'unsourced',
        verdict: 'accepted_with_caveat',
        decided_by: 'human',
        note: '人工保留',
      },
    ];
    const resGood = await runAuditDoc('good-comma', good);
    assert.equal(resGood.code, 0, `exact "1,200" and "200, " should pass gate, got codes=${JSON.stringify(resGood.codes)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Review Fix #5: checkCoverage (validate) matches validateAndBuildEntry (register) parity for partial|sampled reason and impact_if_incomplete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-cov-parity-'));
  try {
    writeFileSync(join(dir, 'src.md'), 'Revenue 100.\n', 'utf8');
    const idxPath = join(dir, 'source-index.json');
    assert.equal((await runFactCheck(['ledger', 'init', idxPath, '--source-root', '.'])).code, 0);
    assert.equal((await runFactCheck([
      'ledger', 'register', idxPath, '--json-stdin', '--stamp',
    ], {
      input: JSON.stringify({
        source_id: 'src-part',
        origin: { path: 'src.md' },
        provenance: 'source',
        coverage: {
          status: 'partial',
          read_scope: '第 1-3 页',
          reason: '附录未整理',
          impact_if_incomplete: '区域拆分未知',
        },
        blind_spot: {
          source_id: 'src-part',
          gap_scope: '第 4-10 页',
          reason: '附录未整理',
          impact: '区域拆分未知',
        },
      }),
    })).code, 0);

    const baseDoc = JSON.parse(readFileSync(idxPath, 'utf8'));

    for (const status of ['partial', 'sampled']) {
      // Missing reason in validate -> must hard-fail with coverage_reason_required
      const noReason = structuredClone(baseDoc);
      noReason.index_sha256 = null;
      noReason.sources[0].coverage = {
        status,
        read_scope: '第 1-3 页',
        reason: null,
        impact_if_incomplete: '区域拆分未知',
      };
      const noReasonPath = join(dir, `${status}-no-reason.json`);
      writeFileSync(noReasonPath, JSON.stringify(noReason, null, 2));
      const rNoReason = await runFactCheck(['ledger', 'validate', noReasonPath]);
      const noReasonCodes = (JSON.parse(rNoReason.stdout || '{}').errors || []).map((e) => e.code);
      assert.notEqual(rNoReason.code, 0, `${status} without reason must fail validate`);
      assert.ok(noReasonCodes.includes('coverage_reason_required'), `expected coverage_reason_required for ${status}, got ${JSON.stringify(noReasonCodes)}`);

      // Missing impact_if_incomplete in validate -> must hard-fail with coverage_impact_required (matching register)
      const noImpact = structuredClone(baseDoc);
      noImpact.index_sha256 = null;
      noImpact.sources[0].coverage = {
        status,
        read_scope: '第 1-3 页',
        reason: '附录未整理',
        impact_if_incomplete: null,
      };
      const noImpactPath = join(dir, `${status}-no-impact.json`);
      writeFileSync(noImpactPath, JSON.stringify(noImpact, null, 2));
      const rNoImpact = await runFactCheck(['ledger', 'validate', noImpactPath]);
      const noImpactCodes = (JSON.parse(rNoImpact.stdout || '{}').errors || []).map((e) => e.code);
      assert.notEqual(rNoImpact.code, 0, `${status} without impact_if_incomplete must fail validate`);
      assert.ok(noImpactCodes.includes('coverage_impact_required'), `expected coverage_impact_required for ${status}, got ${JSON.stringify(noImpactCodes)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Review Fix #6: import-analysis rejects legacy manifest.analysis_artifacts without canonical manifest.artifacts', async () => {
  const { createHash } = await import('node:crypto');
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');

  const dir = mkdtempSync(join(tmpdir(), 'fc-legacy-manifest-art-'));
  try {
    mkdirSync(join(dir, 'up'), { recursive: true });
    mkdirSync(join(dir, 'down'), { recursive: true });
    writeFileSync(join(dir, 'up', 'raw.md'), '营收 500 万元。\n', 'utf8');
    const reportText = '# 分析报告\n\n营收 500 万元。\n';
    writeFileSync(join(dir, 'up', 'report.md'), reportText, 'utf8');
    const upIdx = join(dir, 'up', 'source-index.json');
    assert.equal((await runFactCheck(['ledger', 'init', upIdx, '--source-root', '.'])).code, 0);
    assert.equal((await runFactCheck([
      'ledger', 'register', upIdx, '--id', 'raw-1', '--path', 'raw.md', '--provenance', 'source', '--stamp',
    ])).code, 0);

    const legacyManifest = join(dir, 'up', 'verified-analysis.json');
    writeFileSync(legacyManifest, JSON.stringify({
      source_id: 'va-legacy',
      report_path: 'report.md',
      source_index: 'source-index.json',
      derived_from_sources: ['raw-1'],
      analysis_artifacts: [{ path: 'report.md', sha256: sha(Buffer.from(reportText, 'utf8')), role: 'report_markdown' }],
    }, null, 2));

    const downIdx = join(dir, 'down', 'source-index.json');
    assert.equal((await runFactCheck(['ledger', 'init', downIdx, '--source-root', '.'])).code, 0);
    const res = await runFactCheck(['ledger', 'import-analysis', downIdx, '--manifest', legacyManifest, '--stamp']);
    assert.notEqual(res.code, 0, 'import-analysis must reject legacy manifest.analysis_artifacts without canonical artifacts');
    assert.match(`${res.stderr}\n${res.stdout}`, /artifacts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Review Fix #7: SKILL.md OKR section stays in pure GLOSSARY domain terms without raw JSON fields or CLI flags', () => {
  const skillRoot = resolve(HERE, '..');
  const skillMd = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8');
  const skillLines = skillMd.trimEnd().split(/\r?\n/);
  assert.ok(skillLines.length >= 40 && skillLines.length <= 60, `SKILL.md should stay within 40..60 lines, got ${skillLines.length}`);

  const okrMatch = skillMd.match(/## 目标与判据（OKR）([\s\S]*?)\n## /);
  assert.ok(okrMatch, 'SKILL.md must have an OKR section');
  const okrBody = okrMatch[1];
  const forbiddenInOkr = [
    'audit_layer.artifacts',
    'findings[]',
    'orphan_notes[]',
    'surface_id',
    'audit init',
    '`meta`',
    'source-index/4.0.0',
    'fact-audit/2.0.0',
  ];
  for (const tok of forbiddenInOkr) {
    assert.equal(okrBody.includes(tok), false, `OKR section must not contain raw CLI/JSON token ${JSON.stringify(tok)}`);
  }
});
