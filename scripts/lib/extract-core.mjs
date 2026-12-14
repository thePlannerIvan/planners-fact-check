/**
 * 二进制文档纯文本核查底稿（audit_companion）按需抽取深模块（零外部 npm 依赖）。
 *
 * 定位：文本层加速层。按需惰性探测 OS 工具（pdftotext / pandoc / soffice），
 * 为 PDF 与 Office 来源生成带页码/文档锚标记的纯文本 audit_companion；
 * 扫描件、纯图 PDF 与图片内图表数字仍由多模态阅读补录为手工 audit_companion 或登记为未读盲区（Blind Spot）。
 */
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteFile, withFileLock } from './atomic-io.mjs';
import { CliExit, cliFail, listFlag, parseStrictArgs } from './cli-args.mjs';
import { isBlank, sha256, sha256FileStream } from './json-hash.mjs';
import {
  CURRENT_CONTRACT_VERSION,
  VALID_PROVENANCES,
  canonicalResolve,
  formatSourceIndexReport,
  isPathWithin,
  isSkippedCoverage,
  isValidSourceId,
  validateSourceIndexDoc,
} from './source-index-core.mjs';

export const EXTRACT_SUPPORTED_EXTENSIONS = new Set([
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.odt', '.rtf',
]);

const PANDOC_PREFERRED_EXTENSIONS = new Set(['.docx', '.odt', '.rtf']);

export const DEFAULT_EXTRACT_CONCURRENCY = 4;

export const EXTRACT_HELP = `用法：node fact-check.mjs ledger extract <source-index.json> [--id <source_id>] [--force] [--stamp]

按需探测系统工具（零 npm 依赖），为 source-index/4.0.0 中的 PDF / Office 二进制来源抽取纯文本核查底稿（audit_companion）：
  .pdf                pdftotext -layout（包裹 === PAGE n ===）
  .docx / .odt / .rtf 优先 pandoc -t plain（包裹 === DOCUMENT ===），缺失时回退 soffice + pdftotext -layout
  .doc / .ppt / .pptx soffice --headless --convert-to pdf + pdftotext -layout

选项：
  --id <source_id>    仅抽取指定来源（可重复传入）
  --force             忽略已有 audit_companion 缓存强制重新抽取
  --stamp             抽取并落盘后执行全量校验并写回 index_sha256

说明：
  本命令仅提供文本层加速；无文本层的扫描件/纯图 PDF 或图片图表数字会明确报错，
  需由多模态阅读补录为手工 audit_companion 或登记为未读盲区（Blind Spot）。
`;

const DEPRECATED_EXTRACT_FLAGS = Object.freeze({
  '--source-id': 'ledger extract 使用 --id <source_id> 指定来源',
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function toPosixRelative(fromDir, toAbs) {
  const rel = relative(fromDir, toAbs).split('\\').join('/');
  return rel || '.';
}

function extractFail(message) {
  throw new CliExit(1, { stderr: message });
}

function readLedgerSnapshot(abs) {
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    cliFail(`找不到来源台账文件：${abs}`);
  }
  let doc;
  try {
    doc = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (err) {
    cliFail(`来源台账不是合法 JSON：${err.message}`);
  }
  if (!isPlainObject(doc) || !Array.isArray(doc.sources)) {
    cliFail(`来源台账缺少 sources 数组：${abs}`);
  }
  if (doc.contract_version !== CURRENT_CONTRACT_VERSION) {
    cliFail(
      `unsupported_contract_version: 不支持的来源台账契约版本 ${JSON.stringify(doc.contract_version)}；仅支持 ${CURRENT_CONTRACT_VERSION}，请升级该台账至 ${CURRENT_CONTRACT_VERSION}`,
    );
  }
  return doc;
}

function runToolAsync(command, args, { env } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(env !== undefined ? { env } : {}),
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', (err) => {
      if (err?.code === 'ENOENT') {
        const missingErr = new Error(`missing_extractor_tool: 缺少系统工具 ${command}`);
        missingErr.code = 'TOOL_MISSING';
        missingErr.tool = command;
        rejectPromise(missingErr);
      } else {
        rejectPromise(err);
      }
    });
    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code !== 0) {
        const execErr = new Error(`${command} 转换失败：${(stderr || stdout || `exit ${code}`).trim()}`);
        execErr.code = 'TOOL_FAILED';
        execErr.tool = command;
        rejectPromise(execErr);
        return;
      }
      resolvePromise(stdout);
    });
  });
}

