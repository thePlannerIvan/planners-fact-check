import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const ENUM = join(ROOT, 'scripts', 'enumerate-surface.mjs');
const SRC_CLI = join(ROOT, 'scripts', 'source-index.mjs');
const VALIDATE = join(ROOT, 'scripts', 'validate-fact-audit.mjs');
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

function runNode(script, args) {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  let parsed = null;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    /* non-JSON */
  }
  return { code: r.status, out: parsed, stdout: r.stdout, stderr: r.stderr };
}

export function runGuardrailEvals({ ok, bad }) {
  const rootDir = mkdtempSync(join(tmpdir(), 'factcheck-guardrails-'));
  console.log('\n=== 四条轻护栏 · TDD 回归 ===');

  // Slice F: CJK_NUM uses ±24 char window
  {
    const f = join(rootDir, 'cjk-win.md');
    writeFileSync(
      f,
      '年度目标是明年在华东华南西南西北全面落地渠道铺货工程，而本次盲测调研显示八成受访者最关注续航。\n本季度同比去年增长八成。\n',
      'utf8',
    );
    const r = runNode(ENUM, [f]);
    const cands = r.out?.candidates || [];
    const c1 = cands.find((c) => c.location.line === 1 && c.surface === '八成');
    const c2 = cands.find((c) => c.location.line === 2 && c.surface === '八成');
    if (c1?.class_hint === 'quoted' && c2?.class_hint === 'derived') {
      ok('护栏前置：CJK_NUM 使用 ±24 字符窗口，不再被同整行远处关键词污染');
    } else {
      bad(`CJK_NUM 窗口异常：line1=${JSON.stringify(c1)} line2=${JSON.stringify(c2)}`);
    }
  }

  // Slice G: surface_sha256 + artifact.sha256
  {
    const f1 = join(rootDir, 'surf-a.md');
    const f2 = join(rootDir, 'surf-b.md');
    writeFileSync(f1, '销量 100 台。\n', 'utf8');
    writeFileSync(f2, '销量 200 台。\n', 'utf8');
    const r1 = runNode(ENUM, [f1]);
    const r2 = runNode(ENUM, [f2]);
    if (
      r1.code === 0
      && /^[a-f0-9]{64}$/.test(r1.out?.surface_sha256 || '')
      && r1.out?.artifact?.sha256 === sha(readFileSync(f1))
      && r1.out?.surface_sha256 !== r2.out?.surface_sha256
    ) {
      ok('护栏 1：enumerate-surface 输出 surface_sha256 与 artifact.sha256 且随内容变化');
    } else {
      bad(`surface_sha256 输出异常：r1=${JSON.stringify(r1.out)}`);
    }
  }

  // Slice H: --source-index orphan number detection (comma-normalized, word-boundary safe, skips unread & binary)
  {
    const work = join(rootDir, 'orphan-detect');
    mkdirSync(join(work, 'sources'), { recursive: true });
    mkdirSync(join(work, 'audit'), { recursive: true });
    writeFileSync(join(work, 'sources', 'a.md'), '2024 年销量 1200 台，单价 99 元。\n', 'utf8');
    writeFileSync(join(work, 'sources', 'b.pdf'), Buffer.from('%PDF-1.4\x00\x01binary'));
    writeFileSync(join(work, 'audit', 'b.txt'), '=== PAGE 1 ===\n总营收 1,188,000 元。\n', 'utf8');
    writeFileSync(join(work, 'sources', 'c.pdf'), Buffer.from('%PDF-1.4\x00\x02rawbinaryonly'));

    const idxPath = join(work, 'source-index.json');
    runNode(SRC_CLI, ['init', idxPath, '--source-root', 'sources']);
    runNode(SRC_CLI, ['register', idxPath, '--id', 'src-a', '--path', 'a.md', '--kind', 'document', '--role', '文本来源', '--provenance', 'primary']);
    runNode(SRC_CLI, [
      'register', idxPath, '--id', 'src-b', '--path', 'b.pdf', '--kind', 'document',
      '--role', '审计副本来源', '--provenance', 'primary', '--mode', 'audit_companion',
      '--audit-path', 'audit/b.txt', '--audit-method', 'pdftotext-layout', '--anchor-marks', '=== PAGE n ===',
    ]);
    runNode(SRC_CLI, [
      'register', idxPath, '--id', 'src-c-bin', '--path', 'c.pdf', '--kind', 'document',
      '--role', '无副本二进制', '--provenance', 'secondary',
    ]);
    runNode(SRC_CLI, [
      'register', idxPath, '--id', 'src-d-unread', '--path', 'missing-huge.mp4', '--kind', 'media',
      '--coverage', 'unread', '--reason', '未读', '--impact', '缺视频内容', '--stamp',
    ]);

    const artifact = join(work, 'draft.md');
    writeFileSync(artifact, '2024 年销量 1,200 台，复购人数 20 人，总营收 1188000 元，预计目标 5000 台。\n', 'utf8');
    const r = runNode(ENUM, [artifact, '--source-index', idxPath]);
    const unmatchedSurfaces = (r.out?.unmatched_in_sources || []).map((u) => u.surface);
    const skippedIds = (r.out?.source_index?.skipped_sources || []).map((s) => s.source_id);
    if (
      r.code === 0
      && Array.isArray(r.out?.unmatched_in_sources)
      && !unmatchedSurfaces.includes('2024')
      && !unmatchedSurfaces.includes('1,200')
      && !unmatchedSurfaces.includes('1188000')
      && unmatchedSurfaces.includes('20')
      && unmatchedSurfaces.includes('5000')
      && skippedIds.includes('src-c-bin')
      && skippedIds.includes('src-d-unread')
    ) {
      ok('护栏 2：--source-index 捕获孤儿数字（1,200↔1200 匹配，20 不误中 1200，安全跳过 unread/二进制）');
    } else {
      bad(`orphan detection 异常：unmatched=${JSON.stringify(r.out?.unmatched_in_sources)} skipped=${JSON.stringify(r.out?.source_index)}`);
    }

    // YAML frontmatter (contract: planners-doc/2) and <!-- b:... --> anchors must not leak as orphan facts
    const fmArtifact = join(work, 'fm-doc.md');
    writeFileSync(
      fmArtifact,
      '---\ncontract: planners-doc/2\ndoc: by-page\nproject: AnchorSkipTest\n---\n\n# 一、销量 <!-- b:9912ab -->\n\n2024 年销量 1200 台。 <!-- b:884412 -->\n',
      'utf8',
    );
    const fmRes = runNode(ENUM, [fmArtifact, '--source-index', idxPath]);
    const fmSurfaces = (fmRes.out?.candidates || []).map((c) => c.surface);
    if (
      fmRes.code === 0
      && fmRes.out?.unmatched_in_sources?.length === 0
      && !fmSurfaces.includes('2')
      && !fmSurfaces.includes('9912')
      && !fmSurfaces.includes('884412')
    ) {
      ok('护栏 1+2：YAML 文档头（planners-doc/2）与 <!-- b:... --> 锚点不误报为事实或孤儿数字');
    } else {
      bad(`YAML/锚点跳过异常：surfaces=${JSON.stringify(fmSurfaces)} unmatched=${JSON.stringify(fmRes.out?.unmatched_in_sources)}`);
    }
  }

  // Helper workspace for Slices I, J, K, L
  {
    const work = join(rootDir, 'gate-v11');
    mkdirSync(join(work, 'sources'), { recursive: true });
    writeFileSync(join(work, 'sources', 'primary.md'), '样本 120 人，其中 78 人愿意复购。2023 年基期 100，2024 年现期 112。\n', 'utf8');
    writeFileSync(join(work, 'sources', 'digest.md'), '摘要称市场规模 999 亿。\n', 'utf8');

    const idxPath = join(work, 'source-index.json');
    runNode(SRC_CLI, ['init', idxPath, '--source-root', 'sources']);
    runNode(SRC_CLI, ['register', idxPath, '--id', 'src-primary', '--path', 'primary.md', '--kind', 'document', '--role', '一手调研', '--provenance', 'primary']);
    runNode(SRC_CLI, ['register', idxPath, '--id', 'src-digest', '--path', 'digest.md', '--kind', 'document', '--role', '二手摘要线索', '--provenance', 'summary', '--stamp']);
    const idxDoc = JSON.parse(readFileSync(idxPath, 'utf8'));

    const artifactPath = join(work, 'deliverable.md');
    writeFileSync(
      artifactPath,
      '120 位受访者里 78 人愿意复购（占比 65%），同比增幅 12%。\n明年计划目标投入 5000 万元。\n',
      'utf8',
    );
    const artSha = sha(readFileSync(artifactPath));

    const surfPath = join(work, 'surface.json');
    runNode(ENUM, [artifactPath, '--source-index', idxPath, '--out', surfPath]);
    const surfDoc = JSON.parse(readFileSync(surfPath, 'utf8'));
    // Expected unmatched: 65 (line 1, derived), 12 (line 1, derived), 5000 (line 2, planned)
    const u65 = surfDoc.unmatched_in_sources.find((u) => u.surface === '65');
    const u12 = surfDoc.unmatched_in_sources.find((u) => u.surface === '12');
    const u5000 = surfDoc.unmatched_in_sources.find((u) => u.surface === '5000');

    const baseAudit = (over = {}) => ({
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'deliverable.md', sha256: artSha },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-11-24' },
      surface: { path: 'surface.json', sha256: surfDoc.surface_sha256, unmatched_count: surfDoc.unmatched_in_sources.length },
      checker: 'evals/guardrails.mjs',
      checked_at: '2026-11-24',
      blind_spots: [],
      suspects: [
        {
          id: u65.id,
          surface: '65',
          location: { line: 1 },
          kind: 'miscalc',
          class: 'derived',
          check: { op: 'pct', numerator: 78, denominator: 120, reported: '65%', recomputed: '65%', agrees: true },
          evidence: { source_id: 'src-primary', anchor: { kind: 'line', value: '1' } },
          verdict: 'correct',
          decided_by: 'agent',
          finding: '78/120=65%',
        },
        {
          id: u12.id,
          surface: '12',
          location: { line: 1 },
          kind: 'miscalc',
          class: 'derived',
          check: { op: 'growth', numerator: 112, denominator: 100, reported: '12%', recomputed: '12%', agrees: true },
          evidence: { source_id: 'src-primary', anchor: { kind: 'line', value: '1' } },
          verdict: 'correct',
          decided_by: 'agent',
          finding: '(112-100)/100=12%',
        },
        {
          id: u5000.id,
          surface: '5000',
          location: { line: 2 },
          kind: 'unsourced',
          class: 'planned',
          verdict: 'correct',
          decided_by: 'agent',
          note: '方案设定的明年预算目标',
        },
      ],
      ...over,
    });

    const checkGate = (name, doc, extraArgs = []) => {
      const p = join(work, `${name}.json`);
      writeFileSync(p, JSON.stringify(doc, null, 2));
      return runNode(VALIDATE, [p, '--gate', ...extraArgs]);
    };
    const errCodes = (res) => (res.out?.errors || []).map((e) => e.code);

    // Full valid pass
    {
      const res = checkGate('v11-ok', baseAudit());
      if (res.code === 0 && res.out?.valid === true) ok('fact-audit/1.1.0 全护栏合规样例 → --gate 放行');
      else bad(`v11 合规样例未放行：code=${res.code} errors=${JSON.stringify(res.out?.errors)}`);
    }

    // Slice I: Guardrail 1 (surface binding)
    {
      const noSurf = baseAudit();
      delete noSurf.surface;
      const r1 = checkGate('no-surf', noSurf);
      if (r1.code !== 0 && errCodes(r1).includes('surface_required')) ok('护栏 1：1.1.0 缺 surface → surface_required');
      else bad(`缺 surface 未拦：${JSON.stringify(errCodes(r1))}`);

      const badSurfSha = baseAudit({ surface: { path: 'surface.json', sha256: 'e'.repeat(64) } });
      const r2 = checkGate('bad-surf-sha', badSurfSha);
      if (r2.code !== 0 && errCodes(r2).includes('surface_sha256_mismatch')) ok('护栏 1：surface.sha256 不一致 → surface_sha256_mismatch');
      else bad(`surface.sha256 不一致未拦：${JSON.stringify(errCodes(r2))}`);

      const wrongArtSurfPath = join(work, 'wrong-surface.json');
      writeFileSync(wrongArtSurfPath, JSON.stringify({ ...surfDoc, artifact: { path: 'other.md', sha256: 'f'.repeat(64) }, surface_sha256: 'a'.repeat(64) }));
      const wrongArt = baseAudit({ surface: { sha256: 'a'.repeat(64) } });
      const r3 = checkGate('wrong-art-surf', wrongArt, ['--surface', wrongArtSurfPath]);
      if (r3.code !== 0 && errCodes(r3).includes('surface_artifact_mismatch')) ok('护栏 1：surface.artifact.sha256 与成品不一致 → surface_artifact_mismatch');
      else bad(`surface.artifact.sha256 不一致未拦：${JSON.stringify(errCodes(r3))}`);

      const pathlessFakeSurf = baseAudit({ surface: { sha256: surfDoc.surface_sha256 } });
      const r4 = checkGate('pathless-surf', pathlessFakeSurf);
      if (r4.code !== 0 && errCodes(r4).includes('surface_file_required')) {
        ok('护栏 1：仅填 surface.sha256 却缺 path 与 --surface 在 --gate 阻断 → surface_file_required');
      } else {
        bad(`无路径预扫清单未拦：${JSON.stringify(errCodes(r4))}`);
      }

      const noIndexSurfPath = join(work, 'no-index-surface.json');
      runNode(ENUM, [artifactPath, '--out', noIndexSurfPath]);
      const noIndexSurfDoc = JSON.parse(readFileSync(noIndexSurfPath, 'utf8'));
      const noIndexAudit = baseAudit({ surface: { path: noIndexSurfPath, sha256: noIndexSurfDoc.surface_sha256 } });
      const r5 = checkGate('no-index-surf', noIndexAudit);
      if (r5.code !== 0 && errCodes(r5).includes('surface_unmatched_missing')) {
        ok('护栏 2：enumerate-surface 未传 --source-index 在 --gate 阻断 → surface_unmatched_missing');
      } else {
        bad(`未传 --source-index 的预扫清单未拦：${JSON.stringify(errCodes(r5))}`);
      }
    }

    // Slice J: Guardrail 2 (orphan number mandatory accounting)
    {
      const dropped = baseAudit();
      dropped.suspects = dropped.suspects.slice(0, 2); // omitted u5000!
      const r1 = checkGate('orphan-omitted', dropped);
      if (r1.code !== 0 && errCodes(r1).includes('unmatched_number_unaccounted')) ok('护栏 2：遗漏孤儿数字 5000 未交待 → unmatched_number_unaccounted');
      else bad(`遗漏孤儿数字未拦：${JSON.stringify(errCodes(r1))}`);

      const blankNonFactual = baseAudit();
      blankNonFactual.suspects[2] = { id: u5000.id, surface: '5000', location: { line: 2 }, kind: 'unsourced', class: 'non_factual', verdict: 'correct' };
      const r2 = checkGate('orphan-nonfactual-nonote', blankNonFactual);
      if (r2.code !== 0 && errCodes(r2).includes('orphan_non_factual_without_note')) ok('护栏 2：孤儿数字标 non_factual 却无说明 → orphan_non_factual_without_note');
      else bad(`non_factual 无说明未拦：${JSON.stringify(errCodes(r2))}`);

      const bareQuoted = baseAudit();
      bareQuoted.suspects[2] = { id: u5000.id, surface: '5000', location: { line: 2 }, kind: 'unsourced', class: 'quoted', verdict: 'correct', note: '其实有' };
      const r3 = checkGate('orphan-quoted-noev', bareQuoted);
      if (r3.code !== 0 && errCodes(r3).includes('orphan_quoted_without_evidence')) ok('护栏 2：孤儿数字标 quoted/correct 却无 evidence → orphan_quoted_without_evidence');
      else bad(`orphan quoted 无 evidence 未拦：${JSON.stringify(errCodes(r3))}`);
    }

    // Slice K: Guardrail 3 (script-verified derived arithmetic)
    {
      const noCheck = baseAudit();
      delete noCheck.suspects[0].check;
      const r1 = checkGate('derived-nocheck', noCheck);
      if (r1.code !== 0 && errCodes(r1).includes('derived_without_check')) ok('护栏 3：derived 在 --gate 缺 check → derived_without_check');
      else bad(`derived 缺 check 未拦：${JSON.stringify(errCodes(r1))}`);

      const badRecomp = baseAudit();
      badRecomp.suspects[0].check = { op: 'pct', numerator: 78, denominator: 120, reported: '66%', recomputed: '66%', agrees: true };
      const r2 = checkGate('derived-bad-recomp', badRecomp);
      if (r2.code !== 0 && errCodes(r2).includes('derived_recompute_mismatch')) ok('护栏 3：78/120 伪造 recomputed=66% 被脚本复算抓出 → derived_recompute_mismatch');
      else bad(`伪造 recomputed 未拦：${JSON.stringify(errCodes(r2))}`);

      const badReported = baseAudit();
      badReported.suspects[0].check = { op: 'pct', numerator: 78, denominator: 120, reported: '78%', recomputed: '65%', agrees: true };
      const r3 = checkGate('derived-bad-reported', badReported);
      if (r3.code !== 0 && errCodes(r3).includes('derived_mismatch')) ok('护栏 3：reported 78% 与 recomputed 65% 不符却写 agrees=true → derived_mismatch');
      else bad(`agrees=true 矛盾未拦：${JSON.stringify(errCodes(r3))}`);

      const falseAgreeOnCorrect = baseAudit();
      falseAgreeOnCorrect.suspects[0].check = { op: 'pct', numerator: 78, denominator: 120, reported: '78%', recomputed: '65%', agrees: false };
      falseAgreeOnCorrect.suspects[0].verdict = 'correct';
      const r4 = checkGate('derived-false-correct', falseAgreeOnCorrect);
      if (r4.code !== 0 && errCodes(r4).includes('derived_mismatch')) ok('护栏 3：agrees=false 却判 verdict=correct → derived_mismatch');
      else bad(`agrees=false 配 verdict=correct 未拦：${JSON.stringify(errCodes(r4))}`);

      const evilFormula = baseAudit();
      evilFormula.suspects[0].check = { formula: 'process.exit(1)', reported: '65', recomputed: '65', agrees: true };
      const r5 = checkGate('derived-evil-formula', evilFormula);
      if (r5.code !== 0 && errCodes(r5).includes('derived_formula_invalid')) ok('护栏 3：安全表达式解析器拒绝非算术语句（无 eval）→ derived_formula_invalid');
      else bad(`非法 formula 处理异常：code=${r5.code} err=${JSON.stringify(errCodes(r5))}`);

      const multiOps = baseAudit();
      multiOps.suspects.push(
        { id: 'd-formula', surface: '150', kind: 'miscalc', class: 'derived', verdict: 'correct', check: { formula: '(1200 + 300) / 10', reported: 150, recomputed: 150, agrees: true } },
        { id: 'd-sum', surface: '60', kind: 'miscalc', class: 'derived', verdict: 'correct', check: { op: 'sum', values: [10, 20, 30], reported: 60, recomputed: 60, agrees: true } },
        { id: 'd-diff', surface: '65', kind: 'miscalc', class: 'derived', verdict: 'correct', check: { op: 'diff', numerator: 100, denominator: 35, reported: 65, recomputed: 65, agrees: true } },
        { id: 'd-prod', surface: '1200', kind: 'miscalc', class: 'derived', verdict: 'correct', check: { op: 'product', values: [12, 100], reported: 1200, recomputed: 1200, agrees: true } },
        { id: 'd-tol', surface: '0.67', kind: 'miscalc', class: 'derived', verdict: 'correct', check: { op: 'ratio', numerator: 2, denominator: 3, reported: '0.67', recomputed: '0.67', tolerance: 0.01, agrees: true } },
      );
      const r6 = checkGate('derived-multiops', multiOps);
      if (r6.code === 0) ok('护栏 3：formula / sum / diff / product / ratio+tolerance 全部脚本复算通过');
      else bad(`多算子 derived 复算未通过：${JSON.stringify(r6.out?.errors)}`);
    }

    // Slice L: Guardrail 4 (index_sha256 required, unknown source, summary rejection, confirmed/no_source block)
    {
      const noIdxSha = baseAudit({ source_index: { path: 'source-index.json', index_sha256: null, read_at: '2026-11-24' } });
      const r1 = checkGate('no-idx-sha', noIdxSha);
      if (r1.code !== 0 && errCodes(r1).includes('index_sha256_required')) ok('护栏 4：--gate 缺 index_sha256 → index_sha256_required');
      else bad(`缺 index_sha256 未拦：${JSON.stringify(errCodes(r1))}`);

      const ghostSrc = baseAudit();
      ghostSrc.suspects[0].evidence = { source_id: 'src-ghost', anchor: { kind: 'line', value: '1' } };
      const r2 = checkGate('ghost-src', ghostSrc);
      if (r2.code !== 0 && errCodes(r2).includes('unknown_evidence_source')) ok('护栏 4：evidence.source_id 不存在 → unknown_evidence_source');
      else bad(`不存在 source_id 未拦：${JSON.stringify(errCodes(r2))}`);

      const sumCite = baseAudit();
      sumCite.suspects[0].evidence = { source_id: 'src-digest', anchor: { kind: 'line', value: '1' } };
      const r3 = checkGate('summary-cite', sumCite);
      if (r3.code !== 0 && errCodes(r3).includes('summary_cited_as_evidence')) ok('护栏 4：引用 provenance=summary 来源作证据 → summary_cited_as_evidence');
      else bad(`引用 summary 未拦：${JSON.stringify(errCodes(r3))}`);

      const confirmedUnres = baseAudit();
      confirmedUnres.suspects.push({ id: 'err1', surface: '2024', kind: 'drifting', class: 'quoted', verdict: 'confirmed', note: '待改正文' });
      const r4 = checkGate('confirmed-block', confirmedUnres);
      if (r4.code !== 0 && errCodes(r4).includes('confirmed_unresolved')) ok('护栏 4：未修正 confirmed 项在 --gate 阻断 → confirmed_unresolved');
      else bad(`confirmed 未阻断 --gate：${JSON.stringify(errCodes(r4))}`);

      const noSrcUnres = baseAudit();
      noSrcUnres.suspects.push({ id: 'ns1', surface: '市场很大', kind: 'unsourced', class: 'quoted', verdict: 'no_source', note: '未找到来源' });
      const r5 = checkGate('nosource-block', noSrcUnres);
      if (r5.code !== 0 && errCodes(r5).includes('no_source_unresolved')) ok('护栏 4：未处理 no_source 项在 --gate 阻断 → no_source_unresolved');
      else bad(`no_source 未阻断 --gate：${JSON.stringify(errCodes(r5))}`);

      // Draft mode allows confirmed (without --gate) so checker can report issues for fixing
      const draftPath = join(work, 'draft-confirmed.json');
      writeFileSync(draftPath, JSON.stringify(confirmedUnres, null, 2));
      const rDraft = runNode(VALIDATE, [draftPath]);
      if (rDraft.code === 0 && rDraft.out?.confirmed === 1) ok('fact-audit/1.1.0 草稿模式允许输出 confirmed（仅 --gate 拦截）');
      else bad(`草稿模式不应阻断 confirmed：code=${rDraft.code} errors=${JSON.stringify(rDraft.out?.errors)}`);

      // Human accepted_with_caveat passes --gate on 1.1.0
      const humanCaveat = baseAudit();
      humanCaveat.suspects[2] = {
        id: u5000.id, surface: '5000', location: { line: 2 }, kind: 'unsourced', class: 'planned',
        verdict: 'accepted_with_caveat', decided_by: 'human', note: '用户确认按管理层预算口径保留',
      };
      const rCaveat = checkGate('human-caveat', humanCaveat);
      if (rCaveat.code === 0) ok('护栏 4：人类裁定 accepted_with_caveat（含理由）在 --gate 放行');
      else bad(`人类 caveat 放行异常：${JSON.stringify(rCaveat.out?.errors)}`);

      // Embedded unmatched_ids without surface file on disk still checks orphan accounting
      const embeddedOrphan = baseAudit({ surface: { sha256: surfDoc.surface_sha256, unmatched_ids: ['c99'] } });
      const rEmb = checkGate('embedded-orphan', embeddedOrphan);
      if (rEmb.code !== 0 && errCodes(rEmb).includes('unmatched_number_unaccounted')) {
        ok('护栏 2：仅内嵌 surface.unmatched_ids 未交待同样被 --gate 拦住');
      } else {
        bad(`内嵌 unmatched_ids 未拦：${JSON.stringify(errCodes(rEmb))}`);
      }
    }
  }

  // Slice M: Clean-text SHA-256 parity for .md (anchored vs anchor-free, fenced/inline code preservation, non-.md & legacy 1.0.0)
  {
    const work = join(rootDir, 'clean-hash-parity');
    mkdirSync(join(work, 'sources'), { recursive: true });
    writeFileSync(join(work, 'sources', 'src.md'), '2024 年销量 1200 台。\n', 'utf8');

    const idxPath = join(work, 'source-index.json');
    runNode(SRC_CLI, ['init', idxPath, '--source-root', 'sources']);
    runNode(SRC_CLI, ['register', idxPath, '--id', 'src-1', '--path', 'src.md', '--kind', 'document', '--role', '主数据源', '--provenance', 'primary', '--stamp']);
    const idxDoc = JSON.parse(readFileSync(idxPath, 'utf8'));

    const pureMd = [
      '---',
      'contract: planners-doc/2',
      'doc: by-page',
      '---',
      '',
      '# 一、核心判断',
      '',
      '2024 年销量 1200 台。',
      '',
      '| 年份 | 销量 |',
      '| --- | --- |',
      '| 2024 | 1200 |',
      '',
      '```markdown',
      '代码围栏内示例 <!-- b:deadbeef --> 与 <!-- p:in-fence --> 必须保留',
      '```',
      '',
      '行内代码 `<!-- b:cafebabe -->` 与 `<!-- p:inline -->` 必须保留。',
      '',
      '> 出处引用。',
      '',
    ].join('\n');

    const anchoredMd = [
      '---',
      'contract: planners-doc/2',
      'doc: by-page',
      '---',
      '',
      '# 一、核心判断<!-- b:a1b2c3 -->',
      '',
      '2024 年销量 1200 台。 <!-- p:p01 --> <!-- b:d4e5f6 -->',
      '',
      '| 年份 | 销量 |',
      '| --- | --- |',
      '| 2024 | 1200 |',
      '<!-- b:11223344 -->',
      '',
      '```markdown',
      '代码围栏内示例 <!-- b:deadbeef --> 与 <!-- p:in-fence --> 必须保留',
      '```',
      '<!-- p:after-fence -->',
      '',
      '行内代码 `<!-- b:cafebabe -->` 与 `<!-- p:inline -->` 必须保留。<!-- b:778899aa -->',
      '',
      '> 出处引用。<!-- b:00aabb -->',
      '',
    ].join('\n');

    const purePath = join(work, 'deliverable.md');
    const anchoredCopyPath = join(work, 'deliverable-anchored.md');
    writeFileSync(purePath, pureMd, 'utf8');
    writeFileSync(anchoredCopyPath, anchoredMd, 'utf8');

    const pureSurfPath = join(work, 'pure-surface.json');
    const pureSurfRes = runNode(ENUM, [purePath, '--source-index', idxPath, '--out', pureSurfPath]);
    const anchSurfRes = runNode(ENUM, [anchoredCopyPath, '--source-index', idxPath]);
    const anchSurfaces = (anchSurfRes.out?.candidates || []).map((c) => c.surface);

    if (
      pureSurfRes.code === 0
      && anchSurfRes.code === 0
      && pureSurfRes.out?.artifact?.sha256 === sha(Buffer.from(pureMd, 'utf8'))
      && anchSurfRes.out?.artifact?.sha256 === pureSurfRes.out?.artifact?.sha256
      && !anchSurfaces.includes('01')
      && !anchSurfaces.includes('11223344')
    ) {
      ok('纯净 .md 与过渡带锚点 .md（含 b:/p: 与独立锚点行）计算出完全一致的 artifact.sha256');
    } else {
      bad(`纯净/带锚点 .md 指纹不一致：pure=${pureSurfRes.out?.artifact?.sha256} anch=${anchSurfRes.out?.artifact?.sha256} expected=${sha(Buffer.from(pureMd, 'utf8'))} surfaces=${JSON.stringify(anchSurfaces)}`);
    }

    // Check fenced & inline anchors were NOT stripped (changing fenced/inline comment MUST change hash)
    const editedFenceMd = anchoredMd.replace('<!-- b:deadbeef -->', '<!-- b:feedface -->');
    const editedFencePath = join(work, 'edited-fence.md');
    writeFileSync(editedFencePath, editedFenceMd, 'utf8');
    const editedFenceRes = runNode(ENUM, [editedFencePath]);
    if (editedFenceRes.out?.artifact?.sha256 !== pureSurfRes.out?.artifact?.sha256) {
      ok('代码围栏内示例 <!-- b:... --> 受保护不被误剥离');
    } else {
      bad('代码围栏内示例 <!-- b:... --> 被误剥离导致哈希未变化');
    }

    // End-to-end gate: check pure -> add workbench anchors (zero prose change) -> gate passes -> edit prose -> gate blocks
    const auditPath = join(work, 'fact-audit.json');
    const auditDoc = {
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'deliverable.md', sha256: pureSurfRes.out.artifact.sha256 },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-02' },
      surface: { path: 'pure-surface.json', sha256: pureSurfRes.out.surface_sha256, unmatched_count: 0 },
      checker: 'evals/guardrails.mjs',
      checked_at: '2026-12-02',
      blind_spots: [],
      suspects: [],
    };
    writeFileSync(auditPath, JSON.stringify(auditDoc, null, 2));

    // Overwrite deliverable.md with anchored version (zero prose changes)
    writeFileSync(purePath, anchoredMd, 'utf8');
    const gateAfterAnchor = runNode(VALIDATE, [auditPath, '--gate']);
    if (gateAfterAnchor.code === 0) {
      ok('先核查后写入锚点（零正文修改）再过 --gate 放行，不误报文件篡改');
    } else {
      bad(`写入锚点后 --gate 误报失败：${JSON.stringify(gateAfterAnchor.out?.errors)}`);
    }

    // Edit real prose in anchored deliverable.md -> gate must block with artifact_changed
    writeFileSync(purePath, anchoredMd.replace('2024 年销量 1200 台', '2024 年销量 1300 台'), 'utf8');
    const gateAfterEdit = runNode(VALIDATE, [auditPath, '--gate']);
    if (gateAfterEdit.code !== 0 && gateAfterEdit.out?.errors?.some((e) => e.code === 'artifact_changed')) {
      ok('带锚点 .md 修改真实正文后 --gate 仍准确拦截 artifact_changed');
    } else {
      bad(`带锚点 .md 修改正文后未拦截：code=${gateAfterEdit.code} errors=${JSON.stringify(gateAfterEdit.out?.errors)}`);
    }

    // Non-.md files keep raw-byte hashing, and legacy fact-audit/1.0.0 with raw anchored hash remains compatible
    const txtPath = join(work, 'plain.txt');
    const txtBytes = Buffer.from('销量 1200 台。 <!-- b:112233 -->\n', 'utf8');
    writeFileSync(txtPath, txtBytes);
    const txtSurf = runNode(ENUM, [txtPath]);
    const legacyAuditPath = join(work, 'legacy-audit.json');
    writeFileSync(legacyAuditPath, JSON.stringify({
      contract_version: 'fact-audit/1.0.0',
      artifact: { path: 'deliverable-anchored.md', sha256: sha(Buffer.from(anchoredMd, 'utf8')) },
      source_index: { path: 'source-index.json', index_sha256: null, read_at: '2026-12-02' },
      checker: 'evals/guardrails.mjs',
      checked_at: '2026-12-02',
      blind_spots: [],
      suspects: [],
    }, null, 2));
    const legacyGate = runNode(VALIDATE, [legacyAuditPath, '--gate']);
    if (txtSurf.out?.artifact?.sha256 === sha(txtBytes) && legacyGate.code === 0) {
      ok('非 .md 文件保持原始字节指纹，旧版 fact-audit/1.0.0 原始锚点指纹夹具保持兼容');
    } else {
      bad(`非 .md 或旧版 1.0.0 兼容异常：txtShaMatch=${txtSurf.out?.artifact?.sha256 === sha(txtBytes)} legacyCode=${legacyGate.code} errors=${JSON.stringify(legacyGate.out?.errors)}`);
    }
  }

  rmSync(rootDir, { recursive: true, force: true });
}
