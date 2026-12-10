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
  console.log('\n=== source-index CLI 写入器 · TDD 回归 ===');

  // Slice H0: --help & subcommand --help
  {
    const topHelp = await runCli(['--help']);
    const batchHelp = await runCli(['register-batch', '--help']);
    if (
      topHelp.code === 0
      && topHelp.stdout.includes('register-batch')
      && batchHelp.code === 0
      && batchHelp.stdout.includes('--batch-file')
    ) {
      ok('source-index --help 与子命令 --help 返回退出码 0 并输出参数用法');
    } else {
      bad(`source-index --help 异常：top=${topHelp.code} batch=${batchHelp.code}`);
    }
  }

  // Slice A: init
  {
    const idxPath = join(rootDir, 'nested', 'source-index.json');
    const badInit = await runCli(['init', idxPath]);
    if (badInit.code !== 0) ok('init 缺 --source-root 时拒绝执行');
    else bad('init 缺 --source-root 居然成功');

    const res = await runCli(['init', idxPath, '--source-root', '../raw']);
    const doc = existsSync(idxPath) ? JSON.parse(readFileSync(idxPath, 'utf8')) : null;
    if (
      res.code === 0
      && doc?.contract_version === 'source-index/3.0.0'
      && doc?.source_root === '../raw'
      && doc?.index_sha256 === null
      && Array.isArray(doc?.sources)
      && doc.sources.length === 0
      && Array.isArray(doc?.blind_spots)
    ) {
      ok('init 自动建父目录并写出 source-index/3.0.0 骨架');
    } else {
      bad(`init 产出异常：code=${res.code} stderr=${res.stderr} doc=${JSON.stringify(doc)}`);
    }
  }

  // Slice B: register non-unread (provenance anti-fabrication, role check, sha256/bytes)
  {
    const work = join(rootDir, 'slice-b');
    mkdirSync(join(work, 'raw'), { recursive: true });
    const rawFile = join(work, 'raw', 'survey.md');
    const rawBytes = Buffer.from('# 调研\n\n样本 120 人。\n');
    writeFileSync(rawFile, rawBytes);
    const idxPath = join(work, 'source-index.json');
    await runCli(['init', idxPath, '--source-root', 'raw']);

    const noProv = await runCli(['register', idxPath, '--id', 'src-1', '--path', 'survey.md', '--kind', 'document', '--role', '主调研']);
    const afterNoProv = JSON.parse(readFileSync(idxPath, 'utf8'));
    if (noProv.code !== 0 && afterNoProv.sources.length === 0) {
      ok('register 缺 --provenance 时拒绝并绝不静默伪造 source');
    } else {
      bad(`register 缺 --provenance 行为异常：code=${noProv.code} sources=${afterNoProv.sources.length}`);
    }

    const badProv = await runCli([
      'register', idxPath, '--id', 'src-1', '--path', 'survey.md', '--kind', 'document',
      '--role', '主调研', '--provenance', 'official',
    ]);
    if (badProv.code !== 0) ok('register 拒绝非法 provenance 枚举值');
    else bad('register 未拦非法 provenance');

    const noRole = await runCli([
      'register', idxPath, '--id', 'src-1', '--path', 'survey.md', '--kind', 'document',
      '--provenance', 'source',
    ]);
    if (noRole.code !== 0) ok('register 非 unread 缺 --role 时拒绝');
    else bad('register 非 unread 缺 --role 未被拦');

    const goodReg = await runCli([
      'register', idxPath, '--id', 'src-1', '--path', 'survey.md', '--kind', 'document',
      '--role', '主调研', '--provenance', 'source', '--stamp',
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
      && typeof afterGood.index_sha256 === 'string'
      && /^[a-f0-9]{64}$/.test(afterGood.index_sha256)
    ) {
      ok('register 计算 origin.sha256/bytes、保留 source 并自动 --stamp');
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
      '--kind', 'media', '--coverage', 'unread', '--impact', '缺口风险',
    ]);
    if (unreadMissingReason.code !== 0) ok('register unread 缺 --reason 时拒绝');
    else bad('register unread 缺 --reason 未被拦');

    const unreadOk = await runCli([
      'register', idxPath, '--id', 'src-video', '--path', 'huge-unfetched.mp4',
      '--kind', 'media', '--coverage', 'unread', '--reason', '5GB 视频暂未转写',
      '--impact', '访谈原文细节不可核验', '--stamp',
    ]);
    const doc = JSON.parse(readFileSync(idxPath, 'utf8'));
    const entry = doc.sources[0];
    if (
      unreadOk.code === 0
      && entry?.origin?.sha256 === null
      && entry?.origin?.bytes === undefined
      && entry?.role === undefined
      && entry?.provenance === undefined
      && doc.index_sha256
    ) {
      ok('register unread 跳过读盘与哈希计算、允许缺席磁盘文件、不伪造 provenance');
    } else {
      bad(`register unread 异常：code=${unreadOk.code} stderr=${unreadOk.stderr} entry=${JSON.stringify(entry)}`);
    }
  }

  // Slice D: register audit_layer modes, counts, partial + blind-spot validation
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

    // partial without gap-scope/reason/impact fails immediately at register (even without --stamp)
    const partialMissingGap = await runCli([
      'register', idxPath, '--id', 'src-pdf', '--path', 'deck.pdf', '--kind', 'document',
      '--role', '行业报告', '--provenance', 'source',
      '--mode', 'audit_companion', '--audit-path', 'audit/deck.txt',
      '--audit-method', 'pdftotext-layout', '--anchor-marks', '=== PAGE n ===',
      '--coverage', 'partial', '--read-scope', '仅前 5 页', '--counts', '{"pages":5}',
    ]);
    if (partialMissingGap.code !== 0 && partialMissingGap.stderr.includes('--gap-scope')) {
      ok('register partial 缺 --gap-scope/--reason/--impact 时无条件立即拒收');
    } else {
      bad(`register partial 无条件校验异常：code=${partialMissingGap.code} stderr=${partialMissingGap.stderr}`);
    }

    // register partial with full required fields, then add an extra blind-spot via blind-spot subcommand
    const regPartial = await runCli([
      'register', idxPath, '--id', 'src-pdf', '--path', 'deck.pdf', '--kind', 'document',
      '--role', '行业报告', '--provenance', 'source',
      '--mode', 'audit_companion', '--audit-path', 'audit/deck.txt',
      '--audit-method', 'pdftotext-layout', '--anchor-marks', '=== PAGE n ===',
      '--coverage', 'partial', '--read-scope', '仅前 5 页', '--gap-scope', '第 6-20 页',
      '--reason', '附录扫描模糊', '--impact', '区域分拆不可核对', '--counts', '{"pages":5}',
    ]);
    if (regPartial.code === 0) ok('register partial 齐备 read-scope/gap-scope/reason/impact 时正常登记');
    else bad(`register partial 失败：${regPartial.stderr}`);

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
      && docAfterBs.sources[0].coverage.counts.pages === 5
      && docAfterBs.index_sha256
    ) {
      ok('blind-spot 更新同源盲区并 --stamp 成功，audit_companion 哈希绑定准确');
    } else {
      bad(`blind-spot + stamp 异常：code=${okBs.code} stderr=${okBs.stderr} stdout=${okBs.stdout}`);
    }

    // Slice E: register normalized_table + stamp + validate subcommands
    const snap = sha(Buffer.from('plan-snapshot'));
    const regTbl = await runCli([
      'register', idxPath, '--id', 'src-tbl', '--path', 'data.csv', '--kind', 'workbook',
      '--role', '规范化观察表', '--provenance', 'source',
      '--mode', 'normalized_table', '--audit-path', 'audit/norm.jsonl',
      '--audit-method', 'csv-normalize', '--snapshot-sha256', snap,
    ]);
    const docBeforeStamp = JSON.parse(readFileSync(idxPath, 'utf8'));
    if (regTbl.code === 0 && docBeforeStamp.index_sha256 === null) ok('register 更新后清空旧 index_sha256');
    else bad(`register 更新未清 index_sha256：code=${regTbl.code}`);

    const stamped = await runCli(['stamp', idxPath]);
    const docAfterStamp = JSON.parse(readFileSync(idxPath, 'utf8'));
    if (stamped.code === 0 && /^[a-f0-9]{64}$/.test(docAfterStamp.index_sha256 || '')) {
      ok('stamp 子命令校验通过并写出 canonical index_sha256');
    } else {
      bad(`stamp 子命令失败：code=${stamped.code} stderr=${stamped.stderr} stdout=${stamped.stdout}`);
    }

    const validated = await runCli(['validate', idxPath, '--strict-files']);
    if (validated.code === 0 && validated.out?.valid === true && validated.out?.checked?.sources === 2) {
      ok('validate 子命令透传 --strict-files 并产出标准校验 JSON');
    } else {
      bad(`validate 子命令异常：code=${validated.code} stdout=${validated.stdout} stderr=${validated.stderr}`);
    }

    // Single-command partial + explicit read-scope + gap-scope + reason + impact + stamp, and invalid stamp refuses to write index_sha256
    const oneShotIdx = join(work, 'oneshot-index.json');
    await runCli(['init', oneShotIdx, '--source-root', 'raw']);
    const oneShot = await runCli([
      'register', oneShotIdx, '--id', 'src-one', '--path', 'data.csv', '--kind', 'workbook',
      '--role', '抽样表', '--provenance', 'source', '--coverage', 'partial',
      '--read-scope', '前 100 行', '--gap-scope', '第 101 行起长尾记录', '--reason', '文件过大', '--impact', '长尾样本缺失',
      '--counts', '{"rows":100}', '--stamp',
    ]);
    const oneShotDoc = JSON.parse(readFileSync(oneShotIdx, 'utf8'));
    if (
      oneShot.code === 0
      && oneShotDoc.blind_spots.length === 1
      && oneShotDoc.blind_spots[0].gap_scope === '第 101 行起长尾记录'
      && oneShotDoc.sources[0].coverage.read_scope === '前 100 行'
      && oneShotDoc.index_sha256
    ) {
      ok('register partial 同时显式传入 read-scope/gap-scope/reason/impact/--stamp 一步自动生成盲区并盖章');
    } else {
      bad(`oneShot partial 异常：code=${oneShot.code} stderr=${oneShot.stderr} stdout=${oneShot.stdout}`);
    }

    const brokenIdx = join(work, 'broken-index.json');
    writeFileSync(brokenIdx, JSON.stringify({ ...oneShotDoc, index_sha256: null, blind_spots: [] }, null, 2));
    const badStamp = await runCli(['stamp', brokenIdx]);
    const brokenAfter = JSON.parse(readFileSync(brokenIdx, 'utf8'));
    if (badStamp.code !== 0 && brokenAfter.index_sha256 === null) {
      ok('stamp 遇到不合规索引时拒绝写入 index_sha256 并返回非零');
    } else {
      bad(`stamp 对不合规索引异常：code=${badStamp.code} sha=${brokenAfter.index_sha256}`);
    }
  }

  // Slice F: Concurrent multi-process register + stale-PID lock recovery + lock cleanup on error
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
        '--kind', 'document',
        '--role', `并发来源 ${i}`,
        '--provenance', 'source',
        `--notes=--note-${i}`,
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
      'register', idxPath, '--id', 'src-stale', '--path', 'src-stale.md',
      '--kind', 'document', '--role', '过期锁恢复验证', '--provenance', 'source',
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

    // Failed --stamp (e.g. verified_analysis referencing unknown upstream source) must also release lock
    const failStamp = await runCli([
      'register', idxPath, '--id', 'src-bad-va', '--path', 'src-stale.md',
      '--kind', 'document', '--role', '未知上游分析', '--provenance', 'verified_derived',
      '--mode', 'verified_analysis', '--analysis-artifacts', '["raw/src-stale.md"]',
      '--derived-from-sources', '["src-nonexistent"]', '--stamp',
    ]);
    if (failStamp.code !== 0 && !existsSync(staleLockDir)) {
      ok('register --stamp 校验失败时正确释放锁目录');
    } else {
      bad(`register --stamp 失败后锁状态异常：code=${failStamp.code} lockExists=${existsSync(staleLockDir)}`);
    }
  }

  // Slice G: register-batch (--batch-file, stdin, atomicity) + --flag=val / -- positional handling
  {
    const work = join(rootDir, 'slice-g-batch');
    mkdirSync(join(work, 'raw'), { recursive: true });
    mkdirSync(join(work, 'audit'), { recursive: true });
    writeFileSync(join(work, 'raw', 'a.md'), '# A\n\n数值 10。\n', 'utf8');
    writeFileSync(join(work, 'raw', 'b.md'), '# B\n\n数值 20。\n', 'utf8');
    writeFileSync(join(work, 'raw', 'c.pdf'), '%PDF-batch', 'utf8');
    writeFileSync(join(work, 'audit', 'c.txt'), '=== PAGE 1 ===\n数值 30。\n', 'utf8');

    const idxPath = join(work, 'source-index.json');
    await runCli(['init', idxPath, '--source-root', 'raw']);

    const batchItems = [
      {
        id: 'src-a',
        path: 'a.md',
        kind: 'document',
        role: '基础材料 A',
        provenance: 'source',
        notes: '--starts-with-double-dash',
      },
      {
        source_id: 'src-b',
        path: 'b.md',
        kind: 'document',
        role: '抽样材料 B',
        provenance: 'source',
        coverage: 'partial',
        read_scope: '前两章',
        gap_scope: '第三章未整理',
        reason: '第三章未整理',
        impact: '缺失第三章口径',
      },
      {
        id: 'src-c',
        path: 'c.pdf',
        kind: 'document',
        role: 'PDF 报告',
        provenance: 'source',
        mode: 'audit_companion',
        audit_path: 'audit/c.txt',
        audit_method: 'pdftotext-layout',
        anchor_marks: '=== PAGE n ===',
      },
      {
        id: 'src-d-unread',
        path: 'missing-video.mp4',
        kind: 'media',
        coverage: 'unread',
        reason: '视频暂未转写',
        impact: '口述细节未核对',
      },
    ];
    const batchFile = join(work, 'batch.json');
    writeFileSync(batchFile, JSON.stringify(batchItems, null, 2), 'utf8');

    const batchFileRes = await runCli(['register-batch', idxPath, `--batch-file=${batchFile}`, '--stamp']);
    const afterFileBatch = JSON.parse(readFileSync(idxPath, 'utf8'));
    const valFileBatch = await runCli(['validate', idxPath, '--strict-files']);
    if (
      batchFileRes.code === 0
      && batchFileRes.out?.command === 'register-batch'
      && batchFileRes.out?.count === 4
      && afterFileBatch.sources.length === 4
      && afterFileBatch.sources.find((s) => s.source_id === 'src-a')?.notes === '--starts-with-double-dash'
      && afterFileBatch.blind_spots.length === 1
      && /^[a-f0-9]{64}$/.test(afterFileBatch.index_sha256 || '')
      && valFileBatch.code === 0
    ) {
      ok('register-batch --batch-file 一次性批量登记与盖章成功');
    } else {
      bad(`register-batch --batch-file 失败：code=${batchFileRes.code} stdout=${batchFileRes.stdout} stderr=${batchFileRes.stderr}`);
    }

    // stdin update + add without --stamp invalidates index_sha256 once, and atomicity on failure
    writeFileSync(join(work, 'raw', 'e.md'), '# E\n\n数值 50。\n', 'utf8');
    const stdinBatchRes = await runCli(
      ['register-batch', idxPath],
      {
        input: JSON.stringify([
          { id: 'src-a', path: 'a.md', kind: 'document', role: '更新后 A', provenance: 'source' },
          { id: 'src-e', path: 'e.md', kind: 'document', role: '新增 E', provenance: 'unverified_summary' },
        ]),
      },
    );
    const afterStdin = JSON.parse(readFileSync(idxPath, 'utf8'));
    if (
      stdinBatchRes.code === 0
      && afterStdin.sources.length === 5
      && afterStdin.sources.find((s) => s.source_id === 'src-a')?.role === '更新后 A'
      && afterStdin.index_sha256 === null
    ) {
      ok('register-batch stdin 支持批量更新/新增并单次清空 index_sha256');
    } else {
      bad(`register-batch stdin 异常：code=${stdinBatchRes.code} stderr=${stdinBatchRes.stderr}`);
    }

    const beforeFailRaw = readFileSync(idxPath, 'utf8');
    const badBatchRes = await runCli(
      ['register-batch', idxPath, '--stamp'],
      {
        input: JSON.stringify([
          { id: 'src-temp-ok', path: 'a.md', kind: 'document', role: '应回滚', provenance: 'source' },
          { id: 'src-temp-bad', path: 'a.md', kind: 'document', role: '缺 provenance' },
        ]),
      },
    );
    const afterFailRaw = readFileSync(idxPath, 'utf8');
    if (badBatchRes.code !== 0 && afterFailRaw === beforeFailRaw) {
      ok('register-batch 遇单条非法时整批原子拒绝、不写半成品');
    } else {
      bad(`register-batch 原子性失败：code=${badBatchRes.code} unchanged=${afterFailRaw === beforeFailRaw}`);
    }

    // --flag=val & -- positional args starting with --
    const oddIdxName = '--odd-index.json';
    const oddIdx = join(work, oddIdxName);
    const oddInit = await runCli(['init', '--source-root=raw', '--', oddIdxName], { cwd: work });
    const oddReg = await runCli([
      'register',
      '--id=src-odd',
      '--path=a.md',
      '--kind=document',
      '--role=--dash-role',
      '--provenance=source',
      '--notes=--dash-notes',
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
      && oddDoc?.sources?.[0]?.role === '--dash-role'
      && oddDoc?.sources?.[0]?.notes === '--dash-notes'
      && /^[a-f0-9]{64}$/.test(oddDoc?.index_sha256 || '')
    ) {
      ok('--flag=val 与 -- 后的 -- 开头位置参数可安全解析');
    } else {
      bad(`--flag=val / -- 位置参数失败：init=${oddInit.code}(${oddInit.stderr}) reg=${oddReg.code}(${oddReg.stderr}) val=${oddVal.code}(${oddVal.stderr})`);
    }
  }

  // Slice H: Concurrent multi-process register-batch (zero lost entries, atomic stamp)
  {
    const work = join(rootDir, 'slice-h-concurrent-batch');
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
          id: `batch-src-${idx}`,
          path: `b-${idx}.md`,
          kind: 'document',
          role: `并发批量 ${idx}`,
          provenance: 'source',
          notes: `--batch-note-${idx}`,
        });
      }
      writeFileSync(join(work, `batch-${w}.json`), JSON.stringify(items), 'utf8');
    }
    const idxPath = join(work, 'source-index.json');
    await runCli(['init', idxPath, '--source-root', 'raw']);

    const results = await Promise.all(
      Array.from({ length: workers }, (_, w) => runScriptAsync(FACT_CHECK, [
        'ledger', 'register-batch', idxPath, `--batch-file=${join(work, `batch-${w}.json`)}`, '--stamp',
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
      ok(`多进程并发 register-batch (${workers} 路 × ${perWorker} 条 = ${total} 条) 零丢失、原子盖章且无残留锁`);
    } else {
      bad(`并发 register-batch 失败：allOk=${allOk} count=${doc?.sources?.length}/${total} lockResidual=${lockResidual} valid=${validated.out?.valid} stderrs=${JSON.stringify(results.map((r) => r.stderr).filter(Boolean))}`);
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
      // Simulate first holder's lock appearing dead/stale so second holder reclaims it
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
