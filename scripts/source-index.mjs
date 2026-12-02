#!/usr/bin/env node
/**
 * 唯一来源台账写入 / 更新 / 盖章 / 校验 CLI（source-index/2.1.0）。
 *
 * 子命令：
 *   init <out.json> --source-root <dir>
 *   register <index.json> --id <source_id> --path <rel> --kind <kind> --role <role> --provenance <primary|secondary|press|summary> [...]
 *   register-batch <index.json> [--batch-file <path>] [--stamp] [--strict-files]
 *   blind-spot <index.json> [--source-id <id>] --scope <str> --reason <str> --impact <str> [--stamp]
 *   stamp <index.json> [--strict-files] [--text]
 *   validate <index.json> [--text] [--strict-files] [--stamp]
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { atomicWriteFile, withFileLock } from './lib/atomic-io.mjs';
import { isBlank, sha256, sha256File } from './lib/json-hash.mjs';
import {
  formatSourceIndexReport,
  validateSourceIndexDoc,
  validateSourceIndexFile,
} from './validate-source-index.mjs';

const VALID_KINDS = new Set(['document', 'workbook', 'corpus', 'image', 'media', 'other']);
const VALID_PROVENANCES = new Set(['primary', 'secondary', 'press', 'summary']);
const VALID_MODES = new Set(['source_file', 'audit_companion', 'normalized_table', 'normalized_corpus']);
const VALID_COVERAGES = new Set(['full', 'partial', 'sampled', 'excluded', 'unread']);
const SHA256_RE = /^[a-f0-9]{64}$/;

const HELP_TEXT = `用法：
  node source-index.mjs <子命令> [参数]
  node source-index.mjs <子命令> --help
  node source-index.mjs --help

子命令：
  init            初始化 source-index/2.1.0 骨架
  register        登记或更新单个来源条目
  register-batch  通过 JSON 数组批量原子登记来源条目（--batch-file 或 stdin）
  blind-spot      记录或更新研究盲区（blind_spots[]）
  stamp           校验台账并写入规范化 index_sha256
  validate        校验台账契约与文件指纹（可选 --strict-files / --stamp）
`;

const SUBCOMMAND_HELP = {
  init: `用法：node source-index.mjs init <index.json> --source-root <dir>\n\n初始化空白 source-index/2.1.0 台账并绑定相对 source_root。\n`,
  register: `用法：node source-index.mjs register <index.json> --id <id> --path <rel> --kind <kind> --role <str> --provenance <primary|secondary|press|summary> [选项]\n\n常用选项：\n  --coverage <full|partial|sampled|excluded|unread>  --scope <str> --reason <str> --impact <str>\n  --mode <source_file|audit_companion|normalized_table|normalized_corpus> --audit-path <rel>\n  --audit-method <str> --anchor-marks <str> --snapshot-sha256 <hex> --counts <json> --notes <str>\n  --stamp  --strict-files\n`,
  'register-batch': `用法：node source-index.mjs register-batch <index.json> [--batch-file <path>] [--stamp] [--strict-files]\n\n从 --batch-file 或标准输入读取 JSON 对象数组，原子校全量条目并批量写入；\n每个条目支持 id/source_id、path、kind、role、provenance、coverage、mode、audit_path 等字段。\n`,
  'blind-spot': `用法：node source-index.mjs blind-spot <index.json> [--source-id <id>] --scope <str> --reason <str> --impact <str> [--stamp] [--strict-files]\n\n新增或按 (source_id, scope) 覆盖更新一条盲区说明。\n`,
  stamp: `用法：node source-index.mjs stamp <index.json> [--strict-files] [--text]\n\n重新校验台账并将 canonical index_sha256 写回索引文件。\n`,
  validate: `用法：node source-index.mjs validate <index.json> [--text] [--strict-files] [--stamp]\n\n校验 source-index/2.1.0 结构、来源等级与文件指纹（--strict-files 检查磁盘一致性）。\n`,
};

class CliExit extends Error {
  constructor(code, { stdout = null, stderr = null } = {}) {
    super(stderr || stdout || `exit ${code}`);
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

function fail(message, code = 2) {
  throw new CliExit(code, { stderr: message });
}

function parseCliArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq >= 0) {
      flags[token.slice(0, eq)] = token.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[token] = next;
      i += 1;
    } else {
      flags[token] = true;
    }
  }
  return { flags, positionals };
}

function strFlag(flags, key) {
  const v = flags[key];
  if (v === undefined || v === true) return undefined;
  return String(v);
}

function parseJsonFlag(flags, key) {
  const raw = strFlag(flags, key);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch (e) {
    fail(`${key} 不是合法 JSON：${e.message}`);
  }
}

function readIndexFile(indexPath) {
  const abs = resolve(indexPath);
  if (!existsSync(abs)) fail(`找不到来源索引文件：${abs}`);
  let doc;
  try {
    doc = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (e) {
    fail(`来源索引不是合法 JSON：${e.message}`);
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.sources)) {
    fail(`来源索引缺少 sources 数组：${abs}`);
  }
  return { abs, doc };
}

function writeDoc(abs, doc, { stamp = false, strictFiles = false } = {}) {
  doc.contract_version = 'source-index/2.1.0';
  if (!Array.isArray(doc.blind_spots)) doc.blind_spots = [];
  if (stamp) {
    const result = validateSourceIndexDoc(doc, dirname(abs), { strictFiles, stamp: true });
    if (!result.valid) {
      throw new CliExit(1, { stdout: formatSourceIndexReport(result, false) });
    }
    doc.index_sha256 = result.computed_index_sha256;
  } else {
    doc.index_sha256 = null;
  }
  atomicWriteFile(abs, JSON.stringify(doc, null, 2) + '\n');
  return doc;
}

function cmdInit(positionals, flags) {
  const outFile = positionals[0];
  const sourceRoot = strFlag(flags, '--source-root');
  if (!outFile || isBlank(sourceRoot)) {
    fail('用法：node source-index.mjs init <out.json> --source-root <dir>');
  }
  const abs = resolve(outFile);
  mkdirSync(dirname(abs), { recursive: true });
  const doc = {
    contract_version: 'source-index/2.1.0',
    source_root: sourceRoot.trim(),
    index_sha256: null,
    sources: [],
    blind_spots: [],
  };
  withFileLock(abs, () => {
    atomicWriteFile(abs, JSON.stringify(doc, null, 2) + '\n');
  });
  console.log(JSON.stringify({ ok: true, command: 'init', path: abs, source_root: doc.source_root }, null, 2));
}

function buildAuditLayer(indexDir, spec, { originSha256, unread }, errPrefix = '') {
  const mode = spec.mode ?? 'source_file';
  if (!VALID_MODES.has(mode)) {
    fail(`${errPrefix}非法 mode ${JSON.stringify(mode)}；必须是 ${[...VALID_MODES].join(' | ')}`);
  }
  if (mode === 'source_file') {
    if (spec.auditPath) {
      fail(`${errPrefix}mode=source_file 时不得传入 audit_path`);
    }
    return {
      mode: 'source_file',
      path: null,
      sha256: null,
      derived_from_sha256: null,
      snapshot_sha256: null,
      method: null,
      anchor_marks: null,
    };
  }
  const auditPath = spec.auditPath;
  if (isBlank(auditPath)) {
    fail(`${errPrefix}mode=${mode} 时必须传入 audit_path`);
  }
  const absAudit = resolve(indexDir, auditPath);
  if (!existsSync(absAudit) || !statSync(absAudit).isFile()) {
    fail(`${errPrefix}派生层文件不存在：${auditPath}`);
  }
  const snapshotSha = spec.snapshotSha256 ?? null;
  if (snapshotSha !== null && !SHA256_RE.test(snapshotSha)) {
    fail(`${errPrefix}snapshot_sha256 必须是 64 位小写十六进制`);
  }
  const explicitDerived = spec.derivedFromSha256;
  if (explicitDerived !== undefined && explicitDerived !== null && !SHA256_RE.test(explicitDerived)) {
    fail(`${errPrefix}derived_from_sha256 必须是 64 位小写十六进制`);
  }
  const derivedFrom = explicitDerived ?? (unread ? null : originSha256);
  return {
    mode,
    path: auditPath,
    sha256: sha256File(absAudit),
    derived_from_sha256: derivedFrom,
    snapshot_sha256: snapshotSha,
    method: spec.auditMethod ?? null,
    anchor_marks: spec.anchorMarks ?? null,
  };
}

function flagsToSpec(flags) {
  return {
    sourceId: strFlag(flags, '--id'),
    originRel: strFlag(flags, '--path'),
    kind: strFlag(flags, '--kind'),
    coverageStatus: strFlag(flags, '--coverage') ?? 'full',
    provenance: strFlag(flags, '--provenance'),
    role: strFlag(flags, '--role'),
    evidenceRole: strFlag(flags, '--evidence-role'),
    scope: strFlag(flags, '--scope') ?? null,
    reason: strFlag(flags, '--reason') ?? null,
    impact: strFlag(flags, '--impact') ?? strFlag(flags, '--impact-if-incomplete') ?? null,
    counts: parseJsonFlag(flags, '--counts') ?? null,
    anchors: parseJsonFlag(flags, '--anchors'),
    conflicts: parseJsonFlag(flags, '--conflicts'),
    analysisUnit: strFlag(flags, '--analysis-unit'),
    notes: strFlag(flags, '--notes'),
    mode: strFlag(flags, '--mode') ?? 'source_file',
    auditPath: strFlag(flags, '--audit-path'),
    auditMethod: strFlag(flags, '--audit-method'),
    anchorMarks: strFlag(flags, '--anchor-marks'),
    snapshotSha256: strFlag(flags, '--snapshot-sha256'),
    derivedFromSha256: strFlag(flags, '--derived-from-sha256'),
  };
}

function normalizeBatchItem(raw, idx) {
  const errPrefix = `batch[${idx}] `;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(`${errPrefix}必须是 JSON 对象`);
  }
  const covObj = raw.coverage && typeof raw.coverage === 'object' && !Array.isArray(raw.coverage) ? raw.coverage : null;
  const alObj = raw.audit_layer && typeof raw.audit_layer === 'object' && !Array.isArray(raw.audit_layer) ? raw.audit_layer : null;
  const pickStr = (...vals) => {
    for (const v of vals) {
      if (v !== undefined && v !== null) return String(v);
    }
    return undefined;
  };
  return {
    sourceId: pickStr(raw.id, raw.source_id),
    originRel: pickStr(raw.path, raw.origin?.path),
    kind: pickStr(raw.kind),
    coverageStatus: pickStr(covObj?.status, typeof raw.coverage === 'string' ? raw.coverage : undefined) ?? 'full',
    provenance: pickStr(raw.provenance),
    role: pickStr(raw.role),
    evidenceRole: pickStr(raw.evidence_role, raw['evidence-role']),
    scope: pickStr(raw.scope, covObj?.scope) ?? null,
    reason: pickStr(raw.reason, covObj?.reason) ?? null,
    impact: pickStr(raw.impact, raw.impact_if_incomplete, raw['impact-if-incomplete'], covObj?.impact_if_incomplete) ?? null,
    counts: raw.counts !== undefined ? raw.counts : (covObj?.counts !== undefined ? covObj.counts : null),
    anchors: raw.anchors,
    conflicts: raw.conflicts,
    analysisUnit: pickStr(raw.analysis_unit, raw['analysis-unit']),
    notes: pickStr(raw.notes),
    mode: pickStr(raw.mode, alObj?.mode) ?? 'source_file',
    auditPath: pickStr(raw.audit_path, raw['audit-path'], alObj?.path),
    auditMethod: pickStr(raw.audit_method, raw['audit-method'], alObj?.method),
    anchorMarks: pickStr(raw.anchor_marks, raw['anchor-marks'], alObj?.anchor_marks),
    snapshotSha256: pickStr(raw.snapshot_sha256, raw['snapshot-sha256'], alObj?.snapshot_sha256),
    derivedFromSha256: pickStr(raw.derived_from_sha256, raw['derived-from-sha256'], alObj?.derived_from_sha256),
    errPrefix,
  };
}

function validateAndBuildEntry(indexDir, sourceRoot, spec) {
  const errPrefix = spec.errPrefix || '';
  const {
    sourceId, originRel, kind, coverageStatus, provenance, role, evidenceRole,
    scope, reason, impact, counts, anchors, conflicts, analysisUnit, notes,
  } = spec;

  if (isBlank(sourceId)) fail(`${errPrefix}register 必须提供 id / source_id`);
  if (isBlank(originRel)) fail(`${errPrefix}register 必须提供 path`);
  if (!VALID_KINDS.has(kind)) fail(`${errPrefix}register kind 非法：${JSON.stringify(kind)}；允许 ${[...VALID_KINDS].join(' | ')}`);
  if (!VALID_COVERAGES.has(coverageStatus)) fail(`${errPrefix}register coverage 非法：${JSON.stringify(coverageStatus)}`);

  const unread = coverageStatus === 'unread';
  if (provenance !== undefined && !VALID_PROVENANCES.has(provenance)) {
    fail(`${errPrefix}非法 provenance ${JSON.stringify(provenance)}；必须是 primary | secondary | press | summary`);
  }
  if (!unread && provenance === undefined) {
    fail(`${errPrefix}provenance 为必填项（primary | secondary | press | summary），非 unread 来源绝不允许缺省或静默设为 primary`);
  }
  if (!unread && isBlank(role)) {
    fail(`${errPrefix}非 unread 来源必须提供非空 role`);
  }
  if ((coverageStatus === 'partial' || coverageStatus === 'sampled') && isBlank(scope)) {
    fail(`${errPrefix}coverage=${coverageStatus} 必须提供 scope`);
  }
  if ((coverageStatus === 'excluded' || unread) && isBlank(reason)) {
    fail(`${errPrefix}coverage=${coverageStatus} 必须提供 reason`);
  }
  if (unread && isBlank(impact)) {
    fail(`${errPrefix}coverage=unread 必须提供 impact（没读它会让哪些判断不成立）`);
  }

  if (counts !== null && counts !== undefined) {
    if (typeof counts !== 'object' || Array.isArray(counts)) fail(`${errPrefix}counts 必须是 JSON 对象`);
    for (const [k, v] of Object.entries(counts)) {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
        fail(`${errPrefix}counts.${k} 必须是非负整数`);
      }
    }
  }
  if (anchors !== undefined && !Array.isArray(anchors)) fail(`${errPrefix}anchors 必须是 JSON 数组`);
  if (conflicts !== undefined && !Array.isArray(conflicts)) fail(`${errPrefix}conflicts 必须是 JSON 数组`);

  let origin;
  if (unread) {
    origin = { path: originRel, sha256: null };
  } else {
    const absOrigin = resolve(sourceRoot, originRel);
    if (!existsSync(absOrigin) || !statSync(absOrigin).isFile()) {
      fail(`${errPrefix}来源文件不存在：${absOrigin}`);
    }
    const bytes = readFileSync(absOrigin);
    origin = { path: originRel, sha256: sha256(bytes), bytes: bytes.length };
  }

  const auditLayer = buildAuditLayer(indexDir, spec, { originSha256: origin.sha256, unread }, errPrefix);
  const entry = {
    source_id: sourceId,
    origin,
    kind,
    ...(!isBlank(role) ? { role } : {}),
    ...(provenance ? { provenance } : {}),
    ...(!isBlank(evidenceRole) ? { evidence_role: evidenceRole } : {}),
    audit_layer: auditLayer,
    coverage: {
      status: coverageStatus,
      scope,
      reason,
      impact_if_incomplete: impact,
      counts: counts ?? null,
    },
    ...(analysisUnit !== undefined ? { analysis_unit: analysisUnit } : {}),
    ...(anchors !== undefined ? { anchors } : {}),
    ...(conflicts !== undefined ? { conflicts } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };

  const blindSpot = (coverageStatus === 'partial' || coverageStatus === 'sampled')
    && !isBlank(scope)
    && !isBlank(reason)
    && !isBlank(impact)
    ? { source_id: sourceId, scope, reason, impact }
    : null;

  return { entry, blindSpot };
}

function applyBuiltEntries(doc, builtList) {
  if (!Array.isArray(doc.blind_spots)) doc.blind_spots = [];
  for (const { entry, blindSpot } of builtList) {
    const existingIdx = doc.sources.findIndex((s) => s.source_id === entry.source_id);
    if (existingIdx >= 0) doc.sources[existingIdx] = entry;
    else doc.sources.push(entry);

    if (blindSpot) {
      const bsIdx = doc.blind_spots.findIndex(
        (b) => (b.source_id ?? null) === blindSpot.source_id && b.scope === blindSpot.scope,
      );
      if (bsIdx >= 0) doc.blind_spots[bsIdx] = blindSpot;
      else doc.blind_spots.push(blindSpot);
    }
  }
}

function cmdRegister(positionals, flags) {
  const indexFile = positionals[0];
  if (!indexFile) fail('用法：node source-index.mjs register <index.json> --id <id> --path <rel> --kind <kind> ...');
  const abs = resolve(indexFile);
  if (!existsSync(abs)) fail(`找不到来源索引文件：${abs}`);

  const spec = flagsToSpec(flags);
  const stamp = Boolean(flags['--stamp']);
  const strictFiles = Boolean(flags['--strict-files']);
  const updated = withFileLock(abs, () => {
    const { doc } = readIndexFile(abs);
    const indexDir = dirname(abs);
    const sourceRoot = resolve(indexDir, doc.source_root || '.');
    const built = validateAndBuildEntry(indexDir, sourceRoot, spec);
    applyBuiltEntries(doc, [built]);
    return writeDoc(abs, doc, { stamp, strictFiles });
  });
  console.log(JSON.stringify({ ok: true, command: 'register', source_id: spec.sourceId, index_sha256: updated.index_sha256 }, null, 2));
}

function cmdRegisterBatch(positionals, flags) {
  const indexFile = positionals[0];
  if (!indexFile) fail('用法：node source-index.mjs register-batch <index.json> [--batch-file <path>] [--stamp] [--strict-files]');
  const abs = resolve(indexFile);
  if (!existsSync(abs)) fail(`找不到来源索引文件：${abs}`);

  const batchFile = strFlag(flags, '--batch-file');
  let rawBatch;
  if (batchFile !== undefined) {
    const absBatch = resolve(batchFile);
    if (!existsSync(absBatch) || !statSync(absBatch).isFile()) {
      fail(`找不到批量登记文件：${absBatch}`);
    }
    rawBatch = readFileSync(absBatch, 'utf8');
  } else {
    rawBatch = readFileSync(0, 'utf8');
  }

  let items;
  try {
    items = JSON.parse(rawBatch);
  } catch (e) {
    fail(`register-batch 输入不是合法 JSON：${e.message}`);
  }
  if (!Array.isArray(items)) {
    fail('register-batch 输入必须是 JSON 数组');
  }

  const specs = items.map((item, idx) => normalizeBatchItem(item, idx));
  const stamp = Boolean(flags['--stamp']);
  const strictFiles = Boolean(flags['--strict-files']);
  const updated = withFileLock(abs, () => {
    const { doc } = readIndexFile(abs);
    const indexDir = dirname(abs);
    const sourceRoot = resolve(indexDir, doc.source_root || '.');
    // 先全量校验与构建，全部成功后才更新 doc 并写盘，保证整批原子性
    const builtList = specs.map((spec) => validateAndBuildEntry(indexDir, sourceRoot, spec));
    applyBuiltEntries(doc, builtList);
    return writeDoc(abs, doc, { stamp, strictFiles });
  });

  console.log(JSON.stringify({
    ok: true,
    command: 'register-batch',
    count: specs.length,
    source_ids: specs.map((s) => s.sourceId),
    index_sha256: updated.index_sha256,
  }, null, 2));
}

function cmdBlindSpot(positionals, flags) {
  const indexFile = positionals[0];
  if (!indexFile) fail('用法：node source-index.mjs blind-spot <index.json> [--source-id <id>] --scope <str> --reason <str> --impact <str> [--stamp]');
  const abs = resolve(indexFile);
  if (!existsSync(abs)) fail(`找不到来源索引文件：${abs}`);
  const sourceId = strFlag(flags, '--source-id') ?? null;
  const scope = strFlag(flags, '--scope');
  const reason = strFlag(flags, '--reason');
  const impact = strFlag(flags, '--impact');
  if (isBlank(scope) || isBlank(reason) || isBlank(impact)) {
    fail('blind-spot 必须提供非空的 --scope、--reason 与 --impact');
  }
  const stamp = Boolean(flags['--stamp']);
  const strictFiles = Boolean(flags['--strict-files']);
  const updated = withFileLock(abs, () => {
    const { doc } = readIndexFile(abs);
    if (sourceId !== null && !doc.sources.some((s) => s.source_id === sourceId)) {
      fail(`blind-spot 指向的 source_id 不存在：${sourceId}`);
    }
    if (!Array.isArray(doc.blind_spots)) doc.blind_spots = [];
    const bs = { source_id: sourceId, scope, reason, impact };
    const idx = doc.blind_spots.findIndex((b) => (b.source_id ?? null) === sourceId && b.scope === scope);
    if (idx >= 0) doc.blind_spots[idx] = bs;
    else doc.blind_spots.push(bs);

    return writeDoc(abs, doc, { stamp, strictFiles });
  });
  console.log(JSON.stringify({ ok: true, command: 'blind-spot', source_id: sourceId, blind_spots: updated.blind_spots.length, index_sha256: updated.index_sha256 }, null, 2));
}

function cmdStamp(positionals, flags) {
  const indexFile = positionals[0];
  if (!indexFile) fail('用法：node source-index.mjs stamp <index.json> [--strict-files] [--text]');
  const abs = resolve(indexFile);
  if (!existsSync(abs)) fail(`找不到文件：${abs}`);
  const strictFiles = Boolean(flags['--strict-files']);
  const text = Boolean(flags['--text']);
  const result = validateSourceIndexFile(abs, { strictFiles, stamp: true, text });
  console.log(formatSourceIndexReport(result, text));
  process.exit(result.valid ? 0 : 1);
}

function cmdValidate(positionals, flags) {
  const indexFile = positionals[0];
  if (!indexFile) fail('用法：node source-index.mjs validate <index.json> [--text] [--strict-files] [--stamp]');
  const abs = resolve(indexFile);
  if (!existsSync(abs)) fail(`找不到文件：${abs}`);
  const strictFiles = Boolean(flags['--strict-files']);
  const stamp = Boolean(flags['--stamp']);
  const text = Boolean(flags['--text']);
  const result = validateSourceIndexFile(abs, { strictFiles, stamp, text });
  console.log(formatSourceIndexReport(result, text));
  process.exit(result.valid ? 0 : 1);
}

function main() {
  try {
    const [sub, ...rest] = process.argv.slice(2);
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      console.log(HELP_TEXT.trimEnd());
      process.exit(0);
    }
    if (!SUBCOMMAND_HELP[sub]) {
      fail(`未知子命令：${sub}\n\n${HELP_TEXT.trimEnd()}`);
    }
    if (rest.includes('--help') || rest.includes('-h')) {
      console.log(SUBCOMMAND_HELP[sub].trimEnd());
      process.exit(0);
    }
    const { flags, positionals } = parseCliArgs(rest);
    if (sub === 'init') return cmdInit(positionals, flags);
    if (sub === 'register') return cmdRegister(positionals, flags);
    if (sub === 'register-batch') return cmdRegisterBatch(positionals, flags);
    if (sub === 'blind-spot') return cmdBlindSpot(positionals, flags);
    if (sub === 'stamp') return cmdStamp(positionals, flags);
    if (sub === 'validate') return cmdValidate(positionals, flags);
    fail(`未知子命令：${sub}`);
  } catch (err) {
    if (err instanceof CliExit) {
      if (err.stdout !== null) console.log(err.stdout);
      if (err.stderr !== null) console.error(err.stderr);
      process.exit(err.code);
    }
    console.error(err?.message || String(err));
    process.exit(2);
  }
}

main();
