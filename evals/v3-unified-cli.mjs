#!/usr/bin/env node
/**
 * v3 统一 CLI、四漏洞封堵与 verified_analysis 一等交接层黑盒行为测试。
 * 独立可运行，也被 evals/run.mjs 串联调用。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFactCheck } from '../scripts/api.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const FACT_CHECK = join(ROOT, 'scripts', 'fact-check.mjs');
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

async function runScript(_script, args, { input, cwd } = {}) {
  const r = await runFactCheck(args, {
    ...(input !== undefined ? { stdin: input } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  });
  return { code: r.status, out: r.json, stdout: r.stdout, stderr: r.stderr };
}

function runSubprocessSmoke(args) {
  return spawnSync(process.execPath, [FACT_CHECK, ...args], { encoding: 'utf8' });
}

export async function runV3UnifiedCliEvals({ ok, bad }) {
  const rootDir = mkdtempSync(join(tmpdir(), 'factcheck-v3-'));
  console.log('\n=== v3 统一 CLI · 四漏洞封堵 · verified_analysis 回归 ===');

  // --- Slice 1: Unified CLI --help, strict boolean flag positioning, unknown flag rejection ---
  {
    const helpCases = [
      ['--help'],
      ['ledger', '--help'],
      ['ledger', 'init', '--help'],
      ['ledger', 'register', '--help'],
      ['ledger', 'register-batch', '--help'],
      ['ledger', 'blind-spot', '--help'],
      ['ledger', 'import-analysis', '--help'],
      ['ledger', 'stamp', '--help'],
      ['ledger', 'validate', '--help'],
      ['surface', '--help'],
      ['audit', '--help'],
      ['gate', '--help'],
    ];
    const failedHelps = [];
    for (const args of helpCases) {
      const r = await runScript(FACT_CHECK, args);
      if (r.code !== 0 || !r.stdout.trim()) {
        failedHelps.push({ args, code: r.code, stderr: r.stderr });
      }
    }
    const cliSmokeHelp = runSubprocessSmoke(['--help']);
    const cliSmokeBad = runSubprocessSmoke(['--bogus-flag']);
    if (cliSmokeHelp.status !== 0 || cliSmokeBad.status !== 2) {
      failedHelps.push({ args: ['subprocess-smoke'], helpCode: cliSmokeHelp.status, badCode: cliSmokeBad.status });
    }
    if (failedHelps.length === 0) {
      ok(`统一 CLI 根命令与全部 ${helpCases.length} 个子命令 --help 均以退出码 0 输出用法`);
    } else {
      bad(`部分 --help 失败：${JSON.stringify(failedHelps)}`);
    }

    // Boolean flag BEFORE positional argument must NOT swallow the positional argument
    const work = join(rootDir, 'slice1-args');
    mkdirSync(join(work, 'raw'), { recursive: true });
    writeFileSync(join(work, 'raw', 'a.md'), '# A\n\n样本 100 人。\n', 'utf8');
    const idxPath = join(work, 'source-index.json');
    const initRes = await runScript(FACT_CHECK, ['ledger', 'init', idxPath, '--source-root', 'raw']);
    const regRes = await runScript(FACT_CHECK, [
      'ledger', 'register', '--stamp', idxPath,
      '--id', 'src-a', '--path', 'a.md', '--kind', 'document', '--role', '原始调研', '--provenance', 'source',
    ]);
    const valBeforePos = await runScript(FACT_CHECK, ['ledger', 'validate', '--strict-files', idxPath]);
    if (
      initRes.code === 0
      && regRes.code === 0
      && valBeforePos.code === 0
      && valBeforePos.out?.valid === true
    ) {
      ok('显式布尔选项置于位置参数前（--strict-files <index.json> / --stamp <index.json>）绝不吞掉位置参数');
    } else {
      bad(`布尔选项吞参回归：init=${initRes.code}(${initRes.stderr}) reg=${regRes.code}(${regRes.stderr}) val=${valBeforePos.code}(${valBeforePos.stderr})`);
    }

    // Unknown flags must fail immediately with exit code 2 and clear diagnostic
    const unk1 = await runScript(FACT_CHECK, ['ledger', 'validate', '--bogus-flag', idxPath]);
    const unk2 = await runScript(FACT_CHECK, ['surface', '--unknown-opt', join(work, 'raw', 'a.md')]);
    const unk3 = await runScript(FACT_CHECK, ['gate', '--strict-mode-typo', idxPath]);
    const unk4 = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath,
      '--id', 'src-x', '--path', 'a.md', '--kind', 'document', '--role', '测试', '--provenance', 'source',
      '--scope', '旧参数应拒收',
    ]);
    const unk5 = await runScript(FACT_CHECK, ['ledger', 'validate', '--strict-files=yes', idxPath]);
    if (
      unk1.code === 2 && unk1.stderr.includes('未知参数')
      && unk2.code === 2 && unk2.stderr.includes('未知参数')
      && unk3.code === 2 && unk3.stderr.includes('未知参数')
      && unk4.code === 2 && unk4.stderr.includes('--read-scope')
      && unk5.code === 2 && unk5.stderr.includes('不支持赋值')
    ) {
      ok('未知参数、已退役 --scope 与布尔选项非法赋值均立即返回退出码 2 并给出清晰诊断');
    } else {
      bad(`未知参数拦截失败：${JSON.stringify([unk1, unk2, unk3, unk4, unk5].map((x) => ({ code: x.code, stderr: x.stderr.trim() })))}`);
    }
  }

  // --- Slice 2: source-index/3.0.0 contract hardening ---
  {
    const work = join(rootDir, 'slice2-ledger');
    mkdirSync(join(work, 'raw'), { recursive: true });
    writeFileSync(join(work, 'raw', 'report.md'), '# 调研\n\n销售额 880 万。\n', 'utf8');
    const idxPath = join(work, 'source-index.json');
    await runScript(FACT_CHECK, ['ledger', 'init', idxPath, '--source-root', 'raw']);

    // 2a. Tighten source_id regex: reject ':', '/', '@', '..'
    const badColon = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'dataset:row1', '--path', 'report.md',
      '--kind', 'document', '--role', '测试', '--provenance', 'source',
    ]);
    const badSlash = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'dir/file', '--path', 'report.md',
      '--kind', 'document', '--role', '测试', '--provenance', 'source',
    ]);
    const badDots = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'bad..id', '--path', 'report.md',
      '--kind', 'document', '--role', '测试', '--provenance', 'source',
    ]);
    if (badColon.code !== 0 && badSlash.code !== 0 && badDots.code !== 0) {
      ok('source_id 字符集收紧生效：拒绝冒号、斜杠与路径穿越 ..');
    } else {
      bad(`非法 source_id 未拦截：colon=${badColon.code} slash=${badSlash.code} dots=${badDots.code}`);
    }

    // 2b. partial / sampled MUST unconditionally require --read-scope, --gap-scope, --reason, and --impact (even WITHOUT --stamp)
    const beforePartialRaw = readFileSync(idxPath, 'utf8');
    const partialNoGapNoStamp = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-partial', '--path', 'report.md',
      '--kind', 'document', '--role', '节选调研', '--provenance', 'source',
      '--coverage', 'partial', '--read-scope', '仅前 5 页',
      '--reason', '附录未提供', '--impact', '区域拆解不可核验',
    ]);
    const partialNoReasonNoStamp = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-partial', '--path', 'report.md',
      '--kind', 'document', '--role', '节选调研', '--provenance', 'source',
      '--coverage', 'partial', '--read-scope', '仅前 5 页', '--gap-scope', '第 6-20 页附录',
      '--impact', '区域拆解不可核验',
    ]);
    const sampledNoImpactNoStamp = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-sampled', '--path', 'report.md',
      '--kind', 'document', '--role', '抽样调研', '--provenance', 'source',
      '--coverage', 'sampled', '--read-scope', '抽样 50 条', '--gap-scope', '其余 450 条未读',
      '--reason', '快速摸底抽样',
    ]);
    const sampledNoReadNoStamp = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-sampled', '--path', 'report.md',
      '--kind', 'document', '--role', '抽样调研', '--provenance', 'source',
      '--coverage', 'sampled', '--gap-scope', '其余 450 条未读',
      '--reason', '快速摸底抽样', '--impact', '长尾结论不可外推',
    ]);
    const partialNoGapWithStamp = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-partial', '--path', 'report.md',
      '--kind', 'document', '--role', '节选调研', '--provenance', 'source',
      '--coverage', 'partial', '--read-scope', '仅前 5 页',
      '--reason', '附录未提供', '--impact', '区域拆解不可核验', '--stamp',
    ]);
    const afterFailedPartialRaw = readFileSync(idxPath, 'utf8');
    if (
      partialNoGapNoStamp.code !== 0 && partialNoGapNoStamp.stderr.includes('--gap-scope')
      && partialNoReasonNoStamp.code !== 0 && partialNoReasonNoStamp.stderr.includes('--reason')
      && sampledNoImpactNoStamp.code !== 0 && sampledNoImpactNoStamp.stderr.includes('--impact')
      && sampledNoReadNoStamp.code !== 0 && sampledNoReadNoStamp.stderr.includes('--read-scope')
      && partialNoGapWithStamp.code !== 0 && partialNoGapWithStamp.stderr.includes('--gap-scope')
      && afterFailedPartialRaw === beforePartialRaw
    ) {
      ok('partial / sampled 无论是否传 --stamp 均无条件强制要求 --read-scope / --gap-scope / --reason / --impact，且拒绝时不污染台账');
    } else {
      bad(`partial/sampled 无条件校验未生效：noGap=${partialNoGapNoStamp.code}(${partialNoGapNoStamp.stderr.trim()}) noReason=${partialNoReasonNoStamp.code}(${partialNoReasonNoStamp.stderr.trim()}) noImpact=${sampledNoImpactNoStamp.code}(${sampledNoImpactNoStamp.stderr.trim()}) noRead=${sampledNoReadNoStamp.code}(${sampledNoReadNoStamp.stderr.trim()}) withStamp=${partialNoGapWithStamp.code}(${partialNoGapWithStamp.stderr.trim()}) unchanged=${afterFailedPartialRaw === beforePartialRaw}`);
    }

    // 2c. Explicit --read-scope + --gap-scope writes canonical coverage.read_scope and blind_spots[].gap_scope
    const partialWithGap = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-partial', '--path', 'report.md',
      '--kind', 'document', '--role', '节选调研', '--provenance', 'source',
      '--coverage', 'partial', '--read-scope', '仅前 5 页', '--gap-scope', '第 6-20 页附录',
      '--reason', '附录未提供', '--impact', '区域拆解不可核验', '--stamp',
    ]);
    const docAfterPartial = JSON.parse(readFileSync(idxPath, 'utf8'));
    const partialSrc = docAfterPartial.sources.find((s) => s.source_id === 'src-partial');
    const partialBs = docAfterPartial.blind_spots.find((b) => b.source_id === 'src-partial');
    if (
      partialWithGap.code === 0
      && partialSrc?.coverage?.read_scope === '仅前 5 页'
      && partialSrc?.coverage?.scope === undefined
      && partialBs?.gap_scope === '第 6-20 页附录'
      && partialBs?.scope === undefined
      && partialBs?.gap_scope !== partialSrc?.coverage?.read_scope
    ) {
      ok('coverage.read_scope 与 blind_spots[].gap_scope 严格分离落盘且永不互抄');
    } else {
      bad(`read_scope/gap_scope 落盘异常：code=${partialWithGap.code} src=${JSON.stringify(partialSrc?.coverage)} bs=${JSON.stringify(partialBs)} stderr=${partialWithGap.stderr} stdout=${partialWithGap.stdout}`);
    }

    // 2d. excluded AND unread BOTH skip disk read, SHA-256, and audit_layer binding, and require reason + impact
    const exclNoImpact = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-excl-bad', '--path', 'nonexistent-10gb.bin',
      '--kind', 'media', '--coverage', 'excluded', '--reason', '口径与本项目无关',
    ]);
    const exclOk = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-excl', '--path', 'nonexistent-10gb.bin',
      '--kind', 'media', '--coverage', 'excluded', '--reason', '口径与本项目无关',
      '--impact', '不包含海外市场样本', '--stamp',
    ]);
    const unreadOk = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-unread', '--path', 'nonexistent-video.mp4',
      '--kind', 'media', '--coverage', 'unread', '--reason', '暂未转写',
      '--impact', '缺失访谈语气细节', '--stamp',
    ]);
    const docAfterSkip = JSON.parse(readFileSync(idxPath, 'utf8'));
    const exclEntry = docAfterSkip.sources.find((s) => s.source_id === 'src-excl');
    // Also verify schema accepts excluded/unread with audit_layer omitted/null and unbound
    const manualSkipDoc = JSON.parse(JSON.stringify(docAfterSkip));
    delete manualSkipDoc.sources.find((s) => s.source_id === 'src-excl').audit_layer;
    manualSkipDoc.sources.find((s) => s.source_id === 'src-unread').audit_layer = {
      mode: 'audit_companion', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null,
    };
    manualSkipDoc.index_sha256 = null;
    const manualSkipPath = join(work, 'manual-skip-index.json');
    writeFileSync(manualSkipPath, JSON.stringify(manualSkipDoc, null, 2));
    const manualSkipVal = await runScript(FACT_CHECK, ['ledger', 'validate', '--strict-files', manualSkipPath]);
    if (
      exclNoImpact.code !== 0
      && exclOk.code === 0
      && unreadOk.code === 0
      && exclEntry?.origin?.sha256 === null
      && exclEntry?.origin?.bytes === undefined
      && manualSkipVal.code === 0
      && manualSkipVal.out?.valid === true
    ) {
      ok('excluded 与 unread 均跳过读盘、跳过 SHA-256、跳过派生审计层绑定，且均强制要求 reason 与 impact');
    } else {
      bad(`excluded/unread 行为异常：noImpact=${exclNoImpact.code} exclOk=${exclOk.code}(${exclOk.stderr}) unreadOk=${unreadOk.code} manualVal=${manualSkipVal.code}(${manualSkipVal.stdout})`);
    }

    // 2e. Optional origin.url and acquisition metadata pass-through
    const urlAcqRes = await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-web-01', '--path', 'report.md',
      '--kind', 'document', '--role', '官网年报', '--provenance', 'source',
      '--url', 'https://example.org/reports/2026-annual.pdf',
      '--acquisition', '{"accessed_at":"2026-12-07T08:00:00Z","published_at":"2026-03-15","publisher":"Example Corp","method":"direct-download","license":"CC-BY-4.0"}',
      '--stamp',
    ]);
    const docAfterUrl = JSON.parse(readFileSync(idxPath, 'utf8'));
    const webEntry = docAfterUrl.sources.find((s) => s.source_id === 'src-web-01');
    const webVal = await runScript(FACT_CHECK, ['ledger', 'validate', '--strict-files', idxPath]);
    if (
      urlAcqRes.code === 0
      && webEntry?.origin?.url === 'https://example.org/reports/2026-annual.pdf'
      && webEntry?.acquisition?.publisher === 'Example Corp'
      && webEntry?.acquisition?.accessed_at === '2026-12-07T08:00:00Z'
      && webVal.code === 0
    ) {
      ok('可选 origin.url 与 acquisition 采集元信息可完整透传并通过严格校验');
    } else {
      bad(`origin.url/acquisition 透传失败：reg=${urlAcqRes.code}(${urlAcqRes.stderr}) val=${webVal.code}(${webVal.stdout}) entry=${JSON.stringify(webEntry)}`);
    }

    // 2f. Header-only 8KB binary detection (NUL inside 8KB => binary; NUL beyond 16KB => not flagged by 8KB header probe)
    const { looksBinaryHeader, sha256FileStream } = await import('../scripts/lib/json-hash.mjs');
    const headNul = join(work, 'head-nul.dat');
    const tailNul = join(work, 'tail-nul.dat');
    const headBuf = Buffer.alloc(16384, 0x41);
    headBuf[100] = 0x00;
    writeFileSync(headNul, headBuf);
    const tailBuf = Buffer.alloc(20000, 0x41);
    tailBuf[16000] = 0x00;
    writeFileSync(tailNul, tailBuf);
    const streamHash = await sha256FileStream(tailNul);
    if (looksBinaryHeader(headNul) === true && looksBinaryHeader(tailNul) === false && streamHash === sha(tailBuf)) {
      ok('流式 SHA-256（createReadStream）与仅读前 8KB 头部二进制探针工作准确');
    } else {
      bad(`流式哈希或 8KB 探针异常：head=${looksBinaryHeader(headNul)} tail=${looksBinaryHeader(tailNul)} hashMatch=${streamHash === sha(tailBuf)}`);
    }
  }

  // --- Slice 3: verified_analysis first-class handoff, provenance ceiling, blind-spot inheritance & structured number pool ---
  {
    const work = join(rootDir, 'slice3-verified-analysis');
    const quantiRun = join(work, 'quanti-run');
    const proposalDir = join(work, 'proposal');
    mkdirSync(join(quantiRun, 'raw'), { recursive: true });
    mkdirSync(join(proposalDir, 'raw'), { recursive: true });

    writeFileSync(join(quantiRun, 'raw', 'sales.csv'), 'channel,orders\nA,95\nB,18\n', 'utf8');
    writeFileSync(join(quantiRun, 'raw', 'digest.md'), '二手摘要：市场很大 9999 亿。\n', 'utf8');
    writeFileSync(join(quantiRun, 'report.md'), '# 定量报告\n\n核心复购率 65%，渠道B占比 15.9%，客单 1.2万。\n', 'utf8');
    const analysisResults = {
      schema_version: '3.0',
      computation_trace: { script_sha256: '1234567890abcdef'.repeat(4), snapshot_sha256: '9876543210abcdef'.repeat(4) },
      results: {
        repurchase_rate: { contract_id: 'repurchase', kind: 'scalar', value: 0.65 },
        b_share: { contract_id: 'share', kind: 'scalar', value: 0.1593 },
        avg_months: { contract_id: 'months', kind: 'scalar', value: 12.0 },
        gmv: { contract_id: 'gmv', kind: 'scalar', value: 12000 },
        gmv_exact: { contract_id: 'gmv2', kind: 'scalar', value: 12340 },
        series_sample: { contract_id: 'series', kind: 'series', value: [{ label: 'Q1', value: 250000000 }] },
      },
    };
    const metricsLedger = {
      schema_version: '1.0',
      metrics: [
        { metric_id: 'm1', label: '作者回复占比', numerator: 2, denominator: 5, report_tokens: ['2/5', '40%'] },
      ],
    };
    const evidenceIndex = {
      schema_version: '1.1',
      entries: [
        { evidence_id: 'ev-777888', record_id: 'rec-666555', text: '受访者提到连续使用 36 天后改善明显。', context: '长期体验' },
      ],
    };
    writeFileSync(join(quantiRun, 'analysis-results.json'), JSON.stringify(analysisResults, null, 2));
    writeFileSync(join(quantiRun, 'metrics-ledger.json'), JSON.stringify(metricsLedger, null, 2));
    writeFileSync(join(quantiRun, 'evidence-index.json'), JSON.stringify(evidenceIndex, null, 2));

    // Upstream source-index inside quantiRun (with partial coverage + blind spot)
    const upIdxPath = join(quantiRun, 'source-index.json');
    await runScript(FACT_CHECK, ['ledger', 'init', upIdxPath, '--source-root', 'raw']);
    await runScript(FACT_CHECK, [
      'ledger', 'register', upIdxPath, '--id', 'src-sales', '--path', 'sales.csv',
      '--kind', 'workbook', '--role', '原始销售表', '--provenance', 'source',
      '--coverage', 'partial', '--read-scope', 'Q1-Q2 华东数据', '--gap-scope', 'Q3-Q4 与华南缺失',
      '--reason', '接口未导出', '--impact', '不可外推全年全国趋势',
    ]);
    await runScript(FACT_CHECK, [
      'ledger', 'register', upIdxPath, '--id', 'src-digest', '--path', 'digest.md',
      '--kind', 'document', '--role', '无原件摘要', '--provenance', 'unverified_summary', '--stamp',
    ]);

    // 3a. In-ledger verified_analysis: claiming source, laundering mixed source+unverified_summary -> verified_derived, or pure unverified_summary -> verified_derived must ALL fail
    const launderAsSource = await runScript(FACT_CHECK, [
      'ledger', 'register', upIdxPath, '--id', 'va-launder-1', '--path', '../report.md',
      '--kind', 'document', '--role', '试图冒充原始输入', '--provenance', 'source',
      '--mode', 'verified_analysis', '--audit-method', 'planners-quanti-box/v3',
      '--analysis-artifacts', '["analysis-results.json"]',
      '--derived-from-sources', '["src-sales"]', '--stamp',
    ]);
    const launderSummary = await runScript(FACT_CHECK, [
      'ledger', 'register', upIdxPath, '--id', 'va-launder-2', '--path', '../report.md',
      '--kind', 'document', '--role', '试图洗白摘要', '--provenance', 'verified_derived',
      '--mode', 'verified_analysis', '--audit-method', 'planners-quanti-box/v3',
      '--analysis-artifacts', '["analysis-results.json"]',
      '--derived-from-sources', '["src-digest"]', '--stamp',
    ]);
    const launderMixed = await runScript(FACT_CHECK, [
      'ledger', 'register', upIdxPath, '--id', 'va-launder-3', '--path', '../report.md',
      '--kind', 'document', '--role', '试图混源洗白', '--provenance', 'verified_derived',
      '--mode', 'verified_analysis', '--audit-method', 'planners-quanti-box/v3',
      '--analysis-artifacts', '["analysis-results.json"]',
      '--derived-from-sources', '["src-sales","src-digest"]', '--stamp',
    ]);
    if (
      launderAsSource.code !== 0
      && launderAsSource.stderr.includes('verified_analysis_provenance_laundered')
      && launderSummary.code !== 0
      && launderSummary.out?.errors?.some((e) => e.code === 'verified_analysis_provenance_laundered')
      && launderMixed.code !== 0
      && launderMixed.out?.errors?.some((e) => e.code === 'verified_analysis_provenance_laundered')
    ) {
      ok('verified_analysis 严格拦截 provenance 洗白（冒充 source、纯摘要与混源均拒签 verified_derived）');
    } else {
      bad(`verified_analysis provenance 洗白未拦截：p1=${launderAsSource.code}(${launderAsSource.stderr}) p2=${launderSummary.code}(${launderSummary.stdout}) p3=${launderMixed.code}(${launderMixed.stdout})`);
    }

    // 3b. Valid in-ledger verified_analysis keeping verified_derived ceiling + pure-summary verified_analysis staying unverified_summary
    const validVa = await runScript(FACT_CHECK, [
      'ledger', 'register', upIdxPath, '--id', 'va-quanti', '--path', '../report.md',
      '--kind', 'document', '--role', '已验证定量分析', '--provenance', 'verified_derived',
      '--mode', 'verified_analysis', '--audit-method', 'planners-quanti-box/v3',
      '--analysis-artifacts', '["analysis-results.json","metrics-ledger.json","evidence-index.json"]',
      '--derived-from-sources', '["src-sales"]', '--stamp',
    ]);
    const summaryVa = await runScript(FACT_CHECK, [
      'ledger', 'register', upIdxPath, '--id', 'va-sum-only', '--path', '../report.md',
      '--kind', 'document', '--role', '仅基于摘要的线索整理', '--provenance', 'unverified_summary',
      '--mode', 'verified_analysis', '--audit-method', 'planners-quanti-box/v3',
      '--analysis-artifacts', '["analysis-results.json"]',
      '--derived-from-sources', '["src-digest"]', '--stamp',
    ]);
    if (validVa.code === 0 && summaryVa.code === 0) {
      ok('verified_analysis 遵守上游 provenance 上限时可合法登记与盖章');
    } else {
      bad(`合法 verified_analysis 登记失败：validVa=${validVa.code}(${validVa.stderr}${validVa.stdout}) sumVa=${summaryVa.code}(${summaryVa.stderr}${summaryVa.stdout})`);
    }

    // 3c. Cross-project ledger import-analysis inherits provenance ceiling & blind_spots automatically
    const manifestPath = join(quantiRun, 'verified-analysis.json');
    writeFileSync(manifestPath, JSON.stringify({
      contract_version: 'verified-analysis/1.0.0',
      source_id: 'quanti-sales-v3',
      report_path: 'report.md',
      kind: 'document',
      role: 'Q1-Q2 销售定量分析报告',
      method: 'planners-quanti-box/v3',
      source_index: 'source-index.json',
      derived_from_sources: ['src-sales'],
      analysis_artifacts: [
        { role: 'analysis_results', path: 'analysis-results.json' },
        { role: 'metrics_ledger', path: 'metrics-ledger.json' },
        { role: 'evidence_index', path: 'evidence-index.json' },
      ],
    }, null, 2));

    const propIdxPath = join(proposalDir, 'source-index.json');
    await runScript(FACT_CHECK, ['ledger', 'init', propIdxPath, '--source-root', 'raw']);
    const impLaunder = await runScript(FACT_CHECK, [
      'ledger', 'import-analysis', propIdxPath, '--from-analysis', quantiRun,
      '--provenance', 'source', '--stamp',
    ]);
    const impOk = await runScript(FACT_CHECK, [
      'ledger', 'import-analysis', propIdxPath, '--from-analysis', quantiRun, '--stamp',
    ]);
    const propDoc = JSON.parse(readFileSync(propIdxPath, 'utf8'));
    const impEntry = propDoc.sources.find((s) => s.source_id === 'quanti-sales-v3');
    const propVal = await runScript(FACT_CHECK, ['ledger', 'validate', '--strict-files', propIdxPath]);
    if (
      impLaunder.code !== 0
      && impOk.code === 0
      && impEntry?.provenance === 'verified_derived'
      && impEntry?.audit_layer?.mode === 'verified_analysis'
      && propDoc.blind_spots.some((b) => b.gap_scope === 'Q3-Q4 与华南缺失')
      && propVal.code === 0
    ) {
      ok('ledger import-analysis 自动继承上游血统上限（verified_derived）、全部 blind_spots 并固定产物哈希');
    } else {
      bad(`import-analysis 异常：launder=${impLaunder.code} ok=${impOk.code}(${impOk.stderr}${impOk.stdout}) val=${propVal.code}(${propVal.stdout}) doc=${JSON.stringify(propDoc)}`);
    }

    // Dropping inherited blind spot from downstream source-index MUST fail validation
    const droppedBsPath = join(proposalDir, 'dropped-bs.json');
    writeFileSync(droppedBsPath, JSON.stringify({ ...propDoc, index_sha256: null, blind_spots: [] }, null, 2));
    const droppedBsVal = await runScript(FACT_CHECK, ['ledger', 'validate', droppedBsPath]);
    if (droppedBsVal.code !== 0 && droppedBsVal.out?.errors?.some((e) => e.code === 'verified_analysis_blind_spot_missing')) {
      ok('下游台账丢弃 verified_analysis 上游盲区时被校验器硬拦 → verified_analysis_blind_spot_missing');
    } else {
      bad(`丢弃 verified_analysis 上游盲区未拦：code=${droppedBsVal.code} stdout=${droppedBsVal.stdout}`);
    }

    // Tampered analysis_artifacts hash MUST fail validation
    const tamperedArtDoc = JSON.parse(JSON.stringify(propDoc));
    tamperedArtDoc.index_sha256 = null;
    tamperedArtDoc.sources[0].audit_layer.analysis_artifacts[0].sha256 = 'f'.repeat(64);
    const tamperedArtPath = join(proposalDir, 'tampered-art.json');
    writeFileSync(tamperedArtPath, JSON.stringify(tamperedArtDoc, null, 2));
    const tamperedVal = await runScript(FACT_CHECK, ['ledger', 'validate', tamperedArtPath]);
    if (tamperedVal.code !== 0 && tamperedVal.out?.errors?.some((e) => e.code === 'verified_analysis_artifact_hash_mismatch')) {
      ok('篡改 verified_analysis 产物哈希时被硬拦 → verified_analysis_artifact_hash_mismatch');
    } else {
      bad(`篡改 verified_analysis 产物哈希未拦：code=${tamperedVal.code} stdout=${tamperedVal.stdout}`);
    }

    // Unknown upstream source, self-cycle, and missing analysis artifact MUST fail validation
    const upDocClone = JSON.parse(readFileSync(upIdxPath, 'utf8'));
    const badVaUnknown = JSON.parse(JSON.stringify(upDocClone));
    badVaUnknown.index_sha256 = null;
    badVaUnknown.sources.find((s) => s.source_id === 'va-quanti').audit_layer.derived_from_sources = ['src-ghost-upstream'];
    const badVaUnknownPath = join(quantiRun, 'bad-va-unknown.json');
    writeFileSync(badVaUnknownPath, JSON.stringify(badVaUnknown, null, 2));
    const rVaUnknown = await runScript(FACT_CHECK, ['ledger', 'validate', badVaUnknownPath]);

    const badVaCycle = JSON.parse(JSON.stringify(upDocClone));
    badVaCycle.index_sha256 = null;
    badVaCycle.sources.find((s) => s.source_id === 'va-quanti').audit_layer.derived_from_sources = ['va-quanti'];
    const badVaCyclePath = join(quantiRun, 'bad-va-cycle.json');
    writeFileSync(badVaCyclePath, JSON.stringify(badVaCycle, null, 2));
    const rVaCycle = await runScript(FACT_CHECK, ['ledger', 'validate', badVaCyclePath]);

    const badVaMissingArt = JSON.parse(JSON.stringify(upDocClone));
    badVaMissingArt.index_sha256 = null;
    badVaMissingArt.sources.find((s) => s.source_id === 'va-quanti').audit_layer.analysis_artifacts = ['does-not-exist.json'];
    const badVaMissingArtPath = join(quantiRun, 'bad-va-missing-art.json');
    writeFileSync(badVaMissingArtPath, JSON.stringify(badVaMissingArt, null, 2));
    const rVaMissingArt = await runScript(FACT_CHECK, ['ledger', 'validate', badVaMissingArtPath]);

    if (
      rVaUnknown.code !== 0 && rVaUnknown.out?.errors?.some((e) => e.code === 'verified_analysis_unknown_source')
      && rVaCycle.code !== 0 && rVaCycle.out?.errors?.some((e) => e.code === 'verified_analysis_cycle')
      && rVaMissingArt.code !== 0 && rVaMissingArt.out?.errors?.some((e) => e.code === 'verified_analysis_artifact_missing')
    ) {
      ok('verified_analysis 拦截未知上游来源、自环引用与缺失分析产物文件');
    } else {
      bad(`verified_analysis 边界检查异常：unk=${JSON.stringify(rVaUnknown.out?.errors)} cyc=${JSON.stringify(rVaCycle.out?.errors)} miss=${JSON.stringify(rVaMissingArt.out?.errors)}`);
    }

    // 3d. surface builds structured number pool from verified_analysis with scale/rounding equivalences & skips technical keys
    const deckMd = join(proposalDir, 'deck.md');
    writeFileSync(deckMd, [
      '# 提案核心数据',
      '',
      '复购率 65%（小数 0.65，表格口径 65），渠道 B 占比 15.9%（精确 15.93%，近似 0.16）。',
      '服务周期 12 个月，客单 1.2万（精确 12,000 元，含税 1.23万），大盘 2.5亿。',
      '作者回复占四成（40%，即 2/5），长期体验 36 天改善。',
      '错误漂移：虚构 78%，偏离 15.8%，夸大 1.5万，以及泄漏技术ID 777888 与哈希数字 1234567890。',
      '',
    ].join('\n'), 'utf8');
    const surfRes = await runScript(FACT_CHECK, ['surface', deckMd, '--source-index', propIdxPath]);
    const orphans = (surfRes.out?.unmatched_in_sources || []).map((u) => u.surface);
    const expectedMatched = ['65', '0.65', '15.9', '15.93', '0.16', '12', '1.2', '12,000', '1.23', '2.5', '四成', '40', '2', '5', '36'];
    const falseOrphans = expectedMatched.filter((x) => orphans.includes(x));
    const expectedOrphans = ['78', '15.8', '1.5', '777888', '1234567890'];
    const missedOrphans = expectedOrphans.filter((x) => !orphans.includes(x));
    if (surfRes.code === 0 && falseOrphans.length === 0 && missedOrphans.length === 0) {
      ok('surface 对 verified_analysis 自动构池并支持小数/百分/万亿/1-2位舍入等价，同时精准捕获漂移值与技术ID');
    } else {
      bad(`verified_analysis 预扫异常：code=${surfRes.code} falseOrphans=${JSON.stringify(falseOrphans)} missedOrphans=${JSON.stringify(missedOrphans)} allOrphans=${JSON.stringify(orphans)} stderr=${surfRes.stderr}`);
    }

    // Pure-summary verified_analysis MUST be excluded from surface number pool
    const sumOnlyIdx = join(quantiRun, 'sum-only-index.json');
    const upDocFull = JSON.parse(readFileSync(upIdxPath, 'utf8'));
    writeFileSync(sumOnlyIdx, JSON.stringify({
      ...upDocFull,
      index_sha256: null,
      sources: upDocFull.sources.filter((s) => s.source_id === 'src-digest' || s.source_id === 'va-sum-only'),
      blind_spots: [],
    }, null, 2));
    const sumOnlySurf = await runScript(FACT_CHECK, ['surface', deckMd, '--source-index', sumOnlyIdx]);
    const sumOrphans = (sumOnlySurf.out?.unmatched_in_sources || []).map((u) => u.surface);
    const sumSkipped = sumOnlySurf.out?.source_index?.skipped_sources || [];
    if (
      sumOnlySurf.code === 0
      && sumOrphans.includes('65')
      && sumSkipped.some((s) => s.source_id === 'va-sum-only' && s.reason === 'unverified_summary_provenance')
    ) {
      ok('纯 unverified_summary 派生的 verified_analysis 被 surface 严格排除出合法数字池');
    } else {
      bad(`unverified_summary 派生 verified_analysis 未被排除：orphans=${JSON.stringify(sumOrphans)} skipped=${JSON.stringify(sumSkipped)}`);
    }
  }

  // --- Slice 4: Four vulnerability closures, noise suppression, CJK orphan gate, raw-byte hashing & shims ---
  {
    const work = join(rootDir, 'slice4-closures');
    mkdirSync(join(work, 'raw'), { recursive: true });
    mkdirSync(join(work, 'norm'), { recursive: true });

    writeFileSync(join(work, 'raw', 'primary.md'), '2024 年销量 1020 台，核心市场 500 亿。\n', 'utf8');
    writeFileSync(join(work, 'raw', 'summary.md'), '二手摘要声称规模达 9999 亿。\n', 'utf8');
    writeFileSync(join(work, 'raw', 'corpus.csv'), 'id,text\n1,原始\n', 'utf8');
    writeFileSync(join(work, 'norm', 'corpus.jsonl'), [
      JSON.stringify({
        record_id: 'rec-887766',
        row_id: 'r_55443322',
        source_id: 'src-corpus',
        id: '998877',
        locator: 'L4455',
        sha256: '1122334455667788'.repeat(4),
        hash: '77665544',
        timestamp: 1700001234,
        created_at: '2026-01-09T12:34:56Z',
        text: '实测续航 48 小时，满意度 92 分。',
        revenue: 3600,
      }),
    ].join('\n') + '\n', 'utf8');

    const idxPath = join(work, 'source-index.json');
    await runScript(FACT_CHECK, ['ledger', 'init', idxPath, '--source-root', 'raw']);
    await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-primary', '--path', 'primary.md',
      '--kind', 'document', '--role', '原始材料', '--provenance', 'source',
    ]);
    await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-summary', '--path', 'summary.md',
      '--kind', 'document', '--role', '无原件摘要线索', '--provenance', 'unverified_summary',
    ]);
    await runScript(FACT_CHECK, [
      'ledger', 'register', idxPath, '--id', 'src-corpus', '--path', 'corpus.csv',
      '--kind', 'corpus', '--role', '规范化语料', '--provenance', 'source',
      '--mode', 'normalized_corpus', '--audit-path', 'norm/corpus.jsonl',
      '--audit-method', 'jsonl-normalize', '--stamp',
    ]);
    const idxDoc = JSON.parse(readFileSync(idxPath, 'utf8'));

    // 4a. Markdown noise suppression + summary exclusion + JSONL technical-field filtering + CJK orphans
    const mdPath = join(work, 'report.md');
    writeFileSync(mdPath, [
      '# 1. 概述',
      '',
      '## 2.3 市场规模 500 亿',
      '',
      '### 3、2024 年销量 1020 台',
      '',
      '## (4) 语料实测',
      '',
      '## 2024 年营收 500 亿',
      '',
      '实测续航 48 小时，满意度 92 分，营收 3600 元。',
      '行内代码 `code_1111` 与 ``multi_2222`` 以及图片 ![图](assets/fig-03.png) 与链接 [报告](https://example.com/v2/report-99.pdf) 及 [词条](https://en.wikipedia.org/wiki/Sample_(2019)) 不应触发孤儿。',
      '',
      '```js',
      'const fakeInFence = 3333;',
      '```',
      '',
      '~~~python',
      'fake_tilde = 4444',
      '~~~',
      '',
      '摘要泄漏 9999 亿；技术字段泄漏 887766、55443322、1700001234；无来源中文数：八成、百分之八十、三倍。',
      '',
    ].join('\n'), 'utf8');

    const surfPath = join(work, 'surface.json');
    const surfRes = await runScript(FACT_CHECK, ['surface', mdPath, '--source-index', idxPath, '--out', surfPath]);
    const surfDoc = surfRes.out;
    const allCands = (surfDoc?.candidates || []).map((c) => c.surface);
    const orphanSurfaces = (surfDoc?.unmatched_in_sources || []).map((u) => u.surface);

    const forbiddenNoise = ['1', '2.3', '3', '4', '1111', '2222', '03', '2', '99', '2019', '3333', '4444'];
    const leakedNoise = forbiddenNoise.filter((n) => allCands.includes(n));
    const mustKeepMatched = ['500', '2024', '1020', '48', '92', '3600'];
    const falseOrphans = mustKeepMatched.filter((n) => orphanSurfaces.includes(n));
    const mustCatchOrphans = ['9999', '887766', '55443322', '1700001234', '八成', '百分之八十', '三倍'];
    const missedOrphans = mustCatchOrphans.filter((n) => !orphanSurfaces.includes(n));
    const summarySkipped = (surfDoc?.source_index?.skipped_sources || []).some(
      (s) => s.source_id === 'src-summary' && s.reason === 'unverified_summary_provenance',
    );
    if (
      surfRes.code === 0
      && leakedNoise.length === 0
      && falseOrphans.length === 0
      && missedOrphans.length === 0
      && summarySkipped
    ) {
      ok('surface 完整屏蔽 Markdown 多行代码块/行内代码/标题序号/链接路径与 JSONL 技术字段，排除 summary 并纳入中文成数孤儿');
    } else {
      bad(`surface 过滤/孤儿异常：leakedNoise=${JSON.stringify(leakedNoise)} falseOrphans=${JSON.stringify(falseOrphans)} missedOrphans=${JSON.stringify(missedOrphans)} summarySkipped=${summarySkipped}`);
    }

    // 4b. CJK orphan mandatory reconciliation in gate (omitting 八成 MUST block; reconciling by line+CJK passes)
    const cjkArtifact = join(work, 'cjk-only.md');
    writeFileSync(cjkArtifact, '2024 年销量 1020 台。\n据内部推算，八成用户关注价格。\n', 'utf8');
    const cjkSurfPath = join(work, 'cjk-surface.json');
    const cjkSurfRes = await runScript(FACT_CHECK, ['surface', cjkArtifact, '--source-index', idxPath, '--out', cjkSurfPath]);
    const cjkSurf = cjkSurfRes.out;

    const cjkMissingAudit = join(work, 'cjk-audit-missing.json');
    writeFileSync(cjkMissingAudit, JSON.stringify({
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'cjk-only.md', sha256: sha(readFileSync(cjkArtifact)) },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-07' },
      surface: { path: 'cjk-surface.json', sha256: cjkSurf.surface_sha256, unmatched_count: cjkSurf.unmatched_in_sources.length },
      checker: 'evals/v3-unified-cli.mjs',
      checked_at: '2026-12-07',
      blind_spots: [],
      suspects: [],
    }, null, 2));
    const cjkGateFail = await runScript(FACT_CHECK, ['gate', cjkMissingAudit]);

    const cjkReconciledAudit = join(work, 'cjk-audit-ok.json');
    writeFileSync(cjkReconciledAudit, JSON.stringify({
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'cjk-only.md', sha256: sha(readFileSync(cjkArtifact)) },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-07' },
      surface: { path: 'cjk-surface.json', sha256: cjkSurf.surface_sha256, unmatched_count: cjkSurf.unmatched_in_sources.length },
      checker: 'evals/v3-unified-cli.mjs',
      checked_at: '2026-12-07',
      blind_spots: [],
      suspects: [{
        id: 's-cjk-1',
        surface: '八成用户关注价格',
        location: { line: 2 },
        kind: 'unsourced',
        class: 'planned',
        verdict: 'accepted_with_caveat',
        decided_by: 'human',
        note: '人工确认作为内部经验估计保留并标注边界',
      }],
    }, null, 2));
    const cjkGateOk = await runScript(FACT_CHECK, ['gate', cjkReconciledAudit]);
    if (
      cjkGateFail.code !== 0
      && cjkGateFail.out?.errors?.some((e) => e.code === 'unmatched_number_unaccounted')
      && cjkGateOk.code === 0
    ) {
      ok('中文成数（八成）未交待时 gate 强制拦下，按行与字面交待后放行');
    } else {
      bad(`中文成数 gate 异常：failCode=${cjkGateFail.code}(${JSON.stringify(cjkGateFail.out?.errors)}) okCode=${cjkGateOk.code}(${JSON.stringify(cjkGateOk.out?.errors)})`);
    }

    // 4c. Hard retirement of fact-audit/1.0.0 in audit and gate
    const v10AuditPath = join(work, 'legacy-v10.json');
    writeFileSync(v10AuditPath, JSON.stringify({
      contract_version: 'fact-audit/1.0.0',
      artifact: { path: 'cjk-only.md', sha256: sha(readFileSync(cjkArtifact)) },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-07' },
      checker: 'legacy',
      checked_at: '2026-12-07',
      blind_spots: [],
      suspects: [],
    }, null, 2));
    const v10AuditRes = await runScript(FACT_CHECK, ['audit', v10AuditPath]);
    const v10GateRes = await runScript(FACT_CHECK, ['gate', v10AuditPath]);
    if (
      v10AuditRes.code !== 0 && v10AuditRes.out?.errors?.some((e) => e.code === 'retired_fact_audit_contract')
      && v10GateRes.code !== 0 && v10GateRes.out?.errors?.some((e) => e.code === 'retired_fact_audit_contract')
    ) {
      ok('fact-audit/1.0.0 彻底退役：audit 与 gate 均硬拒并返回 retired_fact_audit_contract');
    } else {
      bad(`fact-audit/1.0.0 未彻底拒收：audit=${v10AuditRes.code}(${JSON.stringify(v10AuditRes.out?.errors)}) gate=${v10GateRes.code}`);
    }

    // 4d. audit & gate MUST call validateSourceIndexDoc() and reject empty sources, missing provenance, missing blind_spots, bad index_sha256
    const cleanArtifact = join(work, 'clean.md');
    writeFileSync(cleanArtifact, '2024 年销量 1020 台。\n', 'utf8');
    const cleanSurfPath = join(work, 'clean-surface.json');
    const cleanSurf = (await runScript(FACT_CHECK, ['surface', cleanArtifact, '--source-index', idxPath, '--out', cleanSurfPath])).out;

    const makeBadIdxGate = async (name, badSrcDoc, auditIdxSha = null) => {
      const badIdxPath = join(work, `${name}-idx.json`);
      writeFileSync(badIdxPath, JSON.stringify(badSrcDoc, null, 2));
      const badAuditPath = join(work, `${name}-audit.json`);
      writeFileSync(badAuditPath, JSON.stringify({
        contract_version: 'fact-audit/1.1.0',
        artifact: { path: 'clean.md', sha256: sha(readFileSync(cleanArtifact)) },
        source_index: { path: `${name}-idx.json`, index_sha256: auditIdxSha ?? badSrcDoc.index_sha256 ?? 'a'.repeat(64), read_at: '2026-12-07' },
        surface: { path: 'clean-surface.json', sha256: cleanSurf.surface_sha256, unmatched_count: 0 },
        checker: 'evals',
        checked_at: '2026-12-07',
        blind_spots: [],
        suspects: [],
      }, null, 2));
      return {
        audit: await runScript(FACT_CHECK, ['audit', badAuditPath]),
        gate: await runScript(FACT_CHECK, ['gate', badAuditPath]),
      };
    };

    const emptyIdx = { contract_version: 'source-index/3.0.0', source_root: 'raw', index_sha256: null, sources: [], blind_spots: [] };
    const { computeIndexSha256 } = await import('../scripts/lib/json-hash.mjs');
    emptyIdx.index_sha256 = computeIndexSha256(emptyIdx);
    const rEmpty = await makeBadIdxGate('empty-sources', emptyIdx, emptyIdx.index_sha256);

    const noProvIdx = JSON.parse(JSON.stringify(idxDoc));
    delete noProvIdx.sources[0].provenance;
    noProvIdx.index_sha256 = computeIndexSha256(noProvIdx);
    const rNoProv = await makeBadIdxGate('missing-prov', noProvIdx, noProvIdx.index_sha256);

    const noBsIdx = JSON.parse(JSON.stringify(idxDoc));
    noBsIdx.sources[0].coverage = { status: 'partial', read_scope: '前3页', reason: '节选', impact_if_incomplete: '缺后半段', counts: null };
    noBsIdx.blind_spots = [];
    noBsIdx.index_sha256 = computeIndexSha256(noBsIdx);
    const rNoBs = await makeBadIdxGate('missing-bs', noBsIdx, noBsIdx.index_sha256);

    const v20NoProvIdx = JSON.parse(JSON.stringify(idxDoc));
    v20NoProvIdx.contract_version = 'source-index/2.0.0';
    delete v20NoProvIdx.sources[0].provenance;
    v20NoProvIdx.index_sha256 = computeIndexSha256(v20NoProvIdx);
    const rV20NoProv = await makeBadIdxGate('v20-missing-prov', v20NoProvIdx, v20NoProvIdx.index_sha256);

    if (
      rEmpty.gate.code !== 0 && rEmpty.audit.code !== 0
      && rEmpty.gate.out?.errors?.some((e) => e.code === 'source_index_invalid')
      && rNoProv.gate.code !== 0 && rNoProv.audit.code !== 0
      && rNoProv.gate.out?.errors?.some((e) => e.code === 'source_index_invalid')
      && rNoBs.gate.code !== 0 && rNoBs.audit.code !== 0
      && rNoBs.gate.out?.errors?.some((e) => e.code === 'source_index_invalid')
      && rV20NoProv.gate.code !== 0
      && rV20NoProv.gate.out?.errors?.some((e) => e.code === 'source_index_invalid')
    ) {
      ok('audit 与 gate 内部调用 validateSourceIndexDoc() 拦截空来源、缺 provenance（含 2.0.0 绕过）与缺 blind_spots 的脏台账');
    } else {
      bad(`脏台账未在 audit/gate 被拦截：empty=${rEmpty.gate.code}/${rEmpty.audit.code} noProv=${rNoProv.gate.code}/${rNoProv.audit.code} noBs=${rNoBs.gate.code}/${rNoBs.audit.code} v20=${rV20NoProv.gate.code}`);
    }

    // 4e. Pure raw-byte SHA-256 standardization (no legacy <!-- b:... --> stripping divergence)
    const pureFile = join(work, 'pure-hash.md');
    const pureText = '2024 年销量 1020 台。\n';
    const anchoredText = '2024 年销量 1020 台。 <!-- b:a1b2c3 -->\n';
    writeFileSync(pureFile, pureText, 'utf8');
    const pureSurfPath = join(work, 'pure-hash-surface.json');
    const pureSurf = (await runScript(FACT_CHECK, ['surface', pureFile, '--source-index', idxPath, '--out', pureSurfPath])).out;
    const pureAuditPath = join(work, 'pure-hash-audit.json');
    writeFileSync(pureAuditPath, JSON.stringify({
      contract_version: 'fact-audit/1.1.0',
      artifact: { path: 'pure-hash.md', sha256: sha(Buffer.from(pureText, 'utf8')) },
      source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-07' },
      surface: { path: 'pure-hash-surface.json', sha256: pureSurf.surface_sha256, unmatched_count: 0 },
      checker: 'evals',
      checked_at: '2026-12-07',
      blind_spots: [],
      suspects: [],
    }, null, 2));
    const gatePureOk = await runScript(FACT_CHECK, ['gate', pureAuditPath]);
    writeFileSync(pureFile, anchoredText, 'utf8');
    const gateMutatedBytes = await runScript(FACT_CHECK, ['gate', pureAuditPath]);
    if (
      pureSurf.artifact.sha256 === sha(Buffer.from(pureText, 'utf8'))
      && gatePureOk.code === 0
      && gateMutatedBytes.code !== 0
      && gateMutatedBytes.out?.errors?.some((e) => e.code === 'artifact_changed')
    ) {
      ok('文档指纹统一为标准原始字节 SHA-256（与 planners-board 口径 100% 一致，退役历史锚点剥离分歧）');
    } else {
      bad(`标准字节哈希口径异常：pureOk=${gatePureOk.code} mutated=${gateMutatedBytes.code}(${JSON.stringify(gateMutatedBytes.out?.errors)})`);
    }

    // 4e-2. Stale surface.json ledger hash hole: downgrading a source to summary & restamping source-index without re-running surface MUST fail audit & gate with surface_source_index_mismatch
    {
      const staleWork = join(work, 'stale-surface-hole');
      mkdirSync(join(staleWork, 'raw'), { recursive: true });
      writeFileSync(join(staleWork, 'raw', 'sec.md'), '二手报告称用户规模 4321 万人。\n', 'utf8');
      const staleIdxPath = join(staleWork, 'source-index.json');
      await runScript(FACT_CHECK, ['ledger', 'init', staleIdxPath, '--source-root', 'raw']);
      await runScript(FACT_CHECK, [
        'ledger', 'register', staleIdxPath, '--id', 'src-sec', '--path', 'sec.md',
        '--kind', 'document', '--role', '行业报告', '--provenance', 'source', '--stamp',
      ]);
      const staleArt = join(staleWork, 'claim.md');
      writeFileSync(staleArt, '该品类用户规模达 4321 万人。\n', 'utf8');
      const staleSurfPath = join(staleWork, 'surface.json');
      const surfV1 = await runScript(FACT_CHECK, ['surface', staleArt, '--source-index', staleIdxPath, '--out', staleSurfPath]);

      // Now downgrade src-sec to unverified_summary and restamp source-index.json WITHOUT re-running surface
      await runScript(FACT_CHECK, [
        'ledger', 'register', staleIdxPath, '--id', 'src-sec', '--path', 'sec.md',
        '--kind', 'document', '--role', '无原件摘要线索', '--provenance', 'unverified_summary', '--stamp',
      ]);
      const newIdxDoc = JSON.parse(readFileSync(staleIdxPath, 'utf8'));
      const staleAuditPath = join(staleWork, 'fact-audit.json');
      writeFileSync(staleAuditPath, JSON.stringify({
        contract_version: 'fact-audit/1.1.0',
        artifact: { path: 'claim.md', sha256: sha(readFileSync(staleArt)) },
        source_index: { path: 'source-index.json', index_sha256: newIdxDoc.index_sha256, read_at: '2026-12-07' },
        surface: { path: 'surface.json', sha256: surfV1.out.surface_sha256, unmatched_count: 0 },
        checker: 'evals',
        checked_at: '2026-12-07',
        blind_spots: [],
        suspects: [],
      }, null, 2));
      const staleAuditRes = await runScript(FACT_CHECK, ['audit', staleAuditPath]);
      const staleGateRes = await runScript(FACT_CHECK, ['gate', staleAuditPath]);

      // Also verify unstamped surface.json (source_index.index_sha256 === null) fails when audit/disk ledger is stamped
      const unstampedSurfPath = join(staleWork, 'unstamped-surface.json');
      const unstampedIdxDoc = { ...newIdxDoc, index_sha256: null };
      const unstampedIdxPath = join(staleWork, 'unstamped-idx.json');
      writeFileSync(unstampedIdxPath, JSON.stringify(unstampedIdxDoc, null, 2));
      const surfUnstamped = await runScript(FACT_CHECK, ['surface', staleArt, '--source-index', unstampedIdxPath, '--out', unstampedSurfPath]);
      const unstampedAuditPath = join(staleWork, 'unstamped-audit.json');
      writeFileSync(unstampedAuditPath, JSON.stringify({
        contract_version: 'fact-audit/1.1.0',
        artifact: { path: 'claim.md', sha256: sha(readFileSync(staleArt)) },
        source_index: { path: 'source-index.json', index_sha256: newIdxDoc.index_sha256, read_at: '2026-12-07' },
        surface: { path: 'unstamped-surface.json', sha256: surfUnstamped.out.surface_sha256, unmatched_count: surfUnstamped.out.unmatched_in_sources.length },
        checker: 'evals',
        checked_at: '2026-12-07',
        blind_spots: [],
        suspects: [],
      }, null, 2));
      const unstampedGateRes = await runScript(FACT_CHECK, ['gate', unstampedAuditPath]);

      if (
        staleAuditRes.code !== 0 && staleAuditRes.out?.errors?.some((e) => e.code === 'surface_source_index_mismatch')
        && staleGateRes.code !== 0 && staleGateRes.out?.errors?.some((e) => e.code === 'surface_source_index_mismatch')
        && unstampedGateRes.code !== 0 && unstampedGateRes.out?.errors?.some((e) => e.code === 'surface_source_index_mismatch')
      ) {
        ok('过期或未盖章预扫清单 surface.json 在 audit 与 gate 均被硬拦 → surface_source_index_mismatch');
      } else {
        bad(`过期 surface.json 漏洞未封堵：audit=${staleAuditRes.code}(${JSON.stringify(staleAuditRes.out?.errors)}) gate=${staleGateRes.code}(${JSON.stringify(staleGateRes.out?.errors)}) unstamped=${unstampedGateRes.code}(${JSON.stringify(unstampedGateRes.out?.errors)})`);
      }
    }

    // 4f. Expand–Contract final contraction: the 4 retired dispersed shim scripts are deleted,
    //     while internal library exports remain cleanly available in scripts/lib/source-index-core.mjs
    const retiredShims = [
      'source-index.mjs',
      'validate-source-index.mjs',
      'enumerate-surface.mjs',
      'validate-fact-audit.mjs',
    ].map((name) => join(ROOT, 'scripts', name));
    const leftoverShims = retiredShims.filter((p) => existsSync(p));
    const { validateSourceIndexDoc } = await import('../scripts/lib/source-index-core.mjs');
    const exportedVal = await validateSourceIndexDoc(idxDoc, work, { strictFiles: true });
    if (leftoverShims.length === 0 && exportedVal.valid === true) {
      ok('Expand–Contract 收缩完成：4 个旧分散转发脚本已彻底删除，validateSourceIndexDoc 由 scripts/lib/source-index-core.mjs 统一提供');
    } else {
      bad(`收缩检查失败：leftoverShims=${JSON.stringify(leftoverShims)} exp=${exportedVal?.valid}`);
    }
  }

  rmSync(rootDir, { recursive: true, force: true });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  let failed = 0;
  let assertions = 0;
  const ok = (m) => { assertions += 1; console.log(`  ✓ ${m}`); };
  const bad = (m) => { failed += 1; assertions += 1; console.log(`  ✗ ${m}`); };
  await runV3UnifiedCliEvals({ ok, bad });
  console.log(failed ? `\n${assertions} 条断言，${failed} 条失败` : `\n全部通过（${assertions} 条断言）`);
  process.exit(failed ? 1 : 0);
}
