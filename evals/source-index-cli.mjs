import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLedger } from '../scripts/api.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const FACT_CHECK = join(ROOT, 'scripts', 'fact-check.mjs');
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

async function runCli(args, { input, cwd } = {}) {
  const r = await runLedger(args, {
    ...(input !== undefined ? { stdin: input } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  });
  return { code: r.status, out: r.json, stdout: r.stdout, stderr: r.stderr };
}

function runScriptAsync(script, args) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      let parsed = null;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        /* non-JSON */
      }
      resolvePromise({ code, out: parsed, stdout, stderr });
    });
  });
}

export async function runSourceIndexCliEvals({ ok, bad }) {
  const rootDir = mkdtempSync(join(tmpdir(), 'srcidx-cli-'));
  console.log('\n=== source-index/4.0.0 精简 CLI 写入器 · TDD 回归 ===');

  // Slice H0: --help, subcommand --help, and retirement of register-batch & stamp
  {
    const topHelp = await runCli(['--help']);
    const regHelp = await runCli(['register', '--help']);
    const remHelp = await runCli(['remove', '--help']);
    const retBatch = await runCli(['register-batch', 'source-index.json']);
    const retStamp = await runCli(['stamp', 'source-index.json']);
    if (
      topHelp.code === 0
      && topHelp.stdout.includes('remove')
      && !topHelp.stdout.includes('register-batch')
      && regHelp.code === 0
      && regHelp.stdout.includes('--json-stdin')
      && remHelp.code === 0
      && remHelp.stdout.includes('--id')
      && retBatch.code === 2
      && retBatch.stderr.includes('--json')
      && retStamp.code === 2
      && retStamp.stderr.includes('validate')
    ) {
      ok('ledger --help 暴露精简子命令群，已退役 register-batch / stamp 立即返回退出码 2 并给出迁移指引');
    } else {
      bad(`ledger --help / 退役检查异常：top=${topHelp.code} reg=${regHelp.code} rem=${remHelp.code} batch=${retBatch.code}(${retBatch.stderr}) stamp=${retStamp.code}(${retStamp.stderr})`);
    }
  }

  // Slice A: init emits source-index/4.0.0
  {
    const idxPath = join(rootDir, 'nested', 'source-index.json');
    const badInit = await runCli(['init', idxPath]);
    if (badInit.code !== 0) ok('init 缺 --source-root 时拒绝执行');
    else bad('init 缺 --source-root 居然成功');

    const res = await runCli(['init', idxPath, '--source-root', '../raw']);
    const doc = existsSync(idxPath) ? JSON.parse(readFileSync(idxPath, 'utf8')) : null;
    if (
      res.code === 0
      && doc?.contract_version === 'source-index/4.0.0'
      && doc?.source_root === '../raw'
      && doc?.index_sha256 === null
      && Array.isArray(doc?.sources)
      && doc.sources.length === 0
      && Array.isArray(doc?.blind_spots)
    ) {
      ok('init 自动建父目录并写出 source-index/4.0.0 骨架');
    } else {
      bad(`init 产出异常：code=${res.code} stderr=${res.stderr} doc=${JSON.stringify(doc)}`);
    }
  }

  // Slice B: slim flat-flag register + retired flat flags rejection
  {
    const work = join(rootDir, 'slice-b');
    mkdirSync(join(work, 'raw'), { recursive: true });
    const rawFile = join(work, 'raw', 'survey.md');
    const rawBytes = Buffer.from('# 调研\n\n样本 120 人。\n');
    writeFileSync(rawFile, rawBytes);
    const idxPath = join(work, 'source-index.json');
    await runCli(['init', idxPath, '--source-root', 'raw']);

    const noProv = await runCli(['register', idxPath, '--id', 'src-1', '--path', 'survey.md']);
    const afterNoProv = JSON.parse(readFileSync(idxPath, 'utf8'));
    if (noProv.code !== 0 && afterNoProv.sources.length === 0) {
      ok('register 缺 --provenance 时拒绝并绝不静默伪造 source');
    } else {
      bad(`register 缺 --provenance 行为异常：code=${noProv.code} sources=${afterNoProv.sources.length}`);
    }

    const badProv = await runCli(['register', idxPath, '--id', 'src-1', '--path', 'survey.md', '--provenance', 'official']);
    const legacyProv = await runCli(['register', idxPath, '--id', 'src-1', '--path', 'survey.md', '--provenance', 'primary']);
    if (badProv.code !== 0 && legacyProv.code !== 0) ok('register 拒绝非法与旧版 provenance 枚举值');
    else bad(`register 未拦非法 provenance：bad=${badProv.code} legacy=${legacyProv.code}`);

    // Retired flat flags must all fail with exit code 2
    const retiredFlagChecks = [
      ['--kind', 'document'],
      ['--role', '主调研'],
      ['--mode', 'source_file'],
      ['--notes', '备注'],
      ['--replace-ids', '["src-old"]'],
    ];
    const unblockedFlags = [];
    for (const extra of retiredFlagChecks) {
      const r = await runCli(['register', idxPath, '--id', 'src-1', '--path', 'survey.md', '--provenance', 'source', ...extra]);
      if (r.code !== 2) unblockedFlags.push({ flag: extra[0], code: r.code });
    }
    if (unblockedFlags.length === 0) {
      ok('已退役平铺参数（--kind / --role / --mode / --notes / --replace-ids）均以退出码 2 拒收');
    } else {
      bad(`部分退役平铺参数未拦截：${JSON.stringify(unblockedFlags)}`);
    }

    const goodReg = await runCli([
      'register', idxPath, '--id', 'src-1', '--path', 'survey.md', '--provenance', 'source', '--stamp',
    ]);
    const afterGood = JSON.parse(readFileSync(idxPath, 'utf8'));
    const entry = afterGood.sources[0];
    if (
      goodReg.code === 0
      && entry?.source_id === 'src-1'
      && entry?.provenance === 'source'
      && entry?.origin?.sha256 === sha(rawBytes)
      && entry?.origin?.bytes === rawBytes.length
      && entry?.audit_layer?.mode === 'source_file'
      && entry?.kind === undefined
      && entry?.role === undefined
      && typeof afterGood.index_sha256 === 'string'
      && /^[a-f0-9]{64}$/.test(afterGood.index_sha256)
    ) {
      ok('精简平铺 register 计算 origin.sha256/bytes、输出薄内核条目并自动 --stamp');
    } else {
      bad(`register 正常登记异常：code=${goodReg.code} stderr=${goodReg.stderr} entry=${JSON.stringify(entry)}`);
    }
  }

  // Slice C: register unread skips file read completely
  {
    const work = join(rootDir, 'slice-c');
    mkdirSync(work, { recursive: true });
    const idxPath = join(work, 'source-index.json');
    await runCli(['init', idxPath, '--source-root', 'raw']);

    const unreadMissingReason = await runCli([
      'register', idxPath, '--id', 'src-video', '--path', 'huge-unfetched.mp4',
      '--coverage', 'unread', '--impact', '缺口风险',
    ]);
    if (unreadMissingReason.code !== 0) ok('register unread 缺 --reason 时拒绝');
    else bad('register unread 缺 --reason 未被拦');

    const unreadOk = await runCli([
      'register', idxPath, '--id', 'src-video', '--path', 'huge-unfetched.mp4',
      '--coverage', 'unread', '--reason', '5GB 视频暂未转写',
      '--impact', '访谈原文细节不可核验', '--stamp',
    ]);
    const doc = JSON.parse(readFileSync(idxPath, 'utf8'));
    const entry = doc.sources[0];
    if (
      unreadOk.code === 0
      && entry?.origin?.sha256 === null
      && entry?.origin?.bytes === undefined
      && entry?.provenance === undefined
      && doc.index_sha256
    ) {
      ok('register unread 跳过读盘与哈希计算、允许缺席磁盘文件、不伪造 provenance');
    } else {
      bad(`register unread 异常：code=${unreadOk.code} stderr=${unreadOk.stderr} entry=${JSON.stringify(entry)}`);
    }
  }

  // Slice D: flat partial + canonical JSON audit_layer/meta/artifacts + validate --stamp
  {
    const work = join(rootDir, 'slice-d');
    mkdirSync(join(work, 'raw'), { recursive: true });
    mkdirSync(join(work, 'audit'), { recursive: true });
    const pdfPlaceholder = Buffer.from('%PDF-mock');
    const txtCompanion = Buffer.from('=== PAGE 1 ===\n销售额 880 万。\n');
    const tblBytes = Buffer.from('{"row":1,"amount":880}\n');
    writeFileSync(join(work, 'raw', 'deck.pdf'), pdfPlaceholder);
    writeFileSync(join(work, 'raw', 'data.csv'), Buffer.from('amount\n880\n'));
    writeFileSync(join(work, 'audit', 'deck.txt'), txtCompanion);
    writeFileSync(join(work, 'audit', 'norm.jsonl'), tblBytes);

    const idxPath = join(work, 'source-index.json');
    await runCli(['init', idxPath, '--source-root', 'raw']);

    // Flat partial without gap-scope/reason/impact fails immediately (even without --stamp)
    const partialMissingGap = await runCli([
      'register', idxPath, '--id', 'src-pdf', '--path', 'deck.pdf', '--provenance', 'source',
      '--coverage', 'partial', '--read-scope', '仅前 5 页',
    ]);
    if (partialMissingGap.code !== 0 && partialMissingGap.stderr.includes('--gap-scope')) {
      ok('register partial 缺 --gap-scope/--reason/--impact 时无条件立即拒收');
    } else {
      bad(`register partial 无条件校验异常：code=${partialMissingGap.code} stderr=${partialMissingGap.stderr}`);
    }

    // Canonical single-object JSON registration with audit_companion + partial + meta + blind_spot
    const regPartial = await runCli(
      ['register', idxPath, '--json-stdin'],
      {
        input: JSON.stringify({
          source_id: 'src-pdf',
          origin: { path: 'deck.pdf' },
          provenance: 'source',
          coverage: {
            status: 'partial',
            read_scope: '仅前 5 页',
            reason: '附录扫描模糊',
            impact_if_incomplete: '区域分拆不可核对',
          },
          audit_layer: {
            mode: 'audit_companion',
            path: 'audit/deck.txt',
            method: 'pdftotext-layout',
            anchor_marks: '=== PAGE n ===',
          },
          meta: { kind: 'document', role: '行业报告', counts: { pages: 5 } },
          blind_spot: {
            gap_scope: '第 6-20 页',
            reason: '附录扫描模糊',
            impact: '区域分拆不可核对',
          },
        }),
      },
    );
    if (regPartial.code === 0) ok('register --json-stdin 单条规范对象（含 audit_companion / partial / meta / blind_spot）登记成功');
    else bad(`register --json-stdin 单条失败：${regPartial.stderr} ${regPartial.stdout}`);

    const badBs = await runCli(['blind-spot', idxPath, '--source-id', 'src-missing', '--gap-scope', 'a', '--reason', 'b', '--impact', 'c']);
    if (badBs.code !== 0 && badBs.stderr.includes('不存在')) ok('blind-spot 指向不存在 source-id 时拒绝');
    else bad(`blind-spot 指向不存在 source-id 未按预期拦下：${badBs.stderr}`);

    const okBs = await runCli([
      'blind-spot', idxPath, '--source-id', 'src-pdf',
      '--gap-scope', '第 6-20 页', '--reason', '附录扫描模糊（已复核）', '--impact', '区域分拆不可核对', '--stamp',
    ]);
    const docAfterBs = JSON.parse(readFileSync(idxPath, 'utf8'));
    if (
      okBs.code === 0
      && docAfterBs.blind_spots.length === 1
      && docAfterBs.blind_spots[0].reason === '附录扫描模糊（已复核）'
      && docAfterBs.sources[0].audit_layer.sha256 === sha(txtCompanion)
      && docAfterBs.sources[0].audit_layer.derived_from_sha256 === sha(pdfPlaceholder)
      && docAfterBs.sources[0].meta.counts.pages === 5
      && docAfterBs.index_sha256
    ) {
      ok('blind-spot 更新同源盲区并 --stamp 成功，audit_companion 哈希绑定与 meta 透传准确');
    } else {
      bad(`blind-spot + stamp 异常：code=${okBs.code} stderr=${okBs.stderr} stdout=${okBs.stdout}`);
    }

    // Register normalized_table without --stamp clears old index_sha256; validate --stamp re-stamps
    const snap = sha(Buffer.from('plan-snapshot'));
    const regTbl = await runCli(
      ['register', idxPath, '--json-stdin'],
      {
        input: JSON.stringify({
          source_id: 'src-tbl',
          origin: { path: 'data.csv' },
          provenance: 'source',
          audit_layer: {
            mode: 'normalized_table',
            path: 'audit/norm.jsonl',
            method: 'csv-normalize',
            snapshot_sha256: snap,
          },
          meta: { kind: 'workbook', role: '规范化观察表' },
        }),
      },
    );
    const docBeforeStamp = JSON.parse(readFileSync(idxPath, 'utf8'));
    if (regTbl.code === 0 && docBeforeStamp.index_sha256 === null) ok('register 更新后清空旧 index_sha256');
    else bad(`register 更新未清 index_sha256：code=${regTbl.code} stderr=${regTbl.stderr}`);

    const stamped = await runCli(['validate', idxPath, '--stamp']);
    const docAfterStamp = JSON.parse(readFileSync(idxPath, 'utf8'));
    if (stamped.code === 0 && /^[a-f0-9]{64}$/.test(docAfterStamp.index_sha256 || '')) {
      ok('validate --stamp 校验通过并写出 canonical index_sha256');
    } else {
      bad(`validate --stamp 失败：code=${stamped.code} stderr=${stamped.stderr} stdout=${stamped.stdout}`);
    }

    const validated = await runCli(['validate', idxPath, '--strict-files']);
    if (validated.code === 0 && validated.out?.valid === true && validated.out?.checked?.sources === 2) {
      ok('validate 子命令透传 --strict-files 并产出标准校验 JSON');
    } else {
      bad(`validate 子命令异常：code=${validated.code} stdout=${validated.stdout} stderr=${validated.stderr}`);
    }

    // Flat one-shot partial + explicit read-scope + gap-scope + reason + impact + stamp, and invalid validate --stamp refuses to write
    const oneShotIdx = join(work, 'oneshot-index.json');
    await runCli(['init', oneShotIdx, '--source-root', 'raw']);
    const oneShot = await runCli([
      'register', oneShotIdx, '--id', 'src-one', '--path', 'data.csv', '--provenance', 'source',
      '--coverage', 'partial', '--read-scope', '前 100 行', '--gap-scope', '第 101 行起长尾记录',
      '--reason', '文件过大', '--impact', '长尾样本缺失', '--stamp',
    ]);
    const oneShotDoc = JSON.parse(readFileSync(oneShotIdx, 'utf8'));
    if (
      oneShot.code === 0
      && oneShotDoc.blind_spots.length === 1
      && oneShotDoc.blind_spots[0].gap_scope === '第 101 行起长尾记录'
      && oneShotDoc.sources[0].coverage.read_scope === '前 100 行'
      && oneShotDoc.index_sha256
    ) {
      ok('平铺 register partial 同时传入 read-scope/gap-scope/reason/impact/--stamp 一步生成盲区并盖章');
    } else {
      bad(`oneShot partial 异常：code=${oneShot.code} stderr=${oneShot.stderr} stdout=${oneShot.stdout}`);
    }

    const brokenIdx = join(work, 'broken-index.json');
    writeFileSync(brokenIdx, JSON.stringify({ ...oneShotDoc, index_sha256: null, blind_spots: [] }, null, 2));
    const badStamp = await runCli(['validate', brokenIdx, '--stamp']);
    const brokenAfter = JSON.parse(readFileSync(brokenIdx, 'utf8'));
    if (badStamp.code !== 0 && brokenAfter.index_sha256 === null) {
      ok('validate --stamp 遇到不合规索引时拒绝写入 index_sha256 并返回非零');
    } else {
      bad(`validate --stamp 对不合规索引异常：code=${badStamp.code} sha=${brokenAfter.index_sha256}`);
    }
  }

  // Slice E: Canonical --json <file> / --json-stdin batch array, dialect rejection, preservation, ledger remove & replaces[]
  {
    const work = join(rootDir, 'slice-e-canonical-json-and-remove');
    mkdirSync(join(work, 'raw'), { recursive: true });
    mkdirSync(join(work, 'audit'), { recursive: true });
    writeFileSync(join(work, 'raw', 'a.md'), '# A\n\n数值 10。\n', 'utf8');
    writeFileSync(join(work, 'raw', 'b.md'), '# B\n\n数值 20。\n', 'utf8');
    writeFileSync(join(work, 'raw', 'c.pdf'), '%PDF-batch', 'utf8');
    writeFileSync(join(work, 'audit', 'c.txt'), '=== PAGE 1 ===\n数值 30。\n', 'utf8');
    writeFileSync(join(work, 'audit', 'extra.log'), 'log line 1\n', 'utf8');
    writeFileSync(join(work, 'audit', 'blank.log'), '   \n', 'utf8');
    writeFileSync(join(work, 'results.json'), '{"total": 30}\n', 'utf8');

    const idxPath = join(work, 'source-index.json');
    await runCli(['init', idxPath, '--source-root', 'raw']);

    // 1. Canonical --json <file> array with 4 mixed entries + auto-stamping artifacts[].sha256
    const batchItems = [
      {
        source_id: 'src-a',
        origin: { path: 'a.md' },
        provenance: 'source',
        meta: { kind: 'document', role: '基础材料 A', notes: '--starts-with-double-dash' },
      },
      {
        source_id: 'src-b',
        origin: { path: 'b.md' },
        provenance: 'source',
        coverage: { status: 'partial', read_scope: '前两章', reason: '第三章未整理', impact_if_incomplete: '缺失第三章口径' },
        meta: { kind: 'document', role: '抽样材料 B' },
        blind_spot: { gap_scope: '第三章未整理', reason: '第三章未整理', impact: '缺失第三章口径' },
      },
      {
        source_id: 'src-c',
        origin: { path: 'c.pdf' },
        provenance: 'source',
        audit_layer: {
          mode: 'audit_companion',
          path: 'audit/c.txt',
          method: 'pdftotext-layout',
          anchor_marks: '=== PAGE n ===',
          artifacts: [{ path: 'audit/extra.log', non_empty: true, role: 'extract_log' }],
        },
        meta: { kind: 'document', role: 'PDF 报告' },
      },
      {
        source_id: 'src-d-unread',
        origin: { path: 'missing-video.mp4' },
        coverage: { status: 'unread', reason: '视频暂未转写', impact_if_incomplete: '口述细节未核对' },
        meta: { kind: 'media' },
      },
    ];
    const batchFile = join(work, 'batch.json');
    writeFileSync(batchFile, JSON.stringify(batchItems, null, 2), 'utf8');

    const batchFileRes = await runCli(['register', idxPath, `--json=${batchFile}`, '--stamp', '--strict-files']);
    const afterFileBatch = JSON.parse(readFileSync(idxPath, 'utf8'));
    const valFileBatch = await runCli(['validate', idxPath, '--strict-files']);
    const srcC = afterFileBatch.sources.find((s) => s.source_id === 'src-c');
    if (
      batchFileRes.code === 0
      && batchFileRes.out?.command === 'register'
      && batchFileRes.out?.count === 4
      && afterFileBatch.sources.length === 4
      && afterFileBatch.sources.find((s) => s.source_id === 'src-a')?.meta?.notes === '--starts-with-double-dash'
      && srcC?.audit_layer?.artifacts?.[0]?.sha256 === sha(readFileSync(join(work, 'audit', 'extra.log')))
      && srcC?.audit_layer?.artifacts?.[0]?.non_empty === true
      && afterFileBatch.blind_spots.length === 1
      && /^[a-f0-9]{64}$/.test(afterFileBatch.index_sha256 || '')
      && valFileBatch.code === 0
    ) {
      ok('register --json <file> 一次性原子写入多条规范 4.0.0 对象并自动补齐 artifacts[].sha256 与盖章');
    } else {
      bad(`register --json <file> 失败：code=${batchFileRes.code} stdout=${batchFileRes.stdout} stderr=${batchFileRes.stderr}`);
    }

    // 2. Reject legacy 4-dialect alias keys & mixing flags cleanly without mutating disk
    const snapshotRaw = readFileSync(idxPath, 'utf8');
    const dialectCases = [
      ['旧扁平 id/path/role', { id: 'src-leg1', path: 'a.md', kind: 'document', role: '旧', provenance: 'source' }],
      ['旧字符串 coverage', { source_id: 'src-leg2', origin: { path: 'a.md' }, provenance: 'source', coverage: 'partial' }],
      ['旧 analysis_artifacts', { source_id: 'src-leg3', origin: { path: 'a.md' }, provenance: 'source', audit_layer: { mode: 'source_file', analysis_artifacts: [{ path: 'audit/extra.log' }] } }],
      ['旧字符串 artifacts 元素', { source_id: 'src-leg4', origin: { path: 'a.md' }, provenance: 'source', audit_layer: { mode: 'source_file', artifacts: ['audit/extra.log'] } }],
      ['旧 blind_spot.scope', { source_id: 'src-leg5', origin: { path: 'a.md' }, provenance: 'source', blind_spot: { scope: '附录', reason: '未读', impact: '缺口' } }],
      ['旧 origin.url', { source_id: 'src-leg6', origin: { path: 'a.md', url: 'https://example.org' }, provenance: 'source' }],
      ['non_empty=true 空文件', { source_id: 'src-blank-art', origin: { path: 'a.md' }, provenance: 'source', audit_layer: { mode: 'source_file', artifacts: [{ path: 'audit/blank.log', non_empty: true }] } }],
      ['关联产物目录逃逸', { source_id: 'src-esc-art', origin: { path: 'a.md' }, provenance: 'source', audit_layer: { mode: 'source_file', artifacts: [{ path: '../outside.txt' }] } }],
    ];
    const failedDialectRejects = [];
    for (const [label, payload] of dialectCases) {
      const r = await runCli(['register', idxPath, '--json-stdin'], { input: JSON.stringify(payload) });
      if (r.code === 0) failedDialectRejects.push(label);
    }
    const mixedFlagRes = await runCli(['register', idxPath, '--id', 'src-mix', '--json', batchFile]);
    const bothJsonRes = await runCli(['register', idxPath, '--json', batchFile, '--json-stdin'], { input: '{}' });
    if (
      failedDialectRejects.length === 0
      && mixedFlagRes.code === 2
      && bothJsonRes.code === 2
      && readFileSync(idxPath, 'utf8') === snapshotRaw
    ) {
      ok('register --json/--json-stdin 严格拒收全部旧四方言别名键、非法关联产物及冲突选项，且绝不污染台账');
    } else {
      bad(`规范 JSON 校验漏检：unrejected=${JSON.stringify(failedDialectRejects)} mix=${mixedFlagRes.code} both=${bothJsonRes.code} unchanged=${readFileSync(idxPath, 'utf8') === snapshotRaw}`);
    }

    // 3. Partial metadata update omitting audit_layer preserves existing audit_layer & artifacts[]
    const metaUpdRes = await runCli(
      ['register', idxPath, '--json-stdin', '--stamp', '--strict-files'],
      {
        input: JSON.stringify({
          source_id: 'src-c',
          origin: { path: 'c.pdf' },
          provenance: 'source',
          meta: { kind: 'document', role: 'PDF 报告（已补充备注）', notes: '仅更新 meta' },
        }),
      },
    );
    const afterMetaUpd = JSON.parse(readFileSync(idxPath, 'utf8')).sources.find((s) => s.source_id === 'src-c');
    if (
      metaUpdRes.code === 0
      && afterMetaUpd?.meta?.notes === '仅更新 meta'
      && afterMetaUpd?.audit_layer?.mode === 'audit_companion'
      && afterMetaUpd?.audit_layer?.artifacts?.[0]?.path === 'audit/extra.log'
    ) {
      ok('规范 JSON 省略 audit_layer 更新 meta 时保留既有 audit_layer 与 artifacts[]');
    } else {
      bad(`更新 meta 未保留 audit_layer：code=${metaUpdRes.code} stderr=${metaUpdRes.stderr} entry=${JSON.stringify(afterMetaUpd)}`);
    }

    // 4. Atomicity on batch failure
    const beforeFailRaw = readFileSync(idxPath, 'utf8');
    const badBatchRes = await runCli(
      ['register', idxPath, '--json-stdin', '--stamp'],
      {
        input: JSON.stringify([
          { source_id: 'src-temp-ok', origin: { path: 'a.md' }, provenance: 'source' },
          { source_id: 'src-temp-bad', origin: { path: 'a.md' } },
        ]),
      },
    );
    if (badBatchRes.code !== 0 && readFileSync(idxPath, 'utf8') === beforeFailRaw) {
      ok('register --json-stdin 数组遇单条非法时整批原子拒绝、不写半成品');
    } else {
      bad(`register --json-stdin 原子性失败：code=${badBatchRes.code} unchanged=${readFileSync(idxPath, 'utf8') === beforeFailRaw}`);
    }

    // 5. Register verified_analysis referencing src-a, then verify ledger remove & declarative replaces[] protection!
    const regVa = await runCli(
      ['register', idxPath, '--json-stdin', '--stamp', '--strict-files'],
      {
        input: JSON.stringify({
          source_id: 'va-old',
          origin: { path: '../results.json' },
          provenance: 'verified_derived',
          audit_layer: {
            mode: 'verified_analysis',
            method: 'test-box/v4',
            artifacts: [{ path: 'results.json', role: 'analysis_results' }],
            derived_from_sources: ['src-a'],
          },
          meta: { role: '初版分析结果' },
        }),
      },
    );
    if (regVa.code !== 0) bad(`登记 va-old 失败：${regVa.stderr} ${regVa.stdout}`);

    // 5a. Attempting ledger remove on src-a while va-old references it MUST be blocked!
    const beforeBlockedRemove = readFileSync(idxPath, 'utf8');
    const blockedRemove = await runCli(['remove', idxPath, '--id', 'src-a', '--stamp']);
    const missingRemove = await runCli(['remove', idxPath, '--id', 'src-ghost']);
    if (
      blockedRemove.code !== 0
      && blockedRemove.stderr.includes('source_referenced_by_verified_analysis')
      && missingRemove.code !== 0
      && missingRemove.stderr.includes('source_id_not_found')
      && readFileSync(idxPath, 'utf8') === beforeBlockedRemove
    ) {
      ok('ledger remove 严格阻断移除仍被 verified_analysis 引用的上游 source_id 与未知 source_id');
    } else {
      bad(`ledger remove 保护异常：blocked=${blockedRemove.code}(${blockedRemove.stderr}) missing=${missingRemove.code}(${missingRemove.stderr})`);
    }

    // 5b. Attempting declarative replaces: ['src-a'] while va-old remains MUST ALSO be blocked!
    const blockedReplaces = await runCli(
      ['register', idxPath, '--json-stdin', '--stamp'],
      {
        input: JSON.stringify({
          source_id: 'src-a-v2',
          origin: { path: 'a.md' },
          provenance: 'source',
          replaces: ['src-a'],
        }),
      },
    );
    if (
      blockedReplaces.code !== 0
      && blockedReplaces.stderr.includes('source_referenced_by_verified_analysis')
      && readFileSync(idxPath, 'utf8') === beforeBlockedRemove
    ) {
      ok('声明式 replaces[] 同样阻断替换仍被剩余 verified_analysis 引用的上游 source_id');
    } else {
      bad(`replaces[] 保护异常：code=${blockedReplaces.code} stderr=${blockedReplaces.stderr}`);
    }

    // 5c. Declarative replaces: ['va-old', 'nonexistent-idempotent'] atomically swaps va-old -> va-new!
    const swapRes = await runCli(
      ['register', idxPath, '--json-stdin', '--stamp', '--strict-files'],
      {
        input: JSON.stringify({
          source_id: 'va-new',
          origin: { path: '../results.json' },
          provenance: 'verified_derived',
          audit_layer: {
            mode: 'verified_analysis',
            method: 'test-box/v4',
            artifacts: [{ path: 'results.json', role: 'analysis_results' }],
            derived_from_sources: ['src-a'],
          },
          meta: { role: '新版分析结果' },
          replaces: ['va-old', 'already-gone-id'],
        }),
      },
    );
    const docAfterSwap = JSON.parse(readFileSync(idxPath, 'utf8'));
    if (
      swapRes.code === 0
      && !docAfterSwap.sources.some((s) => s.source_id === 'va-old')
      && docAfterSwap.sources.some((s) => s.source_id === 'va-new')
      && docAfterSwap.sources.find((s) => s.source_id === 'va-new')?.replaces === undefined
      && /^[a-f0-9]{64}$/.test(docAfterSwap.index_sha256 || '')
    ) {
      ok('声明式 replaces[] 在单次文件锁内原子替换旧条目 va-old -> va-new，且不污染持久化字段');
    } else {
      bad(`replaces[] 替换失败：code=${swapRes.code} stderr=${swapRes.stderr} stdout=${swapRes.stdout}`);
    }

    // 5d. ledger remove --id src-b --id va-new --id src-a removes multiple entries (including va-new + its upstream src-a) and cleans src-b's blind_spot!
    await runCli(['blind-spot', idxPath, '--gap-scope', '全局行业缺失', '--reason', '未公开', '--impact', '仅作参考']);
    const removeMulti = await runCli(['remove', idxPath, '--id', 'src-b', '--id', 'va-new', '--id', 'src-a', '--stamp', '--strict-files']);
    const docAfterRem = JSON.parse(readFileSync(idxPath, 'utf8'));
    if (
      removeMulti.code === 0
      && removeMulti.out?.command === 'remove'
      && !docAfterRem.sources.some((s) => ['src-b', 'va-new', 'src-a'].includes(s.source_id))
      && docAfterRem.sources.some((s) => s.source_id === 'src-c')
      && !docAfterRem.blind_spots.some((b) => b.source_id === 'src-b')
      && docAfterRem.blind_spots.some((b) => b.source_id === null && b.gap_scope === '全局行业缺失')
      && /^[a-f0-9]{64}$/.test(docAfterRem.index_sha256 || '')
    ) {
      ok('ledger remove --id 支持多 ID 原子移除（含同时移除分析条目与上游）、清理专属盲区并保留全局盲区');
    } else {
      bad(`ledger remove 多 ID 异常：code=${removeMulti.code} stderr=${removeMulti.stderr} stdout=${removeMulti.stdout} doc=${JSON.stringify(docAfterRem)}`);
    }

    // 6. --flag=val & -- positional args starting with --
    const oddIdxName = '--odd-index.json';
    const oddIdx = join(work, oddIdxName);
    const oddInit = await runCli(['init', '--source-root=raw', '--', oddIdxName], { cwd: work });
    const oddReg = await runCli([
      'register',
      '--id=src-odd',
      '--path=a.md',
      '--provenance=source',
      '--coverage=partial',
      '--read-scope=--dash-read',
      '--gap-scope=--dash-gap',
      '--reason=--dash-reason',
      '--impact=--dash-impact',
      '--stamp',
      '--',
      oddIdxName,
    ], { cwd: work });
    const oddVal = await runCli(['validate', '--strict-files', '--', oddIdxName], { cwd: work });
    const oddDoc = existsSync(oddIdx) ? JSON.parse(readFileSync(oddIdx, 'utf8')) : null;
    if (
      oddInit.code === 0
      && oddReg.code === 0
      && oddVal.code === 0
      && oddDoc?.sources?.[0]?.coverage?.read_scope === '--dash-read'
      && oddDoc?.blind_spots?.[0]?.gap_scope === '--dash-gap'
      && /^[a-f0-9]{64}$/.test(oddDoc?.index_sha256 || '')
    ) {
      ok('--flag=val 与 -- 后的 -- 开头位置参数可安全解析');
    } else {
      bad(`--flag=val / -- 位置参数失败：init=${oddInit.code}(${oddInit.stderr}) reg=${oddReg.code}(${oddReg.stderr}) val=${oddVal.code}(${oddVal.stderr})`);
    }
  }

  // Slice F: Concurrent multi-process flat register + stale-PID lock recovery + lock cleanup on error
  {
    const work = join(rootDir, 'slice-f-concurrent');
    mkdirSync(join(work, 'raw'), { recursive: true });
    const count = 10;
    for (let i = 0; i < count; i += 1) {
      writeFileSync(join(work, 'raw', `src-${i}.md`), `# 来源 ${i}\n\n数值 ${100 + i}。\n`, 'utf8');
    }
    const idxPath = join(work, 'source-index.json');
    await runCli(['init', idxPath, '--source-root', 'raw']);

    const results = await Promise.all(
      Array.from({ length: count }, (_, i) => runScriptAsync(FACT_CHECK, [
        'ledger', 'register', idxPath,
        '--id', `src-${i}`,
        '--path', `src-${i}.md`,
        '--provenance', 'source',
        '--stamp',
      ])),
    );
    const allOk = results.every((r) => r.code === 0);
    let doc = null;
    try {
      doc = JSON.parse(readFileSync(idxPath, 'utf8'));
    } catch {
      doc = null;
    }
    const ids = new Set((doc?.sources || []).map((s) => s.source_id));
    const validated = await runCli(['validate', idxPath, '--strict-files']);
    const lockResidual = existsSync(`${idxPath}.lock`);
    if (
      allOk
      && doc
      && doc.sources.length === count
      && ids.size === count
      && validated?.code === 0
      && validated?.out?.valid === true
      && !lockResidual
    ) {
      ok(`多进程并发 register (${count} 路) 零丢失、零 JSON 截断且无残留锁目录`);
    } else {
      bad(`并发 register 失败：allOk=${allOk} count=${doc?.sources?.length} lockResidual=${lockResidual} valid=${validated?.out?.valid} errors=${JSON.stringify(validated?.out?.errors)} stderrs=${JSON.stringify(results.map((r) => r.stderr).filter(Boolean))}`);
    }

    // Stale-PID lock recovery (both register and ledger validate --stamp)
    const staleLockDir = `${idxPath}.lock`;
    mkdirSync(staleLockDir, { recursive: true });
    writeFileSync(join(staleLockDir, 'owner.json'), JSON.stringify({ pid: 999999, created_at: Date.now() - 60_000 }));
    writeFileSync(join(work, 'raw', 'src-stale.md'), '# 过期锁恢复\n\n值 42。\n', 'utf8');
    const staleReg = await runCli([
      'register', idxPath, '--id', 'src-stale', '--path', 'src-stale.md', '--provenance', 'source',
    ]);
    mkdirSync(staleLockDir, { recursive: true });
    writeFileSync(join(staleLockDir, 'owner.json'), JSON.stringify({ pid: 999998, created_at: Date.now() - 60_000 }));
    const staleStamp = await runScriptAsync(FACT_CHECK, ['ledger', 'validate', idxPath, '--stamp']);
    const afterStale = JSON.parse(readFileSync(idxPath, 'utf8'));
    if (
      staleReg.code === 0
      && staleStamp.code === 0
      && afterStale.sources.some((s) => s.source_id === 'src-stale')
      && /^[a-f0-9]{64}$/.test(afterStale.index_sha256 || '')
      && !existsSync(staleLockDir)
    ) {
      ok('死进程残留锁可安全抢占恢复（register 与 validate --stamp）并清理锁目录');
    } else {
      bad(`过期锁恢复失败：reg=${staleReg.code}(${staleReg.stderr}) stamp=${staleStamp.code}(${staleStamp.stderr}) lockExists=${existsSync(staleLockDir)}`);
    }

    // Failed --stamp (verified_analysis referencing unknown upstream source) must release lock
    const failStamp = await runCli(
      ['register', idxPath, '--json-stdin', '--stamp'],
      {
        input: JSON.stringify({
          source_id: 'src-bad-va',
          origin: { path: 'src-stale.md' },
          provenance: 'verified_derived',
          audit_layer: {
            mode: 'verified_analysis',
            artifacts: [{ path: 'raw/src-stale.md' }],
            derived_from_sources: ['src-nonexistent'],
          },
        }),
      },
    );
    if (failStamp.code !== 0 && !existsSync(staleLockDir)) {
      ok('register --json-stdin --stamp 校验失败时正确释放锁目录');
    } else {
      bad(`register --stamp 失败后锁状态异常：code=${failStamp.code} lockExists=${existsSync(staleLockDir)}`);
    }
  }

  // Slice H: Concurrent multi-process register --json <file> array (zero lost entries, atomic stamp)
  {
    const work = join(rootDir, 'slice-h-concurrent-json');
    mkdirSync(join(work, 'raw'), { recursive: true });
    const workers = 6;
    const perWorker = 3;
    const total = workers * perWorker;
    for (let w = 0; w < workers; w += 1) {
      const items = [];
      for (let j = 0; j < perWorker; j += 1) {
        const idx = w * perWorker + j;
        writeFileSync(join(work, 'raw', `b-${idx}.md`), `# 批量来源 ${idx}\n\n数值 ${200 + idx}。\n`, 'utf8');
        items.push({
          source_id: `batch-src-${idx}`,
          origin: { path: `b-${idx}.md` },
          provenance: 'source',
          meta: { kind: 'document', role: `并发批量 ${idx}`, notes: `--batch-note-${idx}` },
        });
      }
      writeFileSync(join(work, `batch-${w}.json`), JSON.stringify(items), 'utf8');
    }
    const idxPath = join(work, 'source-index.json');
    await runCli(['init', idxPath, '--source-root', 'raw']);

    const results = await Promise.all(
      Array.from({ length: workers }, (_, w) => runScriptAsync(FACT_CHECK, [
        'ledger', 'register', idxPath, `--json=${join(work, `batch-${w}.json`)}`, '--stamp',
      ])),
    );
    const allOk = results.every((r) => r.code === 0);
    let doc = null;
    try {
      doc = JSON.parse(readFileSync(idxPath, 'utf8'));
    } catch {
      doc = null;
    }
    const ids = new Set((doc?.sources || []).map((s) => s.source_id));
    const validated = await runCli(['validate', idxPath, '--strict-files']);
    const lockResidual = existsSync(`${idxPath}.lock`);
    if (
      allOk
      && doc
      && doc.sources.length === total
      && ids.size === total
      && /^[a-f0-9]{64}$/.test(doc.index_sha256 || '')
      && validated.code === 0
      && validated.out?.valid === true
      && !lockResidual
    ) {
      ok(`多进程并发 register --json (${workers} 路 × ${perWorker} 条 = ${total} 条) 零丢失、原子盖章且无残留锁`);
    } else {
      bad(`并发 register --json 失败：allOk=${allOk} count=${doc?.sources?.length}/${total} lockResidual=${lockResidual} valid=${validated.out?.valid} stderrs=${JSON.stringify(results.map((r) => r.stderr).filter(Boolean))}`);
    }
  }

  // stale-reclaim nonce guard: first holder's finally must NOT delete a newer active holder's lock
  {
    const { withFileLock } = await import('../scripts/lib/atomic-io.mjs');
    const lockWork = join(rootDir, 'lock-nonce');
    mkdirSync(lockWork, { recursive: true });
    const targetFile = join(lockWork, 'target.json');
    const lockDir = `${targetFile}.lock`;
    const ownerPath = join(lockDir, 'owner.json');
    const acquiredFlag = join(lockWork, 'acquired.json');
    const releaseFlag = join(lockWork, 'release.flag');
    const childScript = join(lockWork, 'holder2.mjs');
    const atomicIoUrl = new URL('../scripts/lib/atomic-io.mjs', import.meta.url).href;
    writeFileSync(childScript, `
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      import { withFileLock } from ${JSON.stringify(atomicIoUrl)};
      await withFileLock(${JSON.stringify(targetFile)}, async () => {
        writeFileSync(${JSON.stringify(acquiredFlag)}, readFileSync(${JSON.stringify(ownerPath)}, 'utf8'));
        const deadline = Date.now() + 5000;
        while (!existsSync(${JSON.stringify(releaseFlag)}) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
      });
    `, 'utf8');

    let childProc = null;
    await withFileLock(targetFile, async () => {
      writeFileSync(ownerPath, JSON.stringify({ pid: -1, created_at: Date.now() - 60_000, nonce: 'stale' }), 'utf8');
      childProc = spawn(process.execPath, [childScript], { stdio: 'ignore' });
      const deadline = Date.now() + 5000;
      while (!existsSync(acquiredFlag) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
    });

    const lockStillPresent = existsSync(lockDir) && existsSync(ownerPath);
    const activeOwner = lockStillPresent ? JSON.parse(readFileSync(ownerPath, 'utf8')) : null;
    const expectedOwner = existsSync(acquiredFlag) ? JSON.parse(readFileSync(acquiredFlag, 'utf8')) : null;
    writeFileSync(releaseFlag, '1', 'utf8');
    const childExit = childProc
      ? await new Promise((resolveExit) => {
          if (childProc.exitCode !== null) resolveExit(childProc.exitCode);
          else childProc.on('close', resolveExit);
        })
      : -1;

    if (
      lockStillPresent
      && expectedOwner?.pid
      && activeOwner?.pid === expectedOwner.pid
      && activeOwner?.nonce
      && activeOwner.nonce === expectedOwner.nonce
      && childExit === 0
      && !existsSync(lockDir)
    ) {
      ok('过期锁被第二持有者抢占后，第一持有者 finally 不会误删新锁（nonce 校验生效）');
    } else {
      bad(`lock release 越权删除或 nonce 校验失败：lockStillPresent=${lockStillPresent} activeOwner=${JSON.stringify(activeOwner)} expectedOwner=${JSON.stringify(expectedOwner)} childExit=${childExit} leftover=${existsSync(lockDir)}`);
    }
  }

  rmSync(rootDir, { recursive: true, force: true });
}
