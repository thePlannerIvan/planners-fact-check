import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';

/**
 * 规范化 JSON：键排序、无空白，用于可复算的 index_sha256 与 surface_sha256。
 */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
export const sha256File = (p) => sha256(readFileSync(p));
export const isBlank = (v) => typeof v !== 'string' || v.trim() === '';
export const computeIndexSha256 = (doc) => sha256(canonical({ ...doc, index_sha256: null }));

const LEGACY_ANCHOR_RE = /<!--\s*(?:b:[0-9a-f]{6,12}|p:[A-Za-z0-9_.:/-]+)\s*-->/g;
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

function findInlineCodeRanges(line) {
  const ranges = [];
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
      ranges.push([i, closeStart + openLen]);
      i = closeStart + openLen;
    } else {
      i += openLen;
    }
  }
  return ranges;
}

function overlapsRange(start, end, ranges) {
  return ranges.some(([rStart, rEnd]) => start < rEnd && end > rStart);
}

/**
 * 剥离单行内（行内代码之外）的历史 `<!-- b:... -->` 与 `<!-- p:... -->` 锚点。
 */
export function stripLineLegacyAnchors(line) {
  const ranges = findInlineCodeRanges(line);
  const matches = [];
  for (const m of line.matchAll(LEGACY_ANCHOR_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    if (!overlapsRange(start, end, ranges)) {
      matches.push([start, end]);
    }
  }
  if (matches.length === 0) {
    return { stripped: line, onlyAnchors: false };
  }

  let remainder = '';
  let cursor = 0;
  for (const [start, end] of matches) {
    remainder += line.slice(cursor, start);
    cursor = end;
  }
  remainder += line.slice(cursor);
  if (/^[ \t]*$/.test(remainder)) {
    return { stripped: '', onlyAnchors: true };
  }

  let cur = line;
  for (let idx = matches.length - 1; idx >= 0; idx -= 1) {
    const [start, end] = matches[idx];
    const before = cur.slice(0, start);
    const after = cur.slice(end);
    if (/^[ \t]*$/.test(after)) {
      cur = before.replace(/[ \t]+$/, '');
    } else if (/^[ \t]*$/.test(before)) {
      cur = before + after.replace(/^[ \t]+/, '');
    } else if (/[ \t]$/.test(before) && /^[ \t]/.test(after)) {
      cur = before + after.replace(/^[ \t]+/, '');
    } else {
      cur = before + after;
    }
  }
  return { stripped: cur, onlyAnchors: false };
}

/**
 * 剥离 Markdown 代码围栏与行内代码之外的历史锚点（`<!-- b:... -->` / `<!-- p:... -->`），
 * 逐字保留 BOM、frontmatter、换行风格与末尾换行，使纯净文档与过渡锚点文档哈希完全一致。
 */
export function cleanMarkdownForHash(rawText) {
  const source = String(rawText ?? '');
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = source.slice(bom.length);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = text.endsWith('\n') || text.endsWith('\r');
  const lines = text.split(/\r?\n/);
  if (hadTrailingNewline && lines[lines.length - 1] === '') lines.pop();

  const out = [];
  let i = 0;
  if (lines[0]?.trim() === '---') {
    let frontEnd = -1;
    for (let j = 1; j < lines.length; j += 1) {
      if (lines[j].trim() === '---') {
        frontEnd = j;
        break;
      }
    }
    if (frontEnd !== -1) {
      for (let j = 0; j <= frontEnd; j += 1) out.push(lines[j]);
      i = frontEnd + 1;
    }
  }

  let openFence = null;
  for (; i < lines.length; i += 1) {
    const line = lines[i];
    if (openFence) {
      out.push(line);
      const close = line.match(FENCE_CLOSE_RE);
      if (close && close[1][0] === openFence.char && close[1].length >= openFence.len) {
        openFence = null;
      }
      continue;
    }
    const fence = line.match(FENCE_OPEN_RE);
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      openFence = { char: fence[1][0], len: fence[1].length };
      out.push(line);
      continue;
    }
    const { stripped, onlyAnchors } = stripLineLegacyAnchors(line);
    if (onlyAnchors) continue;
    out.push(stripped);
  }

  const body = out.join(eol);
  return `${bom}${body}${hadTrailingNewline && out.length > 0 ? eol : ''}`;
}

export function isMarkdownPath(filePath) {
  const ext = extname(String(filePath || '')).toLowerCase();
  return ext === '.md' || ext === '.markdown';
}

export function hashArtifactBuffer(filePath, rawBytes) {
  if (!isMarkdownPath(filePath)) return sha256(rawBytes);
  const cleaned = cleanMarkdownForHash(rawBytes.toString('utf8'));
  return sha256(Buffer.from(cleaned, 'utf8'));
}

export function hashArtifactFile(filePath) {
  return hashArtifactBuffer(filePath, readFileSync(filePath));
}
