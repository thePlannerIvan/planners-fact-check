/**
 * 预扫枚举与孤儿数字检测核心深模块（surface）。
 *
 * 覆盖：
 * - 排除 provenance=summary / unread / excluded 来源；
 * - 消费 verified_analysis 结构化结果/指标/证据账本并做尺度与 1–2 位舍入等价归一；
 * - 消费 JSONL 规范化语料/表时跳过技术哈希与 ID 字段；
 * - 扫描 Markdown 成品时跳过围栏代码块、行内代码、ATX 标题序号与图片/链接目标路径；
 * - 将中文数字与成数纳入孤儿数字待交待清单。
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { cliFail, parseStrictArgs, strFlag } from './cli-args.mjs';
import {
  canonical,
  isMarkdownPath,
  looksBinaryHeader,
  sha256,
  sha256FileStream,
} from './json-hash.mjs';

export const SURFACE_HELP = `用法：
  node fact-check.mjs surface <成品> [--source-index <source-index.json>] [--out <surface.json>] [--text]

从成品中枚举数字、中文成数/数字、引号原话与强度词，生成 surface_sha256，
并在传入 --source-index 时对照可读合法来源（排除 summary / unread / excluded）检测孤儿数字。
`;

const NUMBER = /\d[\d,]*(?:\.\d+)?/g;
const QUOTED = /[“"「『]([^”"」』\n]{4,})[”"」』]/g;
const STRONG = /(全部|全都|所有|一定|必然|唯一|首个|最[高低大快多好强]|从不|绝不|普遍|大多数|多数|主流|几乎|统统|无一|人人|100\s*[%％])/g;
const PLANNED = /(预算|排期|目标|计划|预期|KPI|里程碑|投入|承诺)/;
const DERIVED = /(增长|提升|下降|降低|占比|达到|翻[倍番]|同比|环比|增幅|降幅|平均|合计|总共)/;
const LIST_ORDINAL = /^\s*\d+[.、)]\s/;
const ATX_HEADING_ORDINAL = /^(\s*#{1,6}\s+(?:\d{1,3}(?:\.\d{1,3})+[.、):：]?|\d{1,3}[.、):：]|\(\d{1,3}\)|（\d{1,3}）)\s*)/;
const CJK_NUM = /(百分之[一二两三四五六七八九十百零点]+|[一二两三四五六七八九十百千万亿几]+(?:点[零一二三四五六七八九]+)?\s*(?:成|分之[一二两三四五六七八九十]+|倍|万|亿))/g;

const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

const TECHNICAL_KEYS = new Set([
  'sha256', 'hash', 'md5', 'sha1', 'digest', 'checksum',
  'row_id', 'record_id', 'source_id', 'dataset_id', 'evidence_id', 'metric_id', 'contract_id',
  'claim_id', 'view_id', 'partition_id', 'id', 'uid', 'uuid',
  'locator', 'source_row', 'source_file', 'line', 'line_no', 'row_index',
  'timestamp', 'created_at', 'updated_at', 'ingested_at', 'generated_at', 'accessed_at',
  'parent_id', 'thread_id', 'author_id', 'actor_id', 'user_id',
  'schema_version', 'contract_version', 'transformation_version',
  'computation_trace', 'input',
]);

function isTechnicalKey(key) {
  if (TECHNICAL_KEYS.has(key)) return true;
  return key.endsWith('_sha256') || key.endsWith('_hash') || key.endsWith('_id');
}

function classifyWindow(line, index, len, { allowYear = false } = {}) {
  const token = line.slice(index, index + len);
  if (allowYear && /^(19|20)\d{2}$/.test(token)) return 'quoted';
  const win = line.slice(Math.max(0, index - 24), index + len + 24);
  if (PLANNED.test(win)) return 'planned';
  if (DERIVED.test(win)) return 'derived';
  return 'quoted';
}

function detectUnitAfter(line, endIdx) {
  const rest = line.slice(endIdx).trimStart();
  if (!rest) return 'none';
  if (rest[0] === '%' || rest[0] === '％') return 'pct';
  if (rest[0] === '万') return 'wan';
  if (rest[0] === '亿') return 'yi';
  if (rest[0] === '千') return 'qian';
  if ((rest[0] === 'w' || rest[0] === 'W') && !/[A-Za-z0-9_]/.test(rest[1] || '')) return 'wan';
  if ((rest[0] === 'k' || rest[0] === 'K') && !/[A-Za-z0-9_]/.test(rest[1] || '')) return 'qian';
  return 'none';
}

const CJK_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function parseSimpleCjkInt(str) {
  if (!str) return null;
  if (str.includes('几')) return null;
  let total = 0;
  let current = 0;
  for (const ch of str) {
    if (ch in CJK_DIGITS) {
      current = CJK_DIGITS[ch];
    } else if (ch === '十') {
      total += (current || 1) * 10;
      current = 0;
    } else if (ch === '百') {
      total += (current || 1) * 100;
      current = 0;
    } else if (ch === '千') {
      total += (current || 1) * 1000;
      current = 0;
    } else {
      return null;
    }
  }
  return total + current;
}

function parseCjkDecimal(str) {
  const parts = str.split('点');
  if (parts.length > 2) return null;
  const intVal = parseSimpleCjkInt(parts[0]);
  if (intVal === null) return null;
  if (parts.length === 1) return intVal;
  let frac = '';
  for (const ch of parts[1]) {
    if (!(ch in CJK_DIGITS)) return null;
    frac += String(CJK_DIGITS[ch]);
  }
  return Number(`${intVal}.${frac}`);
}

export function parseCjkNumberValue(surface) {
  const s = String(surface || '').replace(/\s+/g, '');
  if (s.startsWith('百分之')) {
    const num = parseCjkDecimal(s.slice(3));
    if (num === null) return null;
    return { numVal: num, unit: 'pct', decimals: s.includes('点') ? s.split('点')[1].length : 0 };
  }
  if (s.endsWith('成')) {
    const num = parseCjkDecimal(s.slice(0, -1));
    if (num === null) return null;
    return { numVal: num * 10, unit: 'pct', decimals: 0 };
  }
  if (s.endsWith('倍')) {
    const num = parseCjkDecimal(s.slice(0, -1));
    if (num === null) return null;
    return { numVal: num, unit: 'none', decimals: s.includes('点') ? s.split('点')[1].length : 0 };
  }
  if (s.endsWith('万')) {
    const num = parseCjkDecimal(s.slice(0, -1));
    if (num === null) return null;
    return { numVal: num, unit: 'wan', decimals: s.includes('点') ? s.split('点')[1].length : 0 };
  }
  if (s.endsWith('亿')) {
    const num = parseCjkDecimal(s.slice(0, -1));
    if (num === null) return null;
    return { numVal: num, unit: 'yi', decimals: s.includes('点') ? s.split('点')[1].length : 0 };
  }
  const fracIdx = s.indexOf('分之');
  if (fracIdx > 0) {
    const den = parseSimpleCjkInt(s.slice(0, fracIdx));
    const num = parseSimpleCjkInt(s.slice(fracIdx + 2));
    if (den && num !== null) {
      return { numVal: num / den, unit: 'none', decimals: 4 };
    }
  }
  return null;
}

function addTextTokens(text, sourceNumbers, sourceCjkNumbers) {
  for (const m of text.matchAll(NUMBER)) {
    const raw = m[0].replace(/,/g, '');
    sourceNumbers.add(raw);
    const num = Number(raw);
    if (Number.isFinite(num)) sourceNumbers.add(String(num));
  }
  for (const m of text.matchAll(CJK_NUM)) {
    sourceCjkNumbers.add(m[1].replace(/\s+/g, ''));
  }
}

function walkStructuredValue(node, { sourceNumbers, sourceCjkNumbers, verifiedNumbers, recordVerified }) {
  if (node === null || node === undefined) return;
  if (typeof node === 'number') {
    if (Number.isFinite(node)) {
      sourceNumbers.add(String(node));
      if (recordVerified) verifiedNumbers.add(node);
    }
    return;
  }
  if (typeof node === 'string') {
    addTextTokens(node, sourceNumbers, sourceCjkNumbers);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      walkStructuredValue(item, { sourceNumbers, sourceCjkNumbers, verifiedNumbers, recordVerified });
    }
    return;
  }
  if (typeof node === 'object') {
    // metrics-ledger.json 特例：numerator / denominator 自动加入精确比值
    if (
      recordVerified
      && typeof node.numerator === 'number'
      && typeof node.denominator === 'number'
      && Number.isFinite(node.numerator)
      && Number.isFinite(node.denominator)
      && node.denominator !== 0
    ) {
      verifiedNumbers.add(node.numerator / node.denominator);
    }
    for (const [k, v] of Object.entries(node)) {
      if (isTechnicalKey(k)) continue;
      walkStructuredValue(v, { sourceNumbers, sourceCjkNumbers, verifiedNumbers, recordVerified });
    }
  }
}

function extractJsonlContent(content, { sourceNumbers, sourceCjkNumbers, verifiedNumbers, recordVerified }) {
  const lines = content.split(/\r?\n/);
  let parsedAny = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      parsedAny = true;
      walkStructuredValue(obj, { sourceNumbers, sourceCjkNumbers, verifiedNumbers, recordVerified });
    } catch {
      if (!parsedAny) {
        // 非 JSONL（例如 CSV/TSV）降级按纯文本扫描
        addTextTokens(content, sourceNumbers, sourceCjkNumbers);
        return;
      }
    }
  }
}

function collectVerifiedAnalysisArtifact(absPath, pools) {
  if (!existsSync(absPath) || !statSync(absPath).isFile()) return false;
  if (looksBinaryHeader(absPath)) return false;
  const content = readFileSync(absPath, 'utf8');
  const ext = extname(absPath).toLowerCase();
  if (ext === '.json') {
    try {
      const doc = JSON.parse(content);
      walkStructuredValue(doc, { ...pools, recordVerified: true });
      return true;
    } catch {
      addTextTokens(content, pools.sourceNumbers, pools.sourceCjkNumbers);
      return true;
    }
  }
  if (ext === '.jsonl') {
    extractJsonlContent(content, { ...pools, recordVerified: true });
    return true;
  }
  addTextTokens(content, pools.sourceNumbers, pools.sourceCjkNumbers);
  return true;
}

function collectSourceNumbers(sourceIndexPath) {
  const absIdx = resolve(sourceIndexPath);
  if (!existsSync(absIdx)) cliFail(`找不到来源索引：${absIdx}`);
  let srcDoc;
  try {
    srcDoc = JSON.parse(readFileSync(absIdx, 'utf8'));
  } catch (e) {
    cliFail(`来源索引不是合法 JSON：${e.message}`);
  }
  if (!srcDoc || !Array.isArray(srcDoc.sources)) {
    cliFail(`来源索引缺少 sources 数组：${absIdx}`);
  }

  const indexDir = dirname(absIdx);
  const sourceRoot = resolve(indexDir, srcDoc.source_root || '.');
  const sourceNumbers = new Set();
  const sourceCjkNumbers = new Set();
  const verifiedNumbers = new Set();
  const pools = { sourceNumbers, sourceCjkNumbers, verifiedNumbers };
  const readableSources = [];
  const skippedSources = [];

  for (const s of srcDoc.sources) {
    const status = s.coverage?.status;
    if (status === 'unread' || status === 'excluded') {
      skippedSources.push({ source_id: s.source_id, reason: status });
      continue;
    }
    if (s.provenance === 'summary') {
      skippedSources.push({ source_id: s.source_id, reason: 'summary_provenance' });
      continue;
    }

    const mode = s.audit_layer?.mode || 'source_file';
    if (mode === 'verified_analysis') {
      const artifacts = Array.isArray(s.audit_layer?.analysis_artifacts) ? s.audit_layer.analysis_artifacts : [];
      let loadedAny = false;
      for (const art of artifacts) {
        const rel = typeof art === 'string' ? art : art?.path;
        if (!rel) continue;
        if (collectVerifiedAnalysisArtifact(resolve(indexDir, rel), pools)) {
          loadedAny = true;
        }
      }
      if (loadedAny) readableSources.push(s.source_id);
      else skippedSources.push({ source_id: s.source_id, reason: 'verified_analysis_artifacts_missing' });
      continue;
    }

    let targetPath = null;
    if (mode === 'source_file') {
      targetPath = s.origin?.path ? resolve(sourceRoot, s.origin.path) : null;
    } else {
      targetPath = s.audit_layer?.path ? resolve(indexDir, s.audit_layer.path) : null;
    }
    if (!targetPath || !existsSync(targetPath) || !statSync(targetPath).isFile()) {
      skippedSources.push({
        source_id: s.source_id,
        reason: mode === 'source_file' ? 'origin_file_absent' : 'audit_layer_missing',
      });
      continue;
    }
    if (looksBinaryHeader(targetPath)) {
      skippedSources.push({
        source_id: s.source_id,
        reason: mode === 'source_file' ? 'binary_without_audit_companion' : 'binary_file',
      });
      continue;
    }
    const content = readFileSync(targetPath, 'utf8');
    readableSources.push(s.source_id);
    if (mode === 'normalized_corpus' || mode === 'normalized_table' || extname(targetPath).toLowerCase() === '.jsonl') {
      extractJsonlContent(content, { ...pools, recordVerified: false });
    } else {
      addTextTokens(content, sourceNumbers, sourceCjkNumbers);
    }
  }

  return {
    sourceNumbers,
    sourceCjkNumbers,
    verifiedNumbers: [...verifiedNumbers],
    meta: {
      path: absIdx,
      index_sha256: srcDoc.index_sha256 ?? null,
      readable_sources: readableSources,
      skipped_sources: skippedSources,
    },
  };
}

function approxMatches(actual, target, decimals, { allowZeroDecimalRound = false } = {}) {
  if (!Number.isFinite(actual) || !Number.isFinite(target)) return false;
  if (Math.abs(actual - target) <= 1e-9) return true;
  if (Number.isInteger(actual)) return false;
  if (decimals >= 1 && decimals <= 2) {
    const tol = 0.5 * (10 ** (-decimals)) + 1e-9;
    return Math.abs(actual - target) <= tol;
  }
  if (decimals === 0 && allowZeroDecimalRound) {
    return Math.abs(actual - target) <= 0.5 + 1e-9;
  }
  return false;
}

function matchesVerifiedPool(numVal, unit, decimals, verifiedNumbers) {
  for (const v of verifiedNumbers) {
    if (unit === 'pct') {
      // 0.65 <-> 65% 或 65 <-> 65%
      if (approxMatches(v * 100, numVal, decimals, { allowZeroDecimalRound: true })) return true;
      if (approxMatches(v, numVal, decimals, { allowZeroDecimalRound: true })) return true;
    } else if (unit === 'wan') {
      // 12000 <-> 1.2万 或 1.2 <-> 1.2万
      if (approxMatches(v / 1e4, numVal, decimals, { allowZeroDecimalRound: false })) return true;
      if (approxMatches(v, numVal, decimals, { allowZeroDecimalRound: false })) return true;
    } else if (unit === 'yi') {
      if (approxMatches(v / 1e8, numVal, decimals, { allowZeroDecimalRound: false })) return true;
      if (approxMatches(v, numVal, decimals, { allowZeroDecimalRound: false })) return true;
    } else if (unit === 'qian') {
      if (approxMatches(v / 1e3, numVal, decimals, { allowZeroDecimalRound: false })) return true;
      if (approxMatches(v, numVal, decimals, { allowZeroDecimalRound: false })) return true;
    } else {
      // 无单位裸数：精确值、1–2 位舍入，或比例 0<|v|<1 的百分数等价（如表格列 "占比(%) | 65"）
      if (approxMatches(v, numVal, decimals, { allowZeroDecimalRound: false })) return true;
      if (Math.abs(v) > 0 && Math.abs(v) < 1) {
        if (approxMatches(v * 100, numVal, decimals, { allowZeroDecimalRound: false })) return true;
      }
    }
  }
  return false;
}

function isCandidateMatchedInSources(cand, collected) {
  if (cand.matched.includes('number')) {
    const raw = cand.surface.replace(/,/g, '');
    if (collected.sourceNumbers.has(raw)) return true;
    const numVal = Number(raw);
    if (Number.isFinite(numVal)) {
      if (collected.sourceNumbers.has(String(numVal))) return true;
      const dot = raw.indexOf('.');
      const decimals = dot >= 0 ? raw.length - dot - 1 : 0;
      if (collected.verifiedNumbers.length > 0) {
        if (matchesVerifiedPool(numVal, cand._unit || 'none', decimals, collected.verifiedNumbers)) {
          return true;
        }
      }
    }
    return false;
  }
  if (cand.matched.includes('cjk-number')) {
    const norm = cand.surface.replace(/\s+/g, '');
    if (collected.sourceCjkNumbers.has(norm)) return true;
    if (collected.verifiedNumbers.length > 0) {
      const parsed = parseCjkNumberValue(norm);
      if (parsed && matchesVerifiedPool(parsed.numVal, parsed.unit, parsed.decimals, collected.verifiedNumbers)) {
        return true;
      }
    }
    return false;
  }
  return true;
}

function maskRange(chars, start, end) {
  for (let i = start; i < end && i < chars.length; i += 1) {
    chars[i] = ' ';
  }
}

function maskMarkdownNoise(line) {
  const chars = [...line];

  // 1. 行内代码（支持多反引号）
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    let openLen = 0;
    while (i + openLen < line.length && line[i + openLen] === '`') openLen += 1;
    let j = i + openLen;
    let closeStart = -1;
    while (j < line.length) {
      if (line[j] !== '`') {
        j += 1;
        continue;
      }
      let runLen = 0;
      while (j + runLen < line.length && line[j + runLen] === '`') runLen += 1;
      if (runLen === openLen) {
        closeStart = j;
        break;
      }
      j += runLen;
    }
    if (closeStart !== -1) {
      maskRange(chars, i, closeStart + openLen);
      i = closeStart + openLen;
    } else {
      i += openLen;
    }
  }

  // 2. HTML 注释 <!-- ... -->
  for (const m of line.matchAll(/<!--[\s\S]*?-->/g)) {
    maskRange(chars, m.index, m.index + m[0].length);
  }

  // 3. Markdown 图片与链接目标路径/URL：![alt](target) / [label](target)
  const maskedSoFar = chars.join('');
  let cursor = 0;
  while (cursor < maskedSoFar.length) {
    const bracketClose = maskedSoFar.indexOf('](', cursor);
    if (bracketClose === -1) break;
    // 确认前面存在对应的 [
    const bracketOpen = maskedSoFar.lastIndexOf('[', bracketClose);
    if (bracketOpen === -1) {
      cursor = bracketClose + 2;
      continue;
    }
    // 找匹配的右括号（允许一层嵌套括号，如 Wikipedia URL）
    let p = bracketClose + 2;
    let depth = 1;
    while (p < maskedSoFar.length && depth > 0) {
      const ch = maskedSoFar[p];
      if (ch === '\\') {
        p += 2;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      p += 1;
    }
    if (depth === 0) {
      // 屏蔽 (target) 部分
      maskRange(chars, bracketClose + 1, p);
      cursor = p;
    } else {
      cursor = bracketClose + 2;
    }
  }

  // 4. 尖括号自动链接 <https://...>
  for (const m of chars.join('').matchAll(/<https?:\/\/[^>\s]+>/g)) {
    maskRange(chars, m.index, m.index + m[0].length);
  }

  // 5. ATX 标题序号前缀（如 "# 1. ", "## 2.3 ", "### 3、"）
  const headStr = chars.join('');
  const headMatch = headStr.match(ATX_HEADING_ORDINAL);
  if (headMatch) {
    maskRange(chars, 0, headMatch[1].length);
  }

  return chars.join('');
}

function frontmatterEndLine(lines) {
  if (!lines.length || lines[0].trimEnd() !== '---') return -1;
  const limit = Math.min(lines.length, 60);
  for (let i = 1; i < limit; i += 1) {
    if (lines[i].trimEnd() === '---') return i;
  }
  return -1;
}

export async function runSurfaceCommand(argv) {
  const parsed = parseStrictArgs(argv, {
    booleans: ['--text'],
    values: ['--out', '--source-index'],
  });
  if (parsed.help) return { code: 0, stdout: SURFACE_HELP.trimEnd() };
  const file = parsed.positionals[0];
  if (!file) cliFail('用法：node fact-check.mjs surface <成品> [--source-index <source-index.json>] [--out <surface.json>] [--text]');

  const abs = resolve(file);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    cliFail(`找不到成品：${abs}`);
  }
  const text = Boolean(parsed.flags['--text']);
  const outPath = strFlag(parsed.flags, '--out') ?? null;
  const sourceIndexPath = strFlag(parsed.flags, '--source-index') ?? null;

  const artifactSha = await sha256FileStream(abs);
  const raw = readFileSync(abs, 'utf8');
  const lines = raw.split('\n');
  const fmEnd = frontmatterEndLine(lines);
  const isMd = isMarkdownPath(abs);
  const rawCandidates = [];
  let seq = 0;
  let openFence = null;

  lines.forEach((rawLine, i) => {
    if (i <= fmEnd) return;
    if (isMd) {
      if (openFence) {
        const close = rawLine.match(FENCE_CLOSE_RE);
        if (close && close[1][0] === openFence.char && close[1].length >= openFence.len) {
          openFence = null;
        }
        return;
      }
      const fence = rawLine.match(FENCE_OPEN_RE);
      if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
        openFence = { char: fence[1][0], len: fence[1].length };
        return;
      }
    }

    const lineNo = i + 1;
    if (rawLine.trim() === '') return;
    const scanLine = isMd ? maskMarkdownNoise(rawLine) : rawLine;
    if (scanLine.trim() === '') return;

    const seen = new Set();
    const push = (surface, matched, classHint, unit = 'none') => {
      const key = `${lineNo}|${surface.replace(/[「」“”"'【】\[\]\s]/g, '')}`;
      if (seen.has(key)) return;
      seen.add(key);
      seq += 1;
      rawCandidates.push({
        id: `c${seq}`,
        surface,
        location: { line: lineNo },
        matched: [matched],
        class_hint: classHint,
        context: rawLine.trim(),
        _unit: unit,
      });
    };

    const ordinal = scanLine.match(LIST_ORDINAL);
    const ordinalEnd = ordinal ? ordinal[0].length : -1;
    for (const m of scanLine.matchAll(NUMBER)) {
      if (ordinalEnd >= 0 && m.index < ordinalEnd) continue;
      const unit = detectUnitAfter(scanLine, m.index + m[0].length);
      push(m[0], 'number', classifyWindow(scanLine, m.index, m[0].length, { allowYear: true }), unit);
    }
    for (const m of scanLine.matchAll(QUOTED)) push(m[1], 'quoted-text', 'quoted');
    for (const m of scanLine.matchAll(STRONG)) push(m[1], 'strength', null);
    for (const m of scanLine.matchAll(CJK_NUM)) {
      push(m[1], 'cjk-number', classifyWindow(scanLine, m.index, m[0].length));
    }
  });

  let unmatchedInSources;
  let sourceIndexMeta;
  if (sourceIndexPath) {
    const collected = collectSourceNumbers(sourceIndexPath);
    sourceIndexMeta = collected.meta;
    unmatchedInSources = rawCandidates
      .filter((c) => (c.matched.includes('number') || c.matched.includes('cjk-number')) && !isCandidateMatchedInSources(c, collected))
      .map((c) => ({
        id: c.id,
        surface: c.surface,
        line: c.location.line,
        matched: c.matched[0],
        class_hint: c.class_hint,
        context: c.context,
      }));
  }

  const candidates = rawCandidates.map(({ _unit, ...rest }) => rest);

  const baseReport = {
    artifact: { path: abs, sha256: artifactSha, lines: lines.length },
    counts: {
      candidates: candidates.length,
      with_class: candidates.filter((c) => c.class_hint).length,
      ...(unmatchedInSources !== undefined ? { unmatched_in_sources: unmatchedInSources.length } : {}),
    },
    ...(sourceIndexMeta ? { source_index: sourceIndexMeta } : {}),
    candidates,
    ...(unmatchedInSources !== undefined ? { unmatched_in_sources: unmatchedInSources } : {}),
  };
  const surfaceSha = sha256(canonical({ ...baseReport, surface_sha256: null }));
  const report = { ...baseReport, surface_sha256: surfaceSha };

  const linesOut = [];
  if (text) {
    linesOut.push(`${abs}`);
    linesOut.push(`${lines.length} 行，${candidates.length} 个候选，surface_sha256=${surfaceSha}`);
    for (const c of candidates) {
      linesOut.push(`  行 ${String(c.location.line).padStart(4)}  [${c.matched[0]}${c.class_hint ? '/' + c.class_hint : ''}]  ${c.surface}`);
    }
    if (unmatchedInSources) {
      linesOut.push(`\n孤儿数字（可读来源全文未出现）：${unmatchedInSources.length} 个`);
      for (const u of unmatchedInSources) {
        linesOut.push(`  ${u.id} 行 ${u.line} [${u.matched}/${u.class_hint}] ${u.surface}`);
      }
      if (sourceIndexMeta.skipped_sources.length) {
        linesOut.push(`已跳过不可读/未读/摘要来源：${sourceIndexMeta.skipped_sources.map((s) => `${s.source_id}(${s.reason})`).join(', ')}`);
      }
    }
  }
  if (outPath) {
    writeFileSync(resolve(outPath), JSON.stringify(report, null, 2) + '\n', 'utf8');
    if (text) linesOut.push(`已写入 ${resolve(outPath)}`);
  }

  return { code: 0, stdout: text ? linesOut.join('\n') : JSON.stringify(report, null, 2) };
}
