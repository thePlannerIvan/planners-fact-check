#!/usr/bin/env node
/**
 * planners-fact-check 总回归入口（唯一命令：node evals/run.mjs）。
 *
 * 覆盖：
 *   1. 核心枚举、交付硬门禁（fact-audit/1.1.0）与续检一致性；
 *   2. 来源台账契约回归（evals/source-index.mjs）；
 *   3. 来源台账 CLI 与并发锁回归（evals/source-index-cli.mjs）；
 *   4. 四重确定性门禁回归（evals/guardrails.mjs）；
 *   5. v3 统一 CLI、四漏洞封堵与 verified_analysis 回归（evals/v3-unified-cli.mjs）。
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFactCheck } from '../scripts/api.mjs';
import { computeIndexSha256 } from '../scripts/lib/json-hash.mjs';
import { runSourceIndexEvals } from './source-index.mjs';
import { runSourceIndexCliEvals } from './source-index-cli.mjs';
import { runGuardrailEvals } from './guardrails.mjs';
import { runV3UnifiedCliEvals } from './v3-unified-cli.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const sha = (b) => createHash('sha256').update(b).digest('hex');

let failed = 0;
let assertions = 0;
const ok = (m) => { assertions += 1; console.log(`  ✓ ${m}`); };
const bad = (m) => { failed += 1; assertions += 1; console.log(`  ✗ ${m}`); };
const run = async (args) => {
  const r = await runFactCheck(args);
  return { code: r.status, out: r.json, stderr: r.stderr };
};
const codes = (r) => (r.out?.errors || []).map((e) => e.code);

const dir = mkdtempSync(join(tmpdir(), 'factcheck-'));
const tmp = (name, content) => { const p = join(dir, name); writeFileSync(p, content, 'utf8'); return p; };

// ---------- 样例 ----------
const SOURCE_MD = `# 消费者调研

样本 120 人，其中 78 人表示愿意复购。

2024 年销量 1020 台，同比增长 12%。

受访者原话：“价格是我唯一犹豫的地方。”
`;
const CLEAN_MD = `# 复购研究结论

120 位受访者里，78 人表示愿意复购（占 65%）。

2024 年销量 1020 台，同比增长 12%。

一位受访者说：“价格是我唯一犹豫的地方。”
`;
const DRIFT_MD = `# 复购研究结论

1. 样本规模：120 位受访者里，78 人表示愿意复购（占 78%）。

2. 2024 年销量 1200 台，同比增长 12%。

3. 一定会有更多消费者愿意复购。

据调研，八成消费者认为价格是首要问题。
`;

tmp('source.md', SOURCE_MD);
const cleanPath = tmp('clean.md', CLEAN_MD);
const driftPath = tmp('drift.md', DRIFT_MD);

// 规范 source-index/3.0.0（含 read_scope / gap_scope 与 canonical index_sha256）
const sourceIndex = {
  contract_version: 'source-index/3.0.0',
  source_root: '.',
  index_sha256: null,
  sources: [{
    source_id: 'src-survey',
    origin: { path: 'source.md', sha256: sha(Buffer.from(SOURCE_MD)), bytes: Buffer.byteLength(SOURCE_MD) },
    kind: 'document',
    provenance: 'source',
    role: '消费者调研原始记录',
    audit_layer: { mode: 'source_file', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null },
    coverage: { status: 'partial', read_scope: '仅正文', reason: '附录未纳入', impact_if_incomplete: '附录里的分渠道数据无法核对', counts: null },
    anchors: [{ kind: 'section', value: '消费者调研' }],
  }],
  blind_spots: [{ source_id: 'src-survey', gap_scope: '附录分渠道数据', reason: '未纳入本轮阅读', impact: '分渠道结论无法核对' }],
};
sourceIndex.index_sha256 = computeIndexSha256(sourceIndex);
const srcIdxPath = tmp('source-index.json', JSON.stringify(sourceIndex, null, 2));

const driftSurfPath = join(dir, 'drift-surface.json');
const driftSurf = (await run(['surface', driftPath, '--source-index', srcIdxPath, '--out', driftSurfPath])).out;

const cleanSurfPath = join(dir, 'clean-surface.json');
const cleanSurf = (await run(['surface', cleanPath, '--source-index', srcIdxPath, '--out', cleanSurfPath])).out;

const auditFor = (artifactPath, surfDoc, surfFilename, over = {}) => ({
  contract_version: 'fact-audit/1.1.0',
  artifact: { path: artifactPath.split('/').pop(), sha256: sha(readFileSync(artifactPath)) },
  source_index: { path: 'source-index.json', index_sha256: sourceIndex.index_sha256, read_at: '2026-12-07' },
  surface: {
    path: surfFilename,
    sha256: surfDoc.surface_sha256,
    unmatched_count: surfDoc.unmatched_in_sources.length,
  },
  checker: 'evals/run.mjs',
  checked_at: '2026-12-07',
  blind_spots: [{ source_id: 'src-survey', gap_scope: '附录分渠道数据', reason: '未纳入本轮阅读', impact: '分渠道结论无法核对' }],
  suspects: [],
  ...over,
});

console.log('事实核查 · 回归');

// ---------- 1. 核对地图不许漏 ----------
console.log('\n[枚举：核对地图不许漏]');
{
  const r = await run(['surface', driftPath]);
  const surfaces = (r.out?.candidates || []).map((c) => c.surface);
  const mustCatch = ['120', '78', '2024', '1200', '12', '八成'];
  const missed = mustCatch.filter((s) => !surfaces.includes(s));
  if (r.code === 0 && missed.length === 0) ok(`抓全了 ${mustCatch.length} 个：${mustCatch.join(' / ')}`);
  else bad(`漏了：${JSON.stringify(missed)}（抓到 ${JSON.stringify(surfaces)}）`);

  const ordinals = (r.out?.candidates || []).filter((c) => c.matched.includes('number') && c.surface === '1' && /^\s*1\.\s+样本规模/.test(c.context));
  if (ordinals.length === 0) ok('行首列表序号不算事实');
  else bad(`把列表序号当成了事实：${JSON.stringify(ordinals)}`);

  const r2 = await run(['surface', cleanPath]);
  const s2 = (r2.out?.candidates || []).map((c) => c.surface);
  const miss2 = ['120', '78', '65', '1020', '12'].filter((x) => !s2.includes(x));
  if (miss2.length === 0) ok('干净成品也抓全（120 / 78 / 65 / 1020 / 12）');
  else bad(`干净成品漏了：${JSON.stringify(miss2)}`);
}

// ---------- 2. 交付门（fact-audit/1.1.0） ----------
console.log('\n[交付门：必须拦得住]');
{
  const p = tmp('a-pending.json', JSON.stringify(auditFor(driftPath, driftSurf, 'drift-surface.json', {
    suspects: [{ id: 's1', surface: '占 78%', location: { line: 3 }, kind: 'miscalc', class: 'derived', verdict: 'pending' }],
  }), null, 2));
  const r = await run(['gate', p]);
  if (r.code !== 0 && codes(r).includes('pending_verdict')) ok('未裁定 → pending_verdict');
  else bad(`未裁定没拦住：${JSON.stringify(codes(r))}`);

  const rDraft = await run(['audit', p]);
  if (rDraft.code === 0) ok('草稿模式（audit）允许未裁定（只有警告）');
  else bad(`草稿模式不该拦：${JSON.stringify(codes(rDraft))}`);

  const p2 = tmp('a-nonote.json', JSON.stringify(auditFor(driftPath, driftSurf, 'drift-surface.json', {
    suspects: [{ id: 's1', surface: '1200 台', location: { line: 5 }, kind: 'drifting', class: 'quoted', verdict: 'confirmed' }],
  }), null, 2));
  const r2 = await run(['gate', p2]);
  if (r2.code !== 0 && codes(r2).includes('confirmed_without_note') && codes(r2).includes('confirmed_unresolved')) {
    ok('判为要改未写 note 且未修正 → confirmed_without_note + confirmed_unresolved');
  } else {
    bad(`confirmed 未按预期拦住：${JSON.stringify(codes(r2))}`);
  }

  const p3 = tmp('a-caveat.json', JSON.stringify(auditFor(driftPath, driftSurf, 'drift-surface.json', {
    suspects: [{ id: 's1', surface: '八成消费者', location: { line: 9 }, kind: 'unsourced', class: 'quoted', verdict: 'accepted_with_caveat', note: '待补来源', decided_by: 'agent' }],
  }), null, 2));
  const r3 = await run(['gate', p3]);
  if (r3.code !== 0 && codes(r3).includes('caveat_not_human')) ok('机器替人接受带保留的事实 → caveat_not_human');
  else bad(`机器代替人接受没拦住：${JSON.stringify(codes(r3))}`);

  // Clean artifact: 65 is derived from 78/120 -> verified by script and passes gate
  const u65 = cleanSurf.unmatched_in_sources.find((u) => u.surface === '65');
  const p4 = tmp('a-ok.json', JSON.stringify(auditFor(cleanPath, cleanSurf, 'clean-surface.json', {
    suspects: [{
      id: u65.id,
      surface: '65',
      location: { line: u65.line },
      kind: 'miscalc',
      class: 'derived',
      check: { op: 'pct', numerator: 78, denominator: 120, reported: '65%', recomputed: '65%', agrees: true },
      evidence: { source_id: 'src-survey', anchor: { kind: 'section', value: '消费者调研' } },
      verdict: 'correct',
      decided_by: 'agent',
      finding: '78/120=65%',
    }],
  }), null, 2));
  const r4 = await run(['gate', p4]);
  if (r4.code === 0) ok('fact-audit/1.1.0 + source-index/3.0.0 四重门禁通过 → gate 放行');
  else bad(`该放行却没放行：${JSON.stringify(codes(r4))} ${JSON.stringify(r4.out?.errors)}`);
}

// ---------- 3. 一致性与盲区 ----------
console.log('\n[一致性与盲区]');
{
  const auditPath = tmp('a-stale.json', JSON.stringify(auditFor(cleanPath, cleanSurf, 'clean-surface.json', { suspects: [] }), null, 2));
  writeFileSync(cleanPath, CLEAN_MD + '\n改了一行。', 'utf8');
  const r = await run(['gate', auditPath]);
  if (r.code !== 0 && codes(r).includes('artifact_changed')) ok('成品在核查之后被改过 → artifact_changed');
  else bad(`成品改动没被拦住：${JSON.stringify(codes(r))}`);

  const a2 = tmp('a-noblind.json', JSON.stringify(auditFor(driftPath, driftSurf, 'drift-surface.json', { suspects: [], blind_spots: [] }), null, 2));
  const r2 = await run(['gate', a2]);
  if (r2.code !== 0 && codes(r2).includes('blind_spot_not_carried')) ok('来源台账的盲区没抄过来 → blind_spot_not_carried');
  else bad(`盲区丢失没被拦住：${JSON.stringify(codes(r2))}`);
}

console.log('\n[续检接口]');
{
  const datePath = tmp('date.md', '研究于2025年发布。\n');
  const dateSurfPath = join(dir, 'date-surface.json');
  const map = await run(['surface', datePath, '--source-index', srcIdxPath, '--out', dateSurfPath]);
  if (map.out?.candidates.find((c) => c.surface === '2025')?.class_hint === 'quoted') ok('事实年份归类为 quoted（不排除为非事实）');
  else bad('事实年份被误排除');
  for (const [field, code] of [['artifact', 'artifact_absent'], ['source_index', 'source_index_absent']]) {
    const document = auditFor(datePath, map.out, 'date-surface.json');
    document[field].path = 'missing-file';
    const result = await run(['gate', tmp(`missing-${field}.json`, JSON.stringify(document))]);
    if (result.code !== 0 && codes(result).includes(code)) ok(`${field} 缺失不能通过交付门`);
    else bad(`${field} 缺失被放过：${JSON.stringify(codes(result))}`);
  }
  const changedBlind = auditFor(datePath, map.out, 'date-surface.json');
  changedBlind.blind_spots[0].source_id = 'src-other';
  changedBlind.blind_spots[0].impact = '不同影响';
  const result = await run(['gate', tmp('changed-blind.json', JSON.stringify(changedBlind))]);
  if (result.code !== 0 && codes(result).includes('blind_spot_not_carried')) ok('盲区来源身份与影响必须保留');
  else bad('相同范围掩盖了盲区来源变化');
}

await runSourceIndexEvals({ ok, bad });
await runSourceIndexCliEvals({ ok, bad });
await runGuardrailEvals({ ok, bad });
await runV3UnifiedCliEvals({ ok, bad });

console.log('\n=== 信任根加固、ESM/CLI 同构与性质测试专项回归（hardening + api-parity + property） ===');
{
  const hr = spawnSync(
    process.execPath,
    ['--test', join(HERE, 'hardening.test.mjs'), join(HERE, 'api-parity.test.mjs'), join(HERE, 'property.test.mjs')],
    { encoding: 'utf8' },
  );
  if (hr.status === 0) {
    ok('evals/hardening.test.mjs、evals/api-parity.test.mjs 与 evals/property.test.mjs（Classes 1–5 零依赖性质测试）全部通过');
  } else {
    bad(`node:test 专项回归失败（exit ${hr.status}）：\n${hr.stdout}\n${hr.stderr}`);
  }
}

rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${assertions} 条断言，${failed} 条失败` : `\n全部通过（${assertions} 条断言）`);
process.exit(failed ? 1 : 0);
