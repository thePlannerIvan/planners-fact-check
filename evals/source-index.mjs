import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLedger } from '../scripts/api.mjs';

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

export async function runSourceIndexEvals({ ok, bad }) {
  const tmpDirs = [];
  let badSamples = 0;
  let structural = 0;

  async function run(dir, args = []) {
    const r = await runLedger(['validate', join(dir, 'source-index.json'), ...args]);
    return { code: r.status, out: r.json, stdout: r.stdout, stderr: r.stderr };
  }
  const codes = (res) => (res.out?.errors || []).map((e) => e.code);

  function fixture(name, mutate) {
    const dir = mkdtempSync(join(tmpdir(), `srcidx-${name}-`));
    const doc = Buffer.from('# 报告\n\n2024 年销量 1200 台。\n');
    writeFileSync(join(dir, 'report.md'), doc);
    const companion = Buffer.from('=== PAGE 1 ===\n2024 年销量 1200 台。\n');
    writeFileSync(join(dir, 'report.txt'), companion);

    const index = {
      contract_version: 'source-index/4.0.0',
      source_root: '.',
      index_sha256: null,
      sources: [
        {
          source_id: 'src-report',
          origin: { path: 'report.md', sha256: sha(doc), bytes: doc.length },
          provenance: 'source',
          audit_layer: {
            mode: 'audit_companion',
            path: 'report.txt',
            sha256: sha(companion),
            derived_from_sha256: sha(doc),
            snapshot_sha256: null,
            method: 'pandoc-plain',
            anchor_marks: '=== PAGE n ===',
          },
          coverage: { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null },
          meta: {
            kind: 'document',
            role: '主要事实来源',
            url: 'https://example.org/report.md',
            evidence_role: 'core-fact',
            analysis_unit: '一份报告',
            counts: { pages: 1 },
            anchors: [{ kind: 'page', value: '1', note: '销量数字所在页' }],
            conflicts: [],
            acquisition: { publisher: 'Example Research', accessed_at: '2026-12-14' },
            notes: '被动消费方自定义元数据全部放 meta',
            custom_nested: { flag: true, tags: ['a', 'b'] },
          },
        },
      ],
      blind_spots: [],
    };
    if (mutate) mutate(index, dir);
    writeFileSync(join(dir, 'source-index.json'), JSON.stringify(index, null, 2));
    tmpDirs.push(dir);
    return dir;
  }

  console.log('\n=== 来源台账校验器（source-index/4.0.0 薄内核） · 回归 ===');
  console.log('\n[好样例与开放 meta]');
  {
    const d = fixture('good');
    const stampRes = await run(d, ['--stamp']);
    const res2 = await run(d, ['--strict-files']);
    if (
      stampRes.code === 0
      && res2.code === 0
      && res2.out?.valid === true
      && (res2.out?.warnings || []).length === 0
    ) {
      ok('source-index/4.0.0 含自由 meta 干净通过，validate --stamp 盖章后复算一致且零警告');
    } else {
      bad(`干净索引未通过：stamp=${stampRes.code}(${JSON.stringify(codes(stampRes))}) val=${res2.code}(${JSON.stringify(codes(res2))}) warns=${JSON.stringify(res2.out?.warnings)} ${res2.stderr || ''}`);
    }
  }
  {
    const d = fixture('minimal-no-meta', (i) => {
      delete i.sources[0].meta;
    });
    const res = await run(d, ['--strict-files']);
    if (res.code === 0 && res.out?.valid === true) {
      ok('source-index/4.0.0 省略可选 meta（无 kind/role/notes）仍合法通过');
    } else {
      bad(`省略 meta 未通过：${JSON.stringify(codes(res))} ${JSON.stringify(res.out?.errors)}`);
    }
  }

  console.log('\n[严格单版本门禁 —— 彻底退役 2.0.0 / 2.1.0 / 3.0.0]');
  for (const legacyVer of ['source-index/1.1.0', 'source-index/2.0.0', 'source-index/2.1.0', 'source-index/3.0.0']) {
    const d = fixture(`legacy-${legacyVer.replace(/[^\w]+/g, '-')}`, (i) => {
      i.contract_version = legacyVer;
      if (legacyVer === 'source-index/2.1.0') i.sources[0].provenance = 'secondary';
    });
    const res = await run(d);
    const hasUpgradeErr = codes(res).includes('unsupported_contract_version');
    const msg = (res.out?.errors || []).map((e) => e.message).join(' ');
    if (res.code !== 0 && hasUpgradeErr && msg.includes('source-index/4.0.0')) {
      ok(`旧契约 ${legacyVer} 立即快速失败 → unsupported_contract_version（含升级指引）`);
    } else {
      bad(`旧契约 ${legacyVer} 未按预期拒收：code=${res.code} errors=${JSON.stringify(res.out?.errors)}`);
    }
  }

  console.log('\n[薄内核顶层字段约束与血统三值 provenance]');
  for (const [label, mutate, expect] of [
    ['顶层非法附加字段 kind', (i) => { i.sources[0].kind = 'document'; }, 'additionalProperties'],
    ['顶层非法附加字段 role', (i) => { i.sources[0].role = '旧顶层角色'; }, 'additionalProperties'],
    ['顶层非法附加字段 notes', (i) => { i.sources[0].notes = '旧顶层备注'; }, 'additionalProperties'],
    ['顶层非法附加字段 evidence_role', (i) => { i.sources[0].evidence_role = 'core'; }, 'additionalProperties'],
    ['顶层非法附加字段 anchors', (i) => { i.sources[0].anchors = []; }, 'additionalProperties'],
    ['顶层非法附加字段 conflicts', (i) => { i.sources[0].conflicts = []; }, 'additionalProperties'],
    ['顶层非法附加字段 analysis_unit', (i) => { i.sources[0].analysis_unit = '行'; }, 'additionalProperties'],
    ['顶层非法附加字段 acquisition', (i) => { i.sources[0].acquisition = {}; }, 'additionalProperties'],
    ['origin.url 已迁入 meta 顶层拒收', (i) => { i.sources[0].origin.url = 'https://example.org'; }, 'additionalProperties'],
    ['coverage.counts 已迁入 meta 顶层拒收', (i) => { i.sources[0].coverage.counts = { pages: 1 }; }, 'additionalProperties'],
    ['coverage.scope 已退役拒收', (i) => { i.sources[0].coverage.scope = '前 3 页'; }, 'additionalProperties'],
    ['blind_spots[].scope 已退役拒收', (i) => { i.blind_spots.push({ source_id: 'src-report', scope: '附录', reason: '未读', impact: '缺口' }); }, 'additionalProperties'],
    ['audit_layer.analysis_artifacts 已退役拒收', (i) => { i.sources[0].audit_layer.analysis_artifacts = [{ path: 'report.txt', sha256: 'a'.repeat(64) }]; }, 'additionalProperties'],
    ['meta 非对象类型被 schema 拦截', (i) => { i.sources[0].meta = 'not-an-object'; }, 'type'],
    ['4.0.0 缺 provenance 被拦下', (i) => { delete i.sources[0].provenance; }, 'provenance_required'],
    ['4.0.0 拒收旧枚举 primary（Schema enum）', (i) => { i.sources[0].provenance = 'primary'; }, 'enum'],
    ['4.0.0 拒收旧枚举 summary（Schema enum）', (i) => { i.sources[0].provenance = 'summary'; }, 'enum'],
    ['4.0.0 拒收非法 provenance official', (i) => { i.sources[0].provenance = 'official'; }, 'enum'],
    ['4.0.0 禁止非 verified_analysis 使用 verified_derived', (i) => { i.sources[0].provenance = 'verified_derived'; }, 'verified_derived_requires_verified_analysis'],
  ]) {
    const d = fixture(`thin-${label.replace(/[^\w\u4e00-\u9fa5]+/g, '-')}`, mutate);
    const res = await run(d);
    if (res.code !== 0 && codes(res).includes(expect)) ok(`${label} → ${expect}`);
    else bad(`${label} → 期望 ${expect}，实际 ${JSON.stringify(codes(res))} (${JSON.stringify(res.out?.errors)})`);
  }

  console.log('\n[通用关联产物 audit_layer.artifacts[] 完整性（全模式无 repaired_from 特判）]');
  {
    // Arbitrary artifacts on mode=source_file (no 3-role business check!)
    const d = fixture('artifacts-generic-ok', (i, dir) => {
      const noteBytes = Buffer.from('校验说明：已核对第 1 页。\n');
      const emptyBytes = Buffer.from('');
      writeFileSync(join(dir, 'extra-note.md'), noteBytes);
      writeFileSync(join(dir, 'empty-ok.txt'), emptyBytes);
      i.sources[0].audit_layer = {
        mode: 'source_file',
        path: null,
        sha256: null,
        derived_from_sha256: null,
        snapshot_sha256: null,
        method: null,
        anchor_marks: null,
        artifacts: [
          { path: 'extra-note.md', sha256: sha(noteBytes), non_empty: true, role: 'custom_note' },
          { path: 'empty-ok.txt', sha256: sha(emptyBytes), non_empty: false },
        ],
      };
    });
    const res = await run(d, ['--strict-files']);
    if (res.code === 0 && res.out?.valid === true) {
      ok('source_file 模式声明任意 audit_layer.artifacts[]（含 non_empty=true/false）校验通过');
    } else {
      bad(`source_file artifacts 校验失败：${JSON.stringify(res.out?.errors)}`);
    }
  }
  {
    // normalized_corpus with repaired_from: in method and ONLY 1 artifact (proves zero hardcoded 3-role logic!)
    const d = fixture('artifacts-no-repaired-hardcode', (i, dir) => {
      const normBytes = Buffer.from('{"id":1}\n');
      const singleArt = Buffer.from('single log line\n');
      writeFileSync(join(dir, 'norm.jsonl'), normBytes);
      writeFileSync(join(dir, 'only-one.log'), singleArt);
      i.sources[0].audit_layer = {
        mode: 'normalized_corpus',
        path: 'norm.jsonl',
        sha256: sha(normBytes),
        derived_from_sha256: i.sources[0].origin.sha256,
        snapshot_sha256: null,
        method: 'custom-box | repaired_from: 仅测试无硬编码',
        anchor_marks: null,
        artifacts: [{ path: 'only-one.log', sha256: sha(singleArt), non_empty: true }],
      };
    });
    const res = await run(d, ['--strict-files']);
    if (res.code === 0 && res.out?.valid === true) {
      ok('normalized_corpus 含 repaired_from: 字样但仅挂 1 个产物时通过（内核已清零三角色硬编码）');
    } else {
      bad(`内核仍残留 repaired_from 硬编码：${JSON.stringify(res.out?.errors)}`);
    }
  }
  {
    // non_empty: true rejects whitespace-only file even with matching sha256
    const d = fixture('artifacts-non-empty-fail', (i, dir) => {
      const blank = Buffer.from('   \n\t \n');
      writeFileSync(join(dir, 'blank.md'), blank);
      i.sources[0].audit_layer.artifacts = [{ path: 'blank.md', sha256: sha(blank), non_empty: true }];
    });
    const res = await run(d);
    if (res.code !== 0 && codes(res).includes('artifact_empty')) {
      ok('audit_layer.artifacts[] 声明 non_empty=true 且文件仅空白时拦下 → artifact_empty');
    } else {
      bad(`non_empty=true 未拦空白文件：code=${res.code} errors=${JSON.stringify(res.out?.errors)}`);
    }
  }
  {
    // SHA-256 mismatch -> artifact_hash_mismatch
    const d = fixture('artifacts-hash-mismatch', (i, dir) => {
      writeFileSync(join(dir, 'art.txt'), 'real content\n');
      i.sources[0].audit_layer.artifacts = [{ path: 'art.txt', sha256: 'a'.repeat(64) }];
    });
    const res = await run(d);
    if (res.code !== 0 && codes(res).includes('artifact_hash_mismatch')) {
      ok('audit_layer.artifacts[] 哈希不符时拦下 → artifact_hash_mismatch');
    } else {
      bad(`artifact 哈希不符未拦：${JSON.stringify(res.out?.errors)}`);
    }
  }
  {
    // Missing artifact: warning under offline non-strict validate, hard error under --strict-files
    const d = fixture('artifacts-missing-strict-vs-loose', (i) => {
      i.sources[0].audit_layer.artifacts = [{ path: 'absent-art.txt', sha256: 'a'.repeat(64) }];
    });
    const loose = await run(d);
    const strict = await run(d, ['--strict-files']);
    if (
      loose.code === 0
      && (loose.out?.warnings || []).some((w) => w.code === 'artifact_missing')
      && strict.code !== 0
      && codes(strict).includes('artifact_missing')
    ) {
      ok('非 verified_analysis 缺关联产物：离线 validate 仅警告，--strict-files 升级为 artifact_missing 硬错误');
    } else {
      bad(`缺关联产物 strict/loose 行为异常：loose=${loose.code}(warns=${JSON.stringify(loose.out?.warnings)}) strict=${strict.code}(errs=${JSON.stringify(strict.out?.errors)})`);
    }
  }
  {
    // Directory instead of regular file -> artifact_missing under --strict-files
    const d = fixture('artifacts-dir-not-file', (i, dir) => {
      mkdirSync(join(dir, 'subdir'), { recursive: true });
      i.sources[0].audit_layer.artifacts = [{ path: 'subdir', sha256: 'a'.repeat(64) }];
    });
    const strict = await run(d, ['--strict-files']);
    if (strict.code !== 0 && codes(strict).includes('artifact_missing')) {
      ok('关联产物路径指向目录而非普通文件时拒收 → artifact_missing');
    } else {
      bad(`目录产物未拦：${JSON.stringify(strict.out?.errors)}`);
    }
  }
  {
    // Path containment: reject absolute POSIX, Windows drive, NUL byte, escaping traversal, and escaping symlink
    const outsideDir = mkdtempSync(join(tmpdir(), 'srcidx-outside-'));
    tmpDirs.push(outsideDir);
    const outsideFile = join(outsideDir, 'secret.txt');
    const outsideBytes = Buffer.from('secret\n');
    writeFileSync(outsideFile, outsideBytes);

    for (const [label, badPath, setupFn] of [
      ['POSIX 绝对路径', outsideFile, null],
      ['Windows 盘符路径', 'C:\\Windows\\win.ini', null],
      ['含 NUL 字节路径', 'report.txt\0.md', null],
      ['目录穿越逃逸路径', '../outside-escape.txt', null],
      ['符号链接逃逸项目根目录', 'evil-link.txt', (dir) => { symlinkSync(outsideFile, join(dir, 'evil-link.txt')); }],
    ]) {
      const d = fixture(`art-path-${label.replace(/[^\w\u4e00-\u9fa5]+/g, '-')}`, (i, dir) => {
        if (setupFn) setupFn(dir);
        i.sources[0].audit_layer.artifacts = [{ path: badPath, sha256: sha(outsideBytes) }];
      });
      const res = await run(d, ['--strict-files']);
      if (res.code !== 0 && codes(res).includes('artifact_path_invalid')) {
        ok(`关联产物路径边界拦截（${label}）→ artifact_path_invalid`);
      } else {
        bad(`关联产物路径边界未拦截（${label}）：code=${res.code} errors=${JSON.stringify(res.out?.errors)}`);
      }
    }

    // Permitted ancestor when source_root=".." (sibling work/ under common project root)
    const nestedRoot = mkdtempSync(join(tmpdir(), 'srcidx-common-ancestor-'));
    tmpDirs.push(nestedRoot);
    mkdirSync(join(nestedRoot, 'raw'), { recursive: true });
    mkdirSync(join(nestedRoot, 'work'), { recursive: true });
    mkdirSync(join(nestedRoot, 'run'), { recursive: true });
    const rawBuf = Buffer.from('id,v\n1,10\n');
    const workBuf = Buffer.from('id,v\n1,10\n');
    writeFileSync(join(nestedRoot, 'raw', 'a.csv'), rawBuf);
    writeFileSync(join(nestedRoot, 'work', 'clean.csv'), workBuf);
    writeFileSync(join(nestedRoot, 'run', 'source-index.json'), JSON.stringify({
      contract_version: 'source-index/4.0.0',
      source_root: '..',
      index_sha256: null,
      sources: [{
        source_id: 'src-a',
        origin: { path: 'raw/a.csv', sha256: sha(rawBuf), bytes: rawBuf.length },
        provenance: 'source',
        coverage: { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null },
        audit_layer: {
          mode: 'source_file',
          path: null,
          sha256: null,
          derived_from_sha256: null,
          snapshot_sha256: null,
          method: null,
          anchor_marks: null,
          artifacts: [{ path: '../work/clean.csv', sha256: sha(workBuf) }],
        },
      }],
      blind_spots: [],
    }, null, 2));
    const ancRes = await run(join(nestedRoot, 'run'), ['--strict-files']);
    if (ancRes.code === 0 && ancRes.out?.valid === true) {
      ok('source_root=".." 时同项目根下 ../work/ 关联产物在公共祖先边界内合法通过');
    } else {
      bad(`公共祖先边界误杀同项目产物：${JSON.stringify(ancRes.out?.errors)}`);
    }
  }

  console.log('\n[坏样例 —— 每条门禁必须拦得住]');
  const cases = [
    ['sampled 不写 coverage.read_scope', (i) => { i.sources[0].coverage = { status: 'sampled', read_scope: null, reason: '抽样', impact_if_incomplete: '可能漏页' }; }, 'coverage_scope_required'],
    ['partial 缺 blind_spots 条目', (i) => { i.sources[0].coverage = { status: 'partial', read_scope: '只读了前 3 页', reason: null, impact_if_incomplete: '结论可能不完整' }; }, 'blind_spot_missing'],
    ['派生层未绑定上游', (i) => {
      i.sources[0].audit_layer.derived_from_sha256 = null;
      i.sources[0].audit_layer.snapshot_sha256 = null;
    }, 'audit_layer_unbound'],
    ['核查底稿没绑原文件哈希', (i) => { i.sources[0].audit_layer.derived_from_sha256 = 'a'.repeat(64); }, 'audit_companion_source_hash'],
    ['核查底稿只填 snapshot_sha256 绕过原文件绑定', (i) => {
      i.sources[0].audit_layer.derived_from_sha256 = null;
      i.sources[0].audit_layer.snapshot_sha256 = i.sources[0].origin.sha256;
    }, 'audit_companion_source_hash'],
    ['原文件哈希不符', (i) => { i.sources[0].origin.sha256 = 'b'.repeat(64); }, 'origin_hash_mismatch'],
    ['source_id 重复', (i) => { i.sources.push({ ...i.sources[0] }); }, 'duplicate_source_id'],
    ['unread 不写 reason', (i) => {
      i.sources[0].coverage = { status: 'unread', read_scope: null, reason: null, impact_if_incomplete: '结论核不了' };
      i.sources[0].origin.sha256 = null;
      delete i.sources[0].provenance;
    }, 'coverage_reason_required'],
    ['unread 不写 impact', (i) => {
      i.sources[0].coverage = { status: 'unread', read_scope: null, reason: '没时间读', impact_if_incomplete: null };
      i.sources[0].origin.sha256 = null;
      delete i.sources[0].provenance;
    }, 'coverage_impact_required'],
    ['读过却不给 origin.sha256', (i) => { i.sources[0].origin.sha256 = null; }, 'origin_hash_required'],
    ['blind_spots 指向不存在的来源', (i) => { i.blind_spots.push({ source_id: 'src-nope', gap_scope: 'a', reason: 'b', impact: 'c' }); }, 'blind_spot_unknown_source'],
    ['index_sha256 复算不符', (i) => { i.index_sha256 = 'c'.repeat(64); }, 'index_sha256_mismatch'],
  ];

  for (const [label, mutate, expect] of cases) {
    badSamples += 1;
    const d = fixture(label.replace(/[^\w\u4e00-\u9fa5]+/g, '-'), mutate);
    const res = await run(d);
    if (res.code !== 0 && codes(res).includes(expect)) ok(`${label} → ${expect}`);
    else bad(`${label} → 期望 ${expect}，实际 ${JSON.stringify(codes(res))} (exit ${res.code})`);
  }

  console.log('\n[结构门禁]');
  {
    const d = fixture('struct', (i) => { delete i.sources; });
    structural += 1;
    const res = await run(d);
    if (res.code !== 0 && codes(res).includes('required')) ok('缺 sources 被 schema 拦下，且不刷机械噪音');
    else bad(`缺 sources 未被正确拦下：${JSON.stringify(codes(res))}`);
  }

  console.log('\n[--strict-files 开关]');
  {
    const d = fixture('strict-files');
    rmSync(join(d, 'report.md'));
    const loose = await run(d);
    const looseWarns = (loose.out?.warnings || []).map((w) => w.code);
    if (loose.code === 0 && looseWarns.includes('origin_file_absent')) ok('默认模式下缺源文件仅给 origin_file_absent 警告');
    else bad(`默认模式下缺源文件行为异常：code=${loose.code} warnings=${JSON.stringify(looseWarns)}`);

    const strict = await run(d, ['--strict-files']);
    if (strict.code !== 0 && codes(strict).includes('origin_file_absent')) ok('--strict-files 将缺源文件升级为 origin_file_absent 错误');
    else bad(`--strict-files 未把缺源文件升级为错误：code=${strict.code} errors=${JSON.stringify(codes(strict))}`);
  }

  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  return { badSamples, structural };
}
