#!/usr/bin/env node
/**
 * 来源索引的唯一校验器（source-index/2.0.0 | 2.1.0）。
 *
 * 用法：
 *   node validate-source-index.mjs <source-index.json> [--text] [--strict-files] [--stamp]
 *
 * 两层校验：
 *   1. 结构校验 —— 读取 contracts/source-index.schema.json，经共享 schema-validate 核对；
 *   2. 机械校验 —— 哈希复算、派生层绑定、覆盖闸门、盲区交叉、provenance 必填、index_sha256。
 *
 * 退出码：0 合规；1 有 error；2 参数或文件读取错误。
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, withFileLock } from './lib/atomic-io.mjs';
import { computeIndexSha256, isBlank, sha256File } from './lib/json-hash.mjs';
import { validateSchema } from './lib/schema-validate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = resolve(HERE, '..', 'contracts', 'source-index.schema.json');

function checkOrigin(root, source, where, strictFiles, err, warn) {
  const unread = source.coverage?.status === 'unread';
  if (isBlank(source.origin.sha256)) {
    if (!unread) err('origin_hash_required', `${where} coverage.status=${source.coverage?.status} 必须给 origin.sha256`);
  } else if (!/^[a-f0-9]{64}$/.test(source.origin.sha256)) {
    err('origin_sha256', `${where} origin.sha256 必须是 64 位小写十六进制`);
  }
  if (isBlank(source.role) && !unread) err('role_required', `${where} 读过的来源必须写 role（这份材料在项目里干什么用）`);

  // unread 的来源跳过磁盘读取与哈希计算（避免对大型未读媒体文件做无谓 IO）
  if (unread) return;

  const p = resolve(root, source.origin.path);
  if (!existsSync(p) || !statSync(p).isFile()) {
    const msg = `${where} 来源文件不在磁盘上：${source.origin.path}${strictFiles ? '' : '（离线校验？）'}`;
    if (strictFiles) err('origin_file_absent', msg);
    else warn('origin_file_absent', msg);
    return;
  }
  if (source.origin.sha256 && sha256File(p) !== source.origin.sha256) {
    err('origin_hash_mismatch', `${where} origin.sha256 与磁盘文件不一致：${source.origin.path}`);
  }
  if (source.origin.bytes !== undefined && statSync(p).size !== source.origin.bytes) {
    err('origin_bytes_mismatch', `${where} origin.bytes 与磁盘文件大小不一致：${source.origin.path}`);
  }
}

function checkAuditLayer(indexDir, source, where, err, warn) {
  const al = source.audit_layer;
  if (al.mode === 'source_file') {
    if (al.path) err('audit_layer_path_unexpected', `${where} mode=source_file 不该有 audit_layer.path`);
    if (al.sha256) err('audit_layer_hash_unexpected', `${where} mode=source_file 不该有 audit_layer.sha256`);
    return;
  }
  if (isBlank(al.path)) {
    err('audit_layer_path_required', `${where} mode=${al.mode} 必须给 audit_layer.path`);
  } else {
    const p = resolve(indexDir, al.path);
    if (!existsSync(p)) err('audit_layer_missing', `${where} 派生层文件不存在：${al.path}`);
    else if (al.sha256 && sha256File(p) !== al.sha256) {
      err('audit_layer_hash_mismatch', `${where} audit_layer.sha256 与文件不一致：${al.path}`);
    } else if (!al.sha256) warn('audit_layer_hash_absent', `${where} 派生层没有 sha256，无法复算`);
  }
  if (isBlank(al.method)) warn('audit_layer_method_absent', `${where} 派生层没记 method（提取/转换方式）`);

  if (isBlank(al.derived_from_sha256) && isBlank(al.snapshot_sha256)) {
    err('audit_layer_unbound', `${where} 派生层未绑定上游：derived_from_sha256 与 snapshot_sha256 至少给一个`);
  }

  if (
    al.mode === 'audit_companion'
    && source.coverage?.status !== 'unread'
    && (isBlank(al.derived_from_sha256) || al.derived_from_sha256 !== source.origin.sha256)
  ) {
    err('audit_companion_source_hash', `${where} 审计副本必须绑定当前原文件哈希（derived_from_sha256 === origin.sha256）`);
  }
}

function checkCoverage(source, where, err, warn) {
  const c = source.coverage;
  if (c.status === 'sampled' || c.status === 'partial') {
    if (isBlank(c.scope)) err('coverage_scope_required', `${where} coverage.status=${c.status} 必须写 coverage.scope（实际读到哪）`);
  }
  if (c.status === 'excluded' || c.status === 'unread') {
    if (isBlank(c.reason)) err('coverage_reason_required', `${where} coverage.status=${c.status} 必须写 coverage.reason`);
  }
  if (c.status === 'unread') {
    if (isBlank(c.impact_if_incomplete)) err('coverage_impact_required', `${where} unread 必须写 impact_if_incomplete（没读它会让哪些判断不成立）`);
  } else if (c.status !== 'full' && isBlank(c.impact_if_incomplete)) {
    warn('coverage_impact_absent', `${where} 没读全却没写 impact_if_incomplete（会让哪些判断不成立）`);
  }
}

function checkProvenance(doc, err, warn) {
  if (doc.contract_version !== 'source-index/2.1.0') {
    warn('provenance_unregistered', '契约是 2.0.0：未登记 provenance（primary/secondary/press/summary）。旧索引可读，但结论无法区分一手与二手；新索引请写 2.1.0 并逐条补上');
    return;
  }
  doc.sources.forEach((s, i) => {
    const where = `sources[${i}](${s.source_id})`;
    if (s.coverage?.status === 'unread') return;
    if (isBlank(s.provenance)) {
      err('provenance_required', `${where} 契约 2.1.0 要求登记 provenance（primary/secondary/press/summary）—— 哈希只能证明文件没被改，证明不了内容可信`);
    }
  });
}

function checkBlindSpots(doc, seen, err) {
  const bySource = new Map();
  (doc.blind_spots || []).forEach((b, i) => {
    if (b.source_id) {
      if (!seen.has(b.source_id)) err('blind_spot_unknown_source', `blind_spots[${i}].source_id 指向不存在的来源：${b.source_id}`);
      bySource.set(b.source_id, b);
    }
  });
  for (const s of doc.sources) {
    const st = s.coverage.status;
    if (st !== 'partial' && st !== 'sampled') continue;
    if (!bySource.has(s.source_id)) {
      err('blind_spot_missing', `${s.source_id} 的覆盖状态是 ${st}，但 blind_spots 里没有对应条目 —— 下游会把它当全量`);
    }
  }
}

export function validateSourceIndexDoc(doc, indexDir, { strictFiles = false, stamp = false } = {}) {
  const errors = [];
  const warnings = [];
  const err = (code, message) => errors.push({ code, message });
  const warn = (code, message) => warnings.push({ code, message });
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));

  validateSchema(doc, schema, err, '$');
  if (errors.length) {
    return {
      valid: false,
      errors,
      warnings,
      checked: { sources: (doc.sources || []).length, blind_spots: (doc.blind_spots || []).length },
    };
  }

  const root = resolve(indexDir, doc.source_root || '.');
  const seen = new Map();
  doc.sources.forEach((s, i) => {
    if (seen.has(s.source_id)) err('duplicate_source_id', `source_id 重复：${s.source_id}`);
    seen.set(s.source_id, i);
  });

  doc.sources.forEach((s, i) => {
    const where = `sources[${i}](${s.source_id})`;
    checkOrigin(root, s, where, strictFiles, err, warn);
    checkAuditLayer(indexDir, s, where, err, warn);
    checkCoverage(s, where, err, warn);
  });
  checkProvenance(doc, err, warn);
  checkBlindSpots(doc, seen, err);

  const actualHash = computeIndexSha256(doc);
  if (!stamp && doc.index_sha256 && actualHash !== doc.index_sha256) {
    err('index_sha256_mismatch', `index_sha256 复算不符（期望 ${actualHash}）。规范化定义：键排序、无空白、去掉本字段`);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    computed_index_sha256: actualHash,
    checked: { sources: (doc.sources || []).length, blind_spots: (doc.blind_spots || []).length },
  };
}

export function validateSourceIndexFile(abs, { strictFiles = false, stamp = false, text = false } = {}) {
  if (!stamp) {
    const doc = JSON.parse(readFileSync(abs, 'utf8'));
    const result = validateSourceIndexDoc(doc, dirname(abs), { strictFiles, stamp: false });
    return { doc, ...result };
  }
  return withFileLock(abs, () => {
    const doc = JSON.parse(readFileSync(abs, 'utf8'));
    const result = validateSourceIndexDoc(doc, dirname(abs), { strictFiles, stamp: true });
    if (result.valid) {
      const next = { ...doc, index_sha256: result.computed_index_sha256 };
      atomicWriteFile(abs, JSON.stringify(next, null, 2) + '\n');
      if (!text) console.error(`已写入 index_sha256 = ${next.index_sha256}`);
      doc.index_sha256 = next.index_sha256;
    }
    return { doc, ...result };
  });
}

export function formatSourceIndexReport(result, text = false) {
  const { errors, warnings, checked, valid } = result;
  if (text) {
    const lines = [];
    for (const w of warnings) lines.push(`WARN  [${w.code}] ${w.message}`);
    for (const e of errors) lines.push(`ERROR [${e.code}] ${e.message}`);
    lines.push(!valid ? `\n不合规：${errors.length} 个错误、${warnings.length} 个警告` : `\n合规：${warnings.length} 个警告`);
    return lines.join('\n');
  }
  return JSON.stringify({ valid, errors, warnings, checked }, null, 2);
}

function main() {
  const argv = process.argv.slice(2);
  let text = false;
  let strictFiles = false;
  let stamp = false;
  let file = null;
  let afterDoubleDash = false;
  for (const a of argv) {
    if (!afterDoubleDash && a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith('--')) {
      if (a === '--text') text = true;
      else if (a === '--strict-files') strictFiles = true;
      else if (a === '--stamp') stamp = true;
      continue;
    }
    if (!file) file = a;
  }
  if (!file) {
    console.error('用法：node validate-source-index.mjs <source-index.json> [--text] [--strict-files] [--stamp]');
    process.exit(2);
  }
  const abs = resolve(file);
  if (!existsSync(abs)) {
    console.error(`找不到文件：${abs}`);
    process.exit(2);
  }
  let result;
  try {
    result = validateSourceIndexFile(abs, { strictFiles, stamp, text });
  } catch (e) {
    console.error(`不是合法 JSON：${e.message}`);
    process.exit(2);
  }
  console.log(formatSourceIndexReport(result, text));
  process.exit(result.valid ? 0 : 1);
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) main();
