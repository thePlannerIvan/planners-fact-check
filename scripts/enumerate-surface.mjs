#!/usr/bin/env node
/**
 * 枚举核对地图：从成品里抓出「会被读者当事实的东西」，并按需比对来源全文抓出孤儿数字。
 *
 * 用法：
 *   node enumerate-surface.mjs <成品> [--out <file>] [--source-index <source-index.json>] [--text]
 *
 * 它**只管枚举与字面比对，不做语义判断**。宁可多列：漏一个数字的代价是"这条永远没人查"，
 * 多列一个的代价只是模型多看一眼。列表序号（行首的 `1.` `2)`）不算事实，排除。
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import {
  canonical,
  hashArtifactBuffer,
  isMarkdownPath,
  sha256,
  stripLineLegacyAnchors,
} from './lib/json-hash.mjs';

// 数字：抓全部，不挑单位 —— 漏比噪贵
const NUMBER = /\d[\d,]*(?:\.\d+)?/g;
// 引号里的原话（中英引号都认）
const QUOTED = /[“"「『]([^”"」』\n]{4,})[”"」』]/g;
// 语气强度词：漂移常发生在这里（"可能"→"会"）
const STRONG = /(全部|全都|所有|一定|必然|唯一|首个|最[高低大快多好强]|从不|绝不|普遍|大多数|多数|主流|几乎|统统|无一|人人|100\s*[%％])/g;
// 方案数字 / 衍生数字的上下文线索（只是线索，裁定权在模型）
const PLANNED = /(预算|排期|目标|计划|预期|KPI|里程碑|投入|承诺)/;
const DERIVED = /(增长|提升|下降|降低|占比|达到|翻[倍番]|同比|环比|增幅|降幅|平均|合计|总共)/;
const LIST_ORDINAL = /^\s*\d+[.、)]\s/;
// 中文数字与成数：八成 / 三成 / 百分之八十 / 十几万 —— 阿拉伯数字之外最常见的一条漏网
const CJK_NUM = /(百分之[一二三四五六七八九十百零]+|[一二三四五六七八九十百千万亿几]+\s*(?:成|分之[一二三四五六七八九十]+|倍|万|亿))/g;

const BINARY_EXTS = new Set([
  '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tiff', '.ico',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.rtf',
  '.zip', '.gz', '.tar', '.rar', '.7z', '.mp4', '.mov', '.mkv', '.avi', '.mp3', '.wav', '.m4a',
]);

function parseArgs(argv) {
  let text = false;
  let outPath = null;
  let sourceIndexPath = null;
  let file = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--text') {
      text = true;
    } else if (a === '--out') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) {
        console.error('--out 缺少文件路径参数');
        process.exit(2);
      }
      outPath = val;
    } else if (a === '--source-index') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) {
        console.error('--source-index 缺少文件路径参数');
        process.exit(2);
      }
      sourceIndexPath = val;
    } else if (!a.startsWith('--') && !file) {
      file = a;
    }
  }
  return { text, outPath, sourceIndexPath, file };
}

function classifyWindow(line, index, len, { allowYear = false } = {}) {
  const token = line.slice(index, index + len);
  if (allowYear && /^(19|20)\d{2}$/.test(token)) return 'quoted';
  const win = line.slice(Math.max(0, index - 24), index + len + 24);
  if (PLANNED.test(win)) return 'planned';
  if (DERIVED.test(win)) return 'derived';
  return 'quoted';
}

function looksBinary(filePath) {
  if (BINARY_EXTS.has(extname(filePath).toLowerCase())) return true;
  const buf = readFileSync(filePath);
  return buf.subarray(0, 8192).includes(0);
}

function collectSourceNumbers(sourceIndexPath) {
  const absIdx = resolve(sourceIndexPath);
  if (!existsSync(absIdx)) {
    console.error(`找不到来源索引：${absIdx}`);
    process.exit(2);
  }
  let srcDoc;
  try {
    srcDoc = JSON.parse(readFileSync(absIdx, 'utf8'));
  } catch (e) {
    console.error(`来源索引不是合法 JSON：${e.message}`);
    process.exit(2);
  }
  if (!srcDoc || !Array.isArray(srcDoc.sources)) {
    console.error(`来源索引缺少 sources 数组：${absIdx}`);
    process.exit(2);
  }

  const indexDir = dirname(absIdx);
  const sourceRoot = resolve(indexDir, srcDoc.source_root || '.');
  const sourceNumbers = new Set();
  const readableSources = [];
  const skippedSources = [];

  for (const s of srcDoc.sources) {
    const status = s.coverage?.status;
    if (status === 'unread' || status === 'excluded') {
      skippedSources.push({ source_id: s.source_id, reason: status });
      continue;
    }
    const mode = s.audit_layer?.mode || 'source_file';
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
    if (looksBinary(targetPath)) {
      skippedSources.push({
        source_id: s.source_id,
        reason: mode === 'source_file' ? 'binary_without_audit_companion' : 'binary_file',
      });
      continue;
    }
    const content = readFileSync(targetPath, 'utf8');
    readableSources.push(s.source_id);
    for (const m of content.matchAll(NUMBER)) {
      sourceNumbers.add(m[0].replace(/,/g, ''));
    }
  }

  return {
    sourceNumbers,
    meta: {
      path: absIdx,
      index_sha256: srcDoc.index_sha256 ?? null,
      readable_sources: readableSources,
      skipped_sources: skippedSources,
    },
  };
}

const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

function frontmatterEndLine(lines) {
  if (!lines.length || lines[0].trimEnd() !== '---') return -1;
  const limit = Math.min(lines.length, 60);
  for (let i = 1; i < limit; i += 1) {
    if (lines[i].trimEnd() === '---') return i;
  }
  return -1;
}

function main() {
  const { text, outPath, sourceIndexPath, file } = parseArgs(process.argv.slice(2));
  if (!file) {
    console.error('用法：node enumerate-surface.mjs <成品> [--out <file>] [--source-index <source-index.json>] [--text]');
    process.exit(2);
  }
  const abs = resolve(file);
  if (!existsSync(abs)) {
    console.error(`找不到成品：${abs}`);
    process.exit(2);
  }
  const rawBytes = readFileSync(abs);
  const raw = rawBytes.toString('utf8');
  const lines = raw.split('\n');
  const fmEnd = frontmatterEndLine(lines);
  const isMd = isMarkdownPath(abs);
  const candidates = [];
  let seq = 0;
  let openFence = null;

  lines.forEach((rawLine, i) => {
    if (i <= fmEnd) return;
    let line = rawLine;
    if (isMd) {
      if (openFence) {
        const close = rawLine.match(FENCE_CLOSE_RE);
        if (close && close[1][0] === openFence.char && close[1].length >= openFence.len) {
          openFence = null;
        }
      } else {
        const fence = rawLine.match(FENCE_OPEN_RE);
        if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
          openFence = { char: fence[1][0], len: fence[1].length };
        } else {
          line = stripLineLegacyAnchors(rawLine).stripped;
        }
      }
    } else {
      line = stripLineLegacyAnchors(rawLine).stripped;
    }
    const lineNo = i + 1;
    if (line.trim() === '') return;
    const seen = new Set();
    const push = (surface, matched, classHint) => {
      // 去重键要把引号/空白抹掉：同一个词被两条规则各抓一次时（带引号与不带）应合成一处
      const key = `${lineNo}|${surface.replace(/[「」“”"'【】\[\]\s]/g, '')}`;
      if (seen.has(key)) return;
      seen.add(key);
      seq += 1;
      candidates.push({
        id: `c${seq}`,
        surface,
        location: { line: lineNo },
        matched: [matched],
        class_hint: classHint,
        context: line.trim(),
      });
    };

    // 1. 数字。只跳过行首序号本身，不跳过同一行里的其它数字
    const ordinal = line.match(LIST_ORDINAL);
    const ordinalEnd = ordinal ? ordinal[0].length : -1;
    for (const m of line.matchAll(NUMBER)) {
      if (ordinalEnd >= 0 && m.index < ordinalEnd) continue;
      push(m[0], 'number', classifyWindow(line, m.index, m[0].length, { allowYear: true }));
    }
    // 2. 引号里的原话
    for (const m of line.matchAll(QUOTED)) push(m[1], 'quoted-text', 'quoted');
    // 3. 语气强度词
    for (const m of line.matchAll(STRONG)) push(m[1], 'strength', null);
    // 4. 中文数字与成数：与阿拉伯数字一致只看 ±24 字符邻近窗口，避免整行远处词污染
    for (const m of line.matchAll(CJK_NUM)) {
      push(m[1], 'cjk-number', classifyWindow(line, m.index, m[0].length));
    }
  });

  let unmatchedInSources;
  let sourceIndexMeta;
  if (sourceIndexPath) {
    const collected = collectSourceNumbers(sourceIndexPath);
    sourceIndexMeta = collected.meta;
    unmatchedInSources = candidates
      .filter((c) => c.matched.includes('number') && !collected.sourceNumbers.has(c.surface.replace(/,/g, '')))
      .map((c) => ({
        id: c.id,
        surface: c.surface,
        line: c.location.line,
        class_hint: c.class_hint,
        context: c.context,
      }));
  }

  const baseReport = {
    artifact: { path: abs, sha256: hashArtifactBuffer(abs, rawBytes), lines: lines.length },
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

  if (text) {
    console.log(`${abs}`);
    console.log(`${lines.length} 行，${candidates.length} 个候选，surface_sha256=${surfaceSha}`);
    for (const c of candidates) {
      console.log(`  行 ${String(c.location.line).padStart(4)}  [${c.matched[0]}${c.class_hint ? '/' + c.class_hint : ''}]  ${c.surface}`);
    }
    if (unmatchedInSources) {
      console.log(`\n孤儿数字（可读来源全文未出现）：${unmatchedInSources.length} 个`);
      for (const u of unmatchedInSources) {
        console.log(`  ${u.id} 行 ${u.line} [${u.class_hint}] ${u.surface}`);
      }
      if (sourceIndexMeta.skipped_sources.length) {
        console.log(`已跳过不可读/未读来源：${sourceIndexMeta.skipped_sources.map((s) => `${s.source_id}(${s.reason})`).join(', ')}`);
      }
    }
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
  if (outPath) {
    writeFileSync(resolve(outPath), JSON.stringify(report, null, 2) + '\n', 'utf8');
    if (text) console.log(`已写入 ${resolve(outPath)}`);
  }
}

main();