function withPageMarkers(rawText) {
  const pages = String(rawText).replace(/\r\n/g, '\n').split('\f');
  while (pages.length && !pages[pages.length - 1].trim()) pages.pop();
  if (pages.length === 0) return '';
  return `${pages.map((page, index) => `=== PAGE ${index + 1} ===\n${page.trimEnd()}`).join('\n\n')}\n`;
}

async function extractPdfText(filePath, { env, displayPath }) {
  let raw;
  try {
    raw = await runToolAsync('pdftotext', ['-layout', filePath, '-'], { env });
  } catch (err) {
    if (err?.code === 'TOOL_MISSING') {
      extractFail(
        `missing_extractor_tool: 缺少系统工具 pdftotext（poppler），无法抽取 PDF 文本层（${displayPath}）；请安装 poppler，或通过多模态阅读将核读内容手动登记为 audit_companion / 登记为未读盲区（Blind Spot）`,
      );
    }
    extractFail(`extract_failed: ${err.message}`);
  }
  const text = withPageMarkers(raw);
  const meaningful = text.replace(/^=== PAGE \d+ ===$/gm, '').trim();
  if (!meaningful) {
    extractFail(
      `empty_text_layer: 文档文本层为空（疑似扫描件或纯图页：${displayPath}）；ledger extract 仅提供文本层加速，请使用多模态阅读逐页核读原件并将核读文本手动登记为 audit_companion，或将该文件/页码登记为未读盲区（Blind Spot）`,
    );
  }
  return { text, method: 'pdftotext-layout', anchorMarks: '=== PAGE n ===' };
}

async function extractViaSofficePdf(filePath, { env, displayPath, pandocMissing = false, pandocEmpty = false }) {
  const workTemp = mkdtempSync(join(tmpdir(), 'planners-fc-extract-'));
  const outDir = join(workTemp, 'pdf');
  const profileHome = join(workTemp, 'home');
  mkdirSync(outDir, { recursive: true });
  mkdirSync(profileHome, { recursive: true });
  const sofficeEnv = {
    ...(env ?? process.env),
    HOME: profileHome,
    XDG_CONFIG_HOME: profileHome,
  };
  try {
    try {
      await runToolAsync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', outDir, filePath], { env: sofficeEnv });
    } catch (err) {
      if (err?.code === 'TOOL_MISSING') {
        if (pandocEmpty) {
          extractFail(
            `empty_text_layer: 文档文本层为空（${displayPath}），且缺少回退工具 soffice；请使用多模态阅读逐页核读原件并将核读内容手动登记为 audit_companion，或登记为未读盲区（Blind Spot）`,
          );
        }
        const toolsLabel = pandocMissing ? 'pandoc 与 soffice（LibreOffice）' : 'soffice（LibreOffice）';
        extractFail(
          `missing_extractor_tool: 缺少系统工具 ${toolsLabel}，无法转换文档文本层（${displayPath}）；请安装所需工具，或手动准备 audit_companion / 登记未读盲区（Blind Spot）`,
        );
      }
      extractFail(`extract_failed: ${err.message}`);
    }
    const generatedPdf = readdirSync(outDir).find((f) => extname(f).toLowerCase() === '.pdf');
    if (!generatedPdf) {
      extractFail(`extract_failed: LibreOffice 未生成 PDF 输出（${basename(filePath)}）`);
    }
    const pdfRes = await extractPdfText(join(outDir, generatedPdf), { env, displayPath });
    return {
      text: pdfRes.text,
      method: 'soffice-pdf+pdftotext-layout',
      anchorMarks: pdfRes.anchorMarks,
    };
  } finally {
    rmSync(workTemp, { recursive: true, force: true });
  }
}

