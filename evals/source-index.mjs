import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const FACT_CHECK = join(ROOT, 'scripts', 'fact-check.mjs');
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

export function runSourceIndexEvals({ ok, bad }) {
  const tmpDirs = [];
  let badSamples = 0;
  let structural = 0;

  function run(dir, args = []) {
    const r = spawnSync(process.execPath, [FACT_CHECK, 'ledger', 'validate', join(dir, 'source-index.json'), ...args], { encoding: 'utf8' });
    let parsed = null;
    try {
      parsed = JSON.parse(r.stdout);
    } catch {
      /* 非 JSON 输出 */
    }
    return { code: r.status, out: parsed, stdout: r.stdout, stderr: r.stderr };
  }
  const codes = (res) => (res.out?.errors || []).map((e) => e.code);

  function fixture(name, mutate) {
    const dir = mkdtempSync(join(tmpdir(), `srcidx-${name}-`));
    const doc = Buffer.from('# 报告\n\n2024 年销量 1200 台。\n');
    writeFileSync(join(dir, 'report.md'), doc);
    const companion = Buffer.from('=== PAGE 1 ===\n2024 年销量 1200 台。\n');
    writeFileSync(join(dir, 'report.txt'), companion);

    const index = {
      contract_version: 'source-index/2.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [
        {
          source_id: 'src-report',
          origin: { path: 'report.md', sha256: sha(doc), bytes: doc.length },
          kind: 'document',
          role: '主要事实来源',
          audit_layer: {
            mode: 'audit_companion',
            path: 'report.txt',
            sha256: sha(companion),
            derived_from_sha256: sha(doc),
            snapshot_sha256: null,
            method: 'pandoc-plain',
            anchor_marks: '=== PAGE n ===',
          },
          coverage: { status: 'full', scope: null, reason: null, impact_if_incomplete: null, counts: { pages: 1 } },
          analysis_unit: '一份报告',
          anchors: [{ kind: 'page', value: '1', note: '销量数字所在页' }],
          conflicts: [],
          notes: '',
        },
      ],
      blind_spots: [],
    };
    if (mutate) mutate(index);
    writeFileSync(join(dir, 'source-index.json'), JSON.stringify(index, null, 2));
    tmpDirs.push(dir);
    return dir;
  }

  console.log('\n=== 来源索引校验器 · 回归 ===');
  console.log('\n[好样例]');
  {
    const d = fixture('good');
    run(d, ['--stamp']);
    const res2 = run(d);
    if (res2.code === 0 && res2.out?.valid === true) ok('干净索引通过，且盖章后复算一致');
    else bad(`干净索引未通过：${JSON.stringify(codes(res2))} ${res2.stderr || ''}`);
    const warnCodes = (res2.out?.warnings || []).map((w) => w.code);
    if (warnCodes.includes('provenance_unregistered')) ok('2.0.0 缺 provenance 只警告不拦（旧索引可读）');
    else bad(`2.0.0 未给出 provenance 的 legacy 警告：${JSON.stringify(warnCodes)}`);
  }

  console.log('\n[2.1.0 —— provenance 必填]');
  {
    const d = fixture('prov-missing', (i) => {
      i.contract_version = 'source-index/2.1.0';
    });
    const res = run(d);
    if (res.code !== 0 && codes(res).includes('provenance_required')) ok('2.1.0 缺 provenance 被拦下');
    else bad(`2.1.0 缺 provenance 未被拦下：${JSON.stringify(codes(res))}`);
  }
  {
    const d = fixture('prov-ok', (i) => {
      i.contract_version = 'source-index/2.1.0';
      i.sources[0].provenance = 'secondary';
    });
    const res = run(d);
    if (res.code === 0 && res.out?.valid === true) ok('2.1.0 带 provenance 通过');
    else bad(`2.1.0 带 provenance 未通过：${JSON.stringify(codes(res))}`);
  }
  {
    const d = fixture('prov-bad', (i) => {
      i.contract_version = 'source-index/2.1.0';
      i.sources[0].provenance = 'official';
    });
    const res = run(d);
    if (res.code !== 0 && codes(res).includes('enum')) ok('provenance 只认四个取值');
    else bad(`非法 provenance 未被拦下：${JSON.stringify(codes(res))}`);
  }

  console.log('\n[坏样例 —— 每条闸门必须拦得住]');
  const cases = [
    ['sampled 不写 coverage.scope', (i) => { i.sources[0].coverage = { status: 'sampled', scope: null, reason: '抽样', impact_if_incomplete: '可能漏页', counts: null }; }, 'coverage_scope_required'],
    ['partial 缺 blind_spots 条目', (i) => { i.sources[0].coverage = { status: 'partial', scope: '只读了前 3 页', reason: null, impact_if_incomplete: '结论可能不完整', counts: null }; }, 'blind_spot_missing'],
    ['派生层未绑定上游', (i) => {
      i.sources[0].audit_layer.derived_from_sha256 = null;
      i.sources[0].audit_layer.snapshot_sha256 = null;
    }, 'audit_layer_unbound'],
    ['审计副本没绑原文件哈希', (i) => { i.sources[0].audit_layer.derived_from_sha256 = 'a'.repeat(64); }, 'audit_companion_source_hash'],
    ['审计副本只填 snapshot_sha256 绕过原文件绑定', (i) => {
      i.sources[0].audit_layer.derived_from_sha256 = null;
      i.sources[0].audit_layer.snapshot_sha256 = i.sources[0].origin.sha256;
    }, 'audit_companion_source_hash'],
    ['coverage.counts 出现负数', (i) => { i.sources[0].coverage.counts = { pages: -1 }; }, 'minimum'],
    ['coverage.counts 出现非整数', (i) => { i.sources[0].coverage.counts = { pages: 1.5 }; }, 'type'],
    ['原文件哈希不符', (i) => { i.sources[0].origin.sha256 = 'b'.repeat(64); }, 'origin_hash_mismatch'],
    ['source_id 重复', (i) => { i.sources.push({ ...i.sources[0] }); }, 'duplicate_source_id'],
    ['unread 不写 reason', (i) => {
      i.sources[0].coverage = { status: 'unread', scope: null, reason: null, impact_if_incomplete: '结论核不了', counts: null };
      i.sources[0].origin.sha256 = null;
      delete i.sources[0].role;
    }, 'coverage_reason_required'],
    ['unread 不写 impact', (i) => {
      i.sources[0].coverage = { status: 'unread', scope: null, reason: '没时间读', impact_if_incomplete: null, counts: null };
      i.sources[0].origin.sha256 = null;
      delete i.sources[0].role;
    }, 'coverage_impact_required'],
    ['读过却不给 origin.sha256', (i) => { i.sources[0].origin.sha256 = null; }, 'origin_hash_required'],
    ['读过却不写 role', (i) => { delete i.sources[0].role; }, 'role_required'],
    ['blind_spots 指向不存在的来源', (i) => { i.blind_spots.push({ source_id: 'src-nope', scope: 'a', reason: 'b', impact: 'c' }); }, 'blind_spot_unknown_source'],
    ['index_sha256 复算不符', (i) => { i.index_sha256 = 'c'.repeat(64); }, 'index_sha256_mismatch'],
  ];

  for (const [label, mutate, expect] of cases) {
    badSamples += 1;
    const d = fixture(label.replace(/[^\w\u4e00-\u9fa5]+/g, '-'), mutate);
    const res = run(d);
    if (res.code !== 0 && codes(res).includes(expect)) ok(`${label} → ${expect}`);
    else bad(`${label} → 期望 ${expect}，实际 ${JSON.stringify(codes(res))} (exit ${res.code})`);
  }

  console.log('\n[结构闸门]');
  {
    const d = fixture('struct', (i) => { delete i.sources; });
    structural += 1;
    const res = run(d);
    if (res.code !== 0 && codes(res).includes('required')) ok('缺 sources 被 schema 拦下，且不刷机械噪音');
    else bad(`缺 sources 未被正确拦下：${JSON.stringify(codes(res))}`);
  }
  {
    const d = fixture('badver', (i) => { i.contract_version = 'source-index/1.1.0'; });
    structural += 1;
    const res = run(d);
    if (res.code !== 0 && codes(res).includes('enum')) ok('旧版本号被 enum 拦下（不让半新半旧混跑）');
    else bad(`旧版本号未被拦下：${JSON.stringify(codes(res))}`);
  }

  console.log('\n[--strict-files 开关]');
  {
    const d = fixture('strict-files');
    rmSync(join(d, 'report.md'));
    const loose = run(d);
    const looseWarns = (loose.out?.warnings || []).map((w) => w.code);
    if (loose.code === 0 && looseWarns.includes('origin_file_absent')) ok('默认模式下缺源文件仅给 origin_file_absent 警告');
    else bad(`默认模式下缺源文件行为异常：code=${loose.code} warnings=${JSON.stringify(looseWarns)}`);

    const strict = run(d, ['--strict-files']);
    if (strict.code !== 0 && codes(strict).includes('origin_file_absent')) ok('--strict-files 将缺源文件升级为 origin_file_absent 错误');
    else bad(`--strict-files 未把缺源文件升级为错误：code=${strict.code} errors=${JSON.stringify(codes(strict))}`);
  }

  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  return { badSamples, structural };
}
