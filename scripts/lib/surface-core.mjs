/**
 * 极简阿拉伯数字预扫与孤儿数字差分核心深模块（fact-surface/2.0.0）。
 *
 * 覆盖：
 * - 排除 provenance=unverified_summary 与 unread / excluded 来源，并复用来源台账权威 DAG 血统遍历；
 * - 消费全部合法可读来源与 verified_analysis 产物；
 * - 扫描 Markdown 成品时按 UTF-16 偏移安全屏蔽文档头、多行代码块、行内代码、HTML 注释、链接/图片目标、自动链接、ATX 标题序号与列表序号；
 * - 仅输出阿拉伯数字差分清单与规范化 surface_sha256（无自然语言启发式与中文数词正则）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { atomicWriteFile } from './atomic-io.mjs';
import { cliFail, parseStrictArgs, strFlag } from './cli-args.mjs';
import {
  computeSurfaceSha256,
  isMarkdownPath,
  looksBinaryHeader,
  sha256FileStream,
} from './json-hash.mjs';
import {
  CURRENT_CONTRACT_VERSION,
  VALID_PROVENANCES,
  inspectVerifiedAnalysisUpstream,
} from './source-index-core.mjs';

export const SURFACE_CONTRACT_VERSION = 'fact-surface/2.0.0';

export const SURFACE_HELP = `用法：
  node fact-check.mjs surface <成品> [--source-index <source-index.json>] [--out <surface.json>] [--text]

对成品执行精确阿拉伯数字预扫并生成 surface_sha256（fact-surface/2.0.0）；
传入 --source-index 时对照合法可读来源与 verified_analysis（排除 unverified_summary / unread / excluded）检测孤儿数字。
`;

const NUM_CORE = String.raw`(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?`;
const NUM_TRAIL = String.raw`(?![0-9_]|\.\d|(?:(?![kKwW](?![A-Za-z0-9_]))[A-Za-z]))`;
export const NUMBER_RE = new RegExp(
  `(?:(?<![A-Za-z0-9_.\\-−%％])[-−]${NUM_CORE}|(?<![A-Za-z0-9_.])(?<![A-Za-z_][A-Za-z0-9_.]*[-−])${NUM_CORE})${NUM_TRAIL}`,
  'g',
);

const LIST_ORDINAL = /^\s*\d+[.、)]\s/;
const ATX_HEADING_ORDINAL = /^(\s*#{1,6}\s+(?:\d{1,3}(?:\.\d{1,3})+[.、):：]?|\d{1,3}[.、):：]|\(\d{1,3}\)|（\d{1,3}）)\s*)/;
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const AUTOLINK_RE = /<https?:\/\/[^>\s]+>/g;
const COMPANION_MARKER_LINE_RE = /^\s*=== (?:PAGE \d+|DOCUMENT) ===\s*$/;

const TECHNICAL_KEY_SUFFIXES = [
  '_id', '_ids', '_sha256', '_hash', '_md5', '_sha1',
  '_checksum', '_digest', '_at', '_version', '_path', '_file',
];

const UNIVERSAL_TECHNICAL_KEYS = new Set([
  'id', 'uid', 'uuid',
  'sha256', 'hash', 'md5', 'sha1', 'digest', 'checksum',
  'timestamp', 'locator', 'line', 'line_no', 'row_index', 'source_row',
]);

function isTechnicalKey(key) {
  if (typeof key !== 'string') return false;
  const lower = key.toLowerCase();
  if (UNIVERSAL_TECHNICAL_KEYS.has(lower)) return true;
  return TECHNICAL_KEY_SUFFIXES.some((suffix) => lower.endsWith(suffix));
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

const UNIT_SCALE = Object.freeze({
  none: 1,
  pct: 0.01,
  qian: 1e3,
  wan: 1e4,
  yi: 1e8,
});

function createSourcePool() {
  return {
    exactKeys: new Set(),
    entries: [],
  };
}

function addPoolEntry(pool, value, unit = 'none') {
  if (!Number.isFinite(value)) return;
  const normVal = Object.is(value, -0) ? 0 : value;
  const key = `${unit}:${normVal}`;
  if (pool.exactKeys.has(key)) return;
  pool.exactKeys.add(key);
  const base = unit === 'pct' ? normVal / 100 : normVal * (UNIT_SCALE[unit] ?? 1);
  pool.entries.push({ value: normVal, unit, base });
}

function addTextTokens(text, pool) {
  for (const line of text.split(/\r?\n/)) {
    if (COMPANION_MARKER_LINE_RE.test(line)) continue;
    for (const m of line.matchAll(NUMBER_RE)) {
      const raw = m[0].replace(/,/g, '').replace(/^−/, '-');
      const num = Number(raw);
      if (!Number.isFinite(num)) continue;
      const unit = detectUnitAfter(line, m.index + m[0].length);
      addPoolEntry(pool, num, unit);
    }
  }
}

function walkStructuredValue(node, pool) {
  if (node === null || node === undefined) return;
  if (typeof node === 'number') {
    addPoolEntry(pool, node, 'none');
    return;
  }
  if (typeof node === 'string') {
    addTextTokens(node, pool);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      walkStructuredValue(item, pool);
    }
    return;
  }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (isTechnicalKey(k)) continue;
      walkStructuredValue(v, pool);
    }
  }
}

function extractJsonlContent(content, pool) {
  const lines = content.split(/\r?\n/);
  let parsedAny = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      parsedAny = true;
      walkStructuredValue(obj, pool);
    } catch {
      if (!parsedAny) {
        addTextTokens(content, pool);
        return;
      }
    }
  }
}

function collectVerifiedAnalysisArtifact(absPath, pool) {
  if (!existsSync(absPath) || !statSync(absPath).isFile()) return false;
  if (looksBinaryHeader(absPath)) return false;
  const content = readFileSync(absPath, 'utf8');
  const ext = extname(absPath).toLowerCase();
  if (ext === '.json') {
    try {
      walkStructuredValue(JSON.parse(content), pool);
      return true;
    } catch {
      addTextTokens(content, pool);
      return true;
    }
  }
  if (ext === '.jsonl') {
    extractJsonlContent(content, pool);
    return true;
  }
  addTextTokens(content, pool);
  return true;
}

async function collectSourceNumbers(sourceIndexPath, cwd = process.cwd()) {
  const absIdx = resolve(cwd, sourceIndexPath);
  if (!existsSync(absIdx)) cliFail(`找不到来源台账：${absIdx}`);
  let srcDoc;
  try {
    srcDoc = JSON.parse(readFileSync(absIdx, 'utf8'));
  } catch (e) {
    cliFail(`来源台账不是合法 JSON：${e.message}`);
  }
  if (!srcDoc || !Array.isArray(srcDoc.sources)) {
    cliFail(`来源台账缺少 sources 数组：${absIdx}`);
  }
  if (srcDoc.contract_version !== CURRENT_CONTRACT_VERSION) {
    cliFail(
      `unsupported_contract_version: 不支持的来源台账契约版本 ${JSON.stringify(srcDoc.contract_version)}；仅支持 ${CURRENT_CONTRACT_VERSION}，请将该台账升级至 ${CURRENT_CONTRACT_VERSION}`,
    );
  }

  const indexDir = dirname(absIdx);
  const sourceRoot = resolve(indexDir, srcDoc.source_root || '.');
  const pool = createSourcePool();
  const readableSources = [];
  const skippedSources = [];

  for (const s of srcDoc.sources) {
    const status = s.coverage?.status;
    if (status === 'unread' || status === 'excluded') {
      skippedSources.push({ source_id: s.source_id, reason: status });
      continue;
    }
    const mode = s.audit_layer?.mode || 'source_file';
    if (typeof s.provenance !== 'string' || !VALID_PROVENANCES.has(s.provenance)) {
      cliFail(
        `invalid_provenance_enum: 来源 ${JSON.stringify(s.source_id)} 缺少或使用了非法 provenance=${JSON.stringify(s.provenance)}；${CURRENT_CONTRACT_VERSION} 仅允许 source | verified_derived | unverified_summary`,
      );
    }
    if (s.provenance === 'unverified_summary') {
      skippedSources.push({ source_id: s.source_id, reason: 'unverified_summary_provenance' });
      continue;
    }

    if (mode === 'verified_analysis') {
      const upCheck = await inspectVerifiedAnalysisUpstream(srcDoc, absIdx, s);
      if (!upCheck.eligible) {
        skippedSources.push({ source_id: s.source_id, reason: upCheck.reason });
        continue;
      }

      const artifacts = Array.isArray(s.audit_layer?.artifacts) ? s.audit_layer.artifacts : [];
      let loadedAny = false;
      for (const art of artifacts) {
        const rel = art?.path;
        if (!rel) continue;
        if (collectVerifiedAnalysisArtifact(resolve(indexDir, rel), pool)) {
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
    const ext = extname(targetPath).toLowerCase();
    if (mode === 'normalized_corpus' || mode === 'normalized_table' || ext === '.jsonl') {
      extractJsonlContent(content, pool);
    } else if (ext === '.json') {
      try {
        walkStructuredValue(JSON.parse(content), pool);
      } catch {
        addTextTokens(content, pool);
      }
    } else {
      addTextTokens(content, pool);
    }
  }

  return {
    pool,
    meta: {
      path: absIdx,
      index_sha256: srcDoc.index_sha256 ?? null,
      readable_sources: readableSources,
      skipped_sources: skippedSources,
    },
  };
}

function exactTol(a, b = a) {
  return Math.max(1e-9, Math.max(Math.abs(a), Math.abs(b)) * 1e-12);
}

function isEffectivelyInteger(x) {
  return Math.abs(x - Math.round(x)) <= exactTol(x);
}

function approxMatches(actual, target, decimals, { allowZeroDecimalRound = false } = {}) {
  if (!Number.isFinite(actual) || !Number.isFinite(target)) return false;
  if ((actual > 0 && target < 0) || (actual < 0 && target > 0)) return false;
  if (Math.abs(actual - target) <= exactTol(actual, target)) return true;
  if (isEffectivelyInteger(actual)) return false;
  if (decimals >= 1 && decimals <= 2) {
    const step = 10 ** (-decimals);
    if (Math.abs(actual) < step - 1e-12) return false;
    return Math.abs(actual - target) <= 0.5 * step + exactTol(actual, target);
  }
  if (decimals === 0 && allowZeroDecimalRound) {
    if (Math.abs(actual) < 1 - 1e-12) return false;
    return Math.abs(actual - target) <= 0.5 + exactTol(actual, target);
  }
  return false;
}

function matchesSourcePool(numVal, unit, decimals, pool) {
  const normVal = Object.is(numVal, -0) ? 0 : numVal;
  if (pool.exactKeys.has(`${unit}:${normVal}`)) return true;

  for (const s of pool.entries) {
    if (unit === 'pct') {
      if (s.unit === 'pct') {
        if (approxMatches(s.value, normVal, decimals, { allowZeroDecimalRound: true })) return true;
      } else if (s.unit === 'none') {
        if (Math.abs(s.value) > 0 && Math.abs(s.value) < 1) {
          if (approxMatches(s.value * 100, normVal, decimals, { allowZeroDecimalRound: true })) return true;
        }
        if (approxMatches(s.value, normVal, decimals, { allowZeroDecimalRound: true })) return true;
      }
    } else if (unit === 'qian' || unit === 'wan' || unit === 'yi') {
      if (s.unit !== 'pct') {
        const scaled = s.base / UNIT_SCALE[unit];
        if (approxMatches(scaled, normVal, decimals, { allowZeroDecimalRound: false })) return true;
        if (s.unit === 'none') {
          if (approxMatches(s.value, normVal, decimals, { allowZeroDecimalRound: false })) return true;
        }
      }
    } else if (s.unit === 'pct') {
      if (approxMatches(s.base, normVal, decimals, { allowZeroDecimalRound: false })) return true;
      if (approxMatches(s.value, normVal, decimals, { allowZeroDecimalRound: false })) return true;
    } else {
      if (approxMatches(s.base, normVal, decimals, { allowZeroDecimalRound: false })) return true;
      if (s.unit !== 'none') {
        if (approxMatches(s.value, normVal, decimals, { allowZeroDecimalRound: false })) return true;
      } else if (Math.abs(s.value) > 0 && Math.abs(s.value) < 1) {
        if (approxMatches(s.value * 100, normVal, decimals, { allowZeroDecimalRound: false })) return true;
      }
    }
  }
  return false;
}

function isNumberMatchedInSources(item, collected) {
  const raw = item.surface.replace(/,/g, '').replace(/^−/, '-');
  const numVal = Number(raw);
  if (!Number.isFinite(numVal)) return false;
  const dot = raw.indexOf('.');
  const decimals = dot >= 0 ? raw.length - dot - 1 : 0;
  return matchesSourcePool(numVal, item.unit || 'none', decimals, collected.pool);
}

function maskRange(chars, start, end) {
  for (let i = start; i < end && i < chars.length; i += 1) {
    chars[i] = ' ';
  }
}

function maskMarkdownNoise(line) {
  // Strictly operate on UTF-16 code units so regex match.index and indexOf offsets never drift on Emoji surrogate pairs
  const chars = line.split('');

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
  for (const m of line.matchAll(HTML_COMMENT_RE)) {
    maskRange(chars, m.index, m.index + m[0].length);
  }

  // 3. Markdown 图片与链接目标路径/URL：![alt](target) / [label](target)
  const maskedSoFar = chars.join('');
  let cursor = 0;
  while (cursor < maskedSoFar.length) {
    const bracketClose = maskedSoFar.indexOf('](', cursor);
    if (bracketClose === -1) break;
    const bracketOpen = maskedSoFar.lastIndexOf('[', bracketClose);
    if (bracketOpen === -1) {
      cursor = bracketClose + 2;
      continue;
    }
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
      maskRange(chars, bracketClose + 1, p);
      cursor = p;
    } else {
      cursor = bracketClose + 2;
    }
  }

  // 4. 尖括号自动链接 <https://...>
  for (const m of chars.join('').matchAll(AUTOLINK_RE)) {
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

export async function runSurfaceCommand(argv, options = {}) {
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const parsed = parseStrictArgs(argv, {
    booleans: ['--text'],
    values: ['--out', '--source-index'],
  });
  if (parsed.help) return { code: 0, stdout: SURFACE_HELP.trimEnd() };
  const file = parsed.positionals[0];
  if (!file) cliFail('用法：node fact-check.mjs surface <成品> [--source-index <source-index.json>] [--out <surface.json>] [--text]');

  const abs = resolve(cwd, file);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    cliFail(`找不到成品：${abs}`);
  }
  const text = Boolean(parsed.flags['--text']);
  const outPath = strFlag(parsed.flags, '--out') ?? null;
  const sourceIndexPath = strFlag(parsed.flags, '--source-index') ?? null;

  const artifactSha = await sha256FileStream(abs);
  const raw = readFileSync(abs, 'utf8');
  const lines = raw.split(/\r?\n/);
  const fmEnd = frontmatterEndLine(lines);
  const isMd = isMarkdownPath(abs);
  const scannedNumbers = [];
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
    const ordinal = scanLine.match(LIST_ORDINAL);
    const ordinalEnd = ordinal ? ordinal[0].length : -1;
    for (const m of scanLine.matchAll(NUMBER_RE)) {
      if (ordinalEnd >= 0 && m.index < ordinalEnd) continue;
      const surface = m[0];
      const unit = detectUnitAfter(scanLine, m.index + surface.length);
      const key = `${lineNo}|${surface}|${unit}`;
      if (seen.has(key)) continue;
      seen.add(key);
      seq += 1;
      scannedNumbers.push({
        id: `n${seq}`,
        surface,
        line: lineNo,
        unit,
        context: rawLine.trim(),
      });
    }
  });

  let unmatchedInSources;
  let sourceIndexMeta;
  if (sourceIndexPath) {
    const collected = await collectSourceNumbers(sourceIndexPath, cwd);
    sourceIndexMeta = collected.meta;
    let uSeq = 0;
    unmatchedInSources = scannedNumbers
      .filter((item) => !isNumberMatchedInSources(item, collected))
      .map((item) => {
        uSeq += 1;
        return {
          id: `u${uSeq}`,
          surface: item.surface,
          line: item.line,
          unit: item.unit,
          context: item.context,
        };
      });
  }

  const baseReport = sourceIndexMeta
    ? {
      contract_version: SURFACE_CONTRACT_VERSION,
      artifact: { path: abs, sha256: artifactSha, lines: lines.length },
      source_index: sourceIndexMeta,
      counts: {
        numbers_scanned: scannedNumbers.length,
        unmatched_in_sources: unmatchedInSources.length,
      },
      unmatched_in_sources: unmatchedInSources,
    }
    : {
      contract_version: SURFACE_CONTRACT_VERSION,
      artifact: { path: abs, sha256: artifactSha, lines: lines.length },
      counts: {
        numbers_scanned: scannedNumbers.length,
      },
      numbers: scannedNumbers,
    };

  const surfaceSha = computeSurfaceSha256(baseReport);
  const report = { ...baseReport, surface_sha256: surfaceSha };

  const linesOut = [];
  if (text) {
    linesOut.push(`${abs}`);
    if (unmatchedInSources !== undefined) {
      linesOut.push(`${lines.length} 行，扫描 ${scannedNumbers.length} 个数字，孤儿 ${unmatchedInSources.length} 个，surface_sha256=${surfaceSha}`);
      linesOut.push(`\n孤儿数字（可读来源全文未出现）：${unmatchedInSources.length} 个`);
      for (const u of unmatchedInSources) {
        linesOut.push(`  ${u.id} 行 ${String(u.line).padStart(4)}  [${u.unit}]  ${u.surface}`);
      }
      if (sourceIndexMeta.skipped_sources.length) {
        linesOut.push(`已跳过不可读/未读/摘要来源：${sourceIndexMeta.skipped_sources.map((s) => `${s.source_id}(${s.reason})`).join(', ')}`);
      }
    } else {
      linesOut.push(`${lines.length} 行，扫描 ${scannedNumbers.length} 个数字，surface_sha256=${surfaceSha}`);
      for (const n of scannedNumbers) {
        linesOut.push(`  ${n.id} 行 ${String(n.line).padStart(4)}  [${n.unit}]  ${n.surface}`);
      }
    }
  }
  if (outPath) {
    const absOut = resolve(cwd, outPath);
    atomicWriteFile(absOut, JSON.stringify(report, null, 2) + '\n');
    if (text) linesOut.push(`已写入 ${absOut}`);
  }

  return { code: 0, stdout: text ? linesOut.join('\n') : JSON.stringify(report, null, 2) };
}