async function extractOfficeText(filePath, ext, { env, displayPath }) {
  let pandocMissing = false;
  let pandocEmpty = false;
  if (PANDOC_PREFERRED_EXTENSIONS.has(ext)) {
    try {
      const raw = await runToolAsync('pandoc', [filePath, '-t', 'plain'], { env });
      const normalized = String(raw).replace(/\r\n/g, '\n');
      if (normalized.trim()) {
        return {
          text: `=== DOCUMENT ===\n${normalized.trimEnd()}\n`,
          method: 'pandoc-plain',
          anchorMarks: '=== DOCUMENT ===',
        };
      }
      pandocEmpty = true;
    } catch (err) {
      if (err?.code === 'TOOL_MISSING') {
        pandocMissing = true;
      } else {
        extractFail(`extract_failed: ${err.message}`);
      }
    }
  }
  return extractViaSofficePdf(filePath, { env, displayPath, pandocMissing, pandocEmpty });
}

async function extractDocumentText(job, { env }) {
  if (job.ext === '.pdf') {
    return extractPdfText(job.fullPath, { env, displayPath: job.originPath });
  }
  return extractOfficeText(job.fullPath, job.ext, { env, displayPath: job.originPath });
}

async function mapWithConcurrency(items, limit, worker) {
  if (items.length === 0) return [];
  const cap = Math.max(1, Math.min(Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_EXTRACT_CONCURRENCY, items.length));
  const results = new Array(items.length);
  let cursor = 0;
  let aborted = false;

  async function runNext() {
    while (!aborted && cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (err) {
        aborted = true;
        throw err;
      }
    }
  }

  const workers = Array.from({ length: cap }, () => runNext());
  await Promise.all(workers);
  return results;
}

function buildUpdatedAuditLayer(prevAuditLayer, { relPath, textSha, originSha, method, anchorMarks }) {
  const next = {
    mode: 'audit_companion',
    path: relPath,
    sha256: textSha,
    derived_from_sha256: originSha,
    snapshot_sha256: prevAuditLayer?.snapshot_sha256 ?? null,
    method,
    anchor_marks: anchorMarks ?? null,
  };
  if (Array.isArray(prevAuditLayer?.artifacts) && prevAuditLayer.artifacts.length > 0) {
    next.artifacts = structuredClone(prevAuditLayer.artifacts);
  }
  return next;
}

const WIN_ABS_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/;

function assertSafeOutputDir(outputDir, indexDir) {
  const canonIdx = canonicalResolve(indexDir);
  const canonOut = canonicalResolve(outputDir);
  if (!isPathWithin(canonOut, canonIdx)) {
    cliFail(`path_containment_violation: audit-sources 输出目录越界逃逸来源台账所在目录：${outputDir}`);
  }
  try {
    const st = lstatSync(outputDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      cliFail(`path_containment_violation: audit-sources 必须是普通目录，拒绝符号链接或非目录目标：${outputDir}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

function assertSafeCompanionTarget(sourceId, outputDir, indexDir) {
  if (!isValidSourceId(sourceId)) {
    cliFail(`invalid_source_id: 非法 source_id（拒绝路径穿越或特殊字符）：${JSON.stringify(sourceId ?? null)}`);
  }
  assertSafeOutputDir(outputDir, indexDir);
  const absOut = resolve(outputDir);
  const target = resolve(absOut, `${sourceId}.txt`);
  if (!target.startsWith(absOut + sep) || dirname(target) !== absOut) {
    cliFail(`path_containment_violation: source_id 解析越出 audit-sources/ 目录：${sourceId}`);
  }
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      cliFail(`path_containment_violation: 核查底稿目标拒绝符号链接或非普通文件：${target}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const canonOut = canonicalResolve(absOut);
  const canonTarget = canonicalResolve(target);
  if (!isPathWithin(canonTarget, canonOut)) {
    cliFail(`path_containment_violation: 核查底稿目标越界逃逸 audit-sources/ 目录：${sourceId}`);
  }
  return target;
}

function assertValidSourceProvenance(source) {
  const isVa = source.audit_layer?.mode === 'verified_analysis';
  const prov = source.provenance;
  if (!VALID_PROVENANCES.has(prov)) {
    cliFail(
      `provenance_required: 来源 ${source.source_id} 缺少合法 provenance（必须是 source | verified_derived | unverified_summary，当前为 ${JSON.stringify(prov ?? null)}）`,
    );
  }
  if (prov === 'verified_derived' && !isVa) {
    cliFail(`verified_derived_requires_verified_analysis: 来源 ${source.source_id} 的 provenance=verified_derived 仅允许配对 audit_layer.mode=verified_analysis`);
  }
  if (isVa && prov === 'source') {
    cliFail(`verified_analysis_provenance_laundered: 来源 ${source.source_id} 的 mode=verified_analysis 严禁声明 provenance=source`);
  }
}

function resolveSafeExistingCompanion(rawPath, indexDir) {
  if (typeof rawPath !== 'string' || isBlank(rawPath) || rawPath.includes('\0')) return null;
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || WIN_ABS_PATH_RE.test(rawPath) || isAbsolute(rawPath)) {
    return null;
  }
  const absPath = resolve(indexDir, rawPath);
  const canonIdx = canonicalResolve(indexDir);
  const canonTarget = canonicalResolve(absPath);
  if (!isPathWithin(canonTarget, canonIdx)) return null;
  if (!existsSync(absPath) || !statSync(absPath).isFile()) return null;
  return absPath;
}

async function canReuseCompanion(source, { indexDir, originSha, originBytes, force }) {
  if (force) return false;
  const al = source.audit_layer;
  if (!al || al.mode !== 'audit_companion') return false;
  if (typeof source.origin?.sha256 !== 'string' || source.origin.sha256 !== originSha) return false;
  if (source.origin.bytes !== undefined && source.origin.bytes !== originBytes) return false;
  if (typeof al.derived_from_sha256 !== 'string' || al.derived_from_sha256 !== source.origin.sha256) return false;
  if (typeof al.sha256 !== 'string') return false;
  const companionAbs = resolveSafeExistingCompanion(al.path, indexDir);
  if (!companionAbs) return false;
  const diskCompanionSha = await sha256FileStream(companionAbs);
  return diskCompanionSha === al.sha256;
}

export async function runExtractCommand(argv, options = {}) {
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const env = options.env;
  const parsed = parseStrictArgs(argv, {
    booleans: ['--force', '--stamp'],
    multiValues: ['--id'],
    deprecatedFlags: DEPRECATED_EXTRACT_FLAGS,
  });
  if (parsed.help) return { code: 0, stdout: EXTRACT_HELP.trimEnd() };
  if (parsed.positionals.length !== 1) {
    cliFail('用法：node fact-check.mjs ledger extract <source-index.json> [--id <source_id>] [--force] [--stamp]');
  }

  const abs = resolve(cwd, parsed.positionals[0]);
  const force = Boolean(parsed.flags['--force']);
  const stamp = Boolean(parsed.flags['--stamp']);
  const selectedIds = listFlag(parsed.flags, '--id');
  for (const id of selectedIds) {
    if (!isValidSourceId(id)) {
      cliFail(`非法 source_id：${JSON.stringify(id)}；仅允许 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ 且不得含 ..`);
    }
  }
  const selectedSet = selectedIds.length > 0 ? new Set(selectedIds) : null;

  const doc = readLedgerSnapshot(abs);
  const indexDir = dirname(abs);
  const sourceRoot = resolve(indexDir, doc.source_root || '.');
  const outputDir = resolve(indexDir, 'audit-sources');

  if (selectedSet) {
    const existingIds = new Set(doc.sources.map((s) => s.source_id));
    const missing = [...selectedSet].filter((id) => !existingIds.has(id));
    if (missing.length > 0) {
      cliFail(`source_id_not_found: 来源台账中不存在指定的 source_id：${missing.join(', ')}`);
    }
  }

  const jobs = [];
  const planBySourceId = new Map();

  for (const source of doc.sources) {
    if (!isValidSourceId(source?.source_id)) {
      cliFail(`invalid_source_id: 来源台账包含非法 source_id（拒绝路径穿越或特殊字符）：${JSON.stringify(source?.source_id ?? null)}`);
    }
  }

  for (const source of doc.sources) {
    if (selectedSet && !selectedSet.has(source.source_id)) continue;
    const status = source.coverage?.status ?? 'full';
    if (isSkippedCoverage(status)) {
      planBySourceId.set(source.source_id, { source_id: source.source_id, action: 'skipped', reason: status });
      continue;
    }
    assertValidSourceProvenance(source);
    if (source.audit_layer?.mode === 'verified_analysis') {
      planBySourceId.set(source.source_id, { source_id: source.source_id, action: 'skipped', reason: 'verified_analysis' });
      continue;
    }
    const originPath = source.origin?.path ?? '';
    const ext = extname(originPath).toLowerCase();
    if (!EXTRACT_SUPPORTED_EXTENSIONS.has(ext)) {
      planBySourceId.set(source.source_id, { source_id: source.source_id, action: 'skipped', reason: 'unsupported_extension' });
      continue;
    }
    const outputPath = assertSafeCompanionTarget(source.source_id, outputDir, indexDir);
    const fullPath = resolve(sourceRoot, originPath);
    if (isBlank(originPath) || !existsSync(fullPath) || !statSync(fullPath).isFile()) {
      extractFail(`origin_file_absent: 来源文件不存在：${originPath || source.source_id}`);
    }
    const originBytes = statSync(fullPath).size;
    const originSha = await sha256FileStream(fullPath);
    if (await canReuseCompanion(source, { indexDir, originSha, originBytes, force })) {
      planBySourceId.set(source.source_id, {
        source_id: source.source_id,
        action: 'reused',
        path: source.audit_layer.path,
        method: source.audit_layer.method ?? null,
      });
      continue;
    }
    jobs.push({ source, fullPath, originPath, ext, originBytes, originSha, outputPath });
  }

  const concurrency = options.concurrency ?? DEFAULT_EXTRACT_CONCURRENCY;
  const extractedResults = await mapWithConcurrency(jobs, concurrency, async (job) => {
    const extracted = await extractDocumentText(job, { env });
    return { ...job, extracted };
  });

  let finalIndexSha = doc.index_sha256 ?? null;
  const changed = extractedResults.length > 0;

  if (changed || stamp) {
    finalIndexSha = await withFileLock(abs, async () => {
      const latestDoc = readLedgerSnapshot(abs);
      if (!Array.isArray(latestDoc.blind_spots)) latestDoc.blind_spots = [];

      const byId = new Map(latestDoc.sources.map((s) => [s.source_id, s]));
      for (const item of extractedResults) {
        const target = byId.get(item.source.source_id);
        if (!target || target.origin?.path !== item.originPath) continue;
        const safeOut = assertSafeCompanionTarget(item.source.source_id, outputDir, indexDir);
        atomicWriteFile(safeOut, item.extracted.text);
        const relPath = toPosixRelative(indexDir, safeOut);
        const textSha = sha256(Buffer.from(item.extracted.text, 'utf8'));
        target.origin = {
          path: target.origin.path,
          sha256: item.originSha,
          bytes: item.originBytes,
        };
        target.audit_layer = buildUpdatedAuditLayer(target.audit_layer, {
          relPath,
          textSha,
          originSha: item.originSha,
          method: item.extracted.method,
          anchorMarks: item.extracted.anchorMarks,
        });
        planBySourceId.set(item.source.source_id, {
          source_id: item.source.source_id,
          action: 'extracted',
          path: relPath,
          method: item.extracted.method,
          anchor_marks: item.extracted.anchorMarks,
        });
      }

      if (stamp) {
        const val = await validateSourceIndexDoc(latestDoc, indexDir, {
          strictFiles: false,
          stamp: true,
          _absPath: abs,
        });
        if (!val.valid) {
          throw new CliExit(1, { stdout: formatSourceIndexReport(val, false) });
        }
        latestDoc.index_sha256 = val.computed_index_sha256;
      } else {
        latestDoc.index_sha256 = null;
      }

      atomicWriteFile(abs, `${JSON.stringify(latestDoc, null, 2)}\n`);
      return latestDoc.index_sha256;
    });
  }

  const items = [];
  let extracted = 0;
  let reused = 0;
  let skipped = 0;
  for (const source of doc.sources) {
    const rec = planBySourceId.get(source.source_id);
    if (!rec) continue;
    items.push(rec);
    if (rec.action === 'extracted') extracted += 1;
    else if (rec.action === 'reused') reused += 1;
    else if (rec.action === 'skipped') skipped += 1;
  }

  return {
    code: 0,
    stdout: JSON.stringify({
      ok: true,
      command: 'extract',
      contract_version: CURRENT_CONTRACT_VERSION,
      extracted,
      reused,
      skipped,
      changed,
      items,
      audit_sources_dir: outputDir,
      index_sha256: finalIndexSha,
    }, null, 2),
  };
}
