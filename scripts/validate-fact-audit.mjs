#!/usr/bin/env node
/**
 * 事实核查的唯一校验器 + 交付门（fact-audit/1.1.0，兼容 1.0.0 过渡）。
 *
 * 用法：
 *   node validate-fact-audit.mjs <fact-audit.json> [--gate] [--surface <surface.json>] [--strict] [--text]
 *
 * 两种模式：
 *   默认       结构、哈希、算式复算与证据引用检查（草稿阶段允许 pending / confirmed / no_source）
 *   --gate     交付门：强制绑定 surface 与 index_sha256、逐条交待孤儿数字、脚本复算 derived、
 *              拦截 pending / confirmed / no_source / 非法或 summary 证据引用
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyDerivedCheck } from './lib/derived-calc.mjs';
import { computeIndexSha256, hashArtifactFile, isBlank, sha256File } from './lib/json-hash.mjs';
import { validateSchema } from './lib/schema-validate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = resolve(HERE, '..', 'contracts', 'fact-audit.schema.json');
const NUMBER_RE = /\d[\d,]*(?:\.\d+)?/g;

function parseArgs(argv) {
  let text = false;
  let gate = false;
  let strict = false;
  let surfaceArg = null;
  let file = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--text') text = true;
    else if (a === '--gate') gate = true;
    else if (a === '--strict') strict = true;
    else if (a === '--surface') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) {
        console.error('--surface 缺少文件路径参数');
        process.exit(2);
      }
      surfaceArg = val;
    } else if (!a.startsWith('--') && !file) file = a;
  }
  return { text, gate, strict, surfaceArg, file };
}

function numericTokens(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(NUMBER_RE)) {
    out.add(m[0].replace(/,/g, ''));
  }
  return out;
}

function checkArtifact(doc, auditDir, gate, err, warn, { strictMode = false } = {}) {
  const artifactPath = resolve(auditDir, doc.artifact.path);
  if (existsSync(artifactPath) && statSync(artifactPath).isFile()) {
    const cleanHash = hashArtifactFile(artifactPath);
    if (cleanHash !== doc.artifact.sha256) {
      const rawHash = sha256File(artifactPath);
      if (!(!strictMode && rawHash === doc.artifact.sha256)) {
        err('artifact_changed', `成品在核查之后被改过：${doc.artifact.path} —— 这份核查结论不适用于它现在的样子`);
      }
    }
  } else {
    (gate ? err : warn)('artifact_absent', `成品不在磁盘上：${doc.artifact.path}`);
  }
}

function checkSourceIndex(doc, auditDir, { gate, strictMode }, err, warn) {
  const srcPath = resolve(auditDir, doc.source_index.path);
  if (!existsSync(srcPath) || !statSync(srcPath).isFile()) {
    (gate ? err : warn)('source_index_absent', `来源索引不在磁盘上：${doc.source_index.path}`);
    return null;
  }
  let src;
  try {
    src = JSON.parse(readFileSync(srcPath, 'utf8'));
  } catch (e) {
    (gate ? err : warn)('source_index_unreadable', `来源索引读不了（${e.message}）：${doc.source_index.path}`);
    return null;
  }
  if (!['source-index/2.1.0', 'source-index/2.0.0'].includes(src.contract_version) || !Array.isArray(src.sources)) {
    err('source_index_invalid', '来源索引必须为 source-index/2.1.0（或兼容 2.0.0）且包含 sources');
    return null;
  }
  if (strictMode && gate && isBlank(doc.source_index.index_sha256)) {
    err('index_sha256_required', 'fact-audit/1.1.0 在 --gate 下必须提供非空的 source_index.index_sha256');
  }
  if (doc.source_index.index_sha256) {
    if (src.index_sha256 !== doc.source_index.index_sha256) {
      err('source_index_changed', '来源索引版本已变化，需要续检');
    } else if (computeIndexSha256(src) !== src.index_sha256) {
      err('source_index_changed', '来源索引内容已改动但未重新盖章，需要重新盖章并续检');
    }
  }
  const identity = (b) => JSON.stringify([b.source_id ?? null, b.scope, b.reason, b.impact]);
  const expected = (src.blind_spots || []).map(identity);
  const got = new Set((doc.blind_spots || []).map(identity));
  for (const key of expected) {
    if (!got.has(key)) {
      const [, scope] = JSON.parse(key);
      err('blind_spot_not_carried', `来源索引里的盲区没有抄进本次核查：${scope} —— 下游会把它当全量`);
    }
  }
  return src;
}

function reconcileOrphans(unmatchedList, suspects, err) {
  const usedUnpinned = new Set();
  for (const u of unmatchedList) {
    const normU = String(u.surface).replace(/,/g, '');
    let matched = suspects.find((s) => s.surface_id === u.id || s.id === u.id);
    if (!matched) {
      matched = suspects.find(
        (s) => s.location?.line === u.line && numericTokens(s.surface).has(normU),
      );
    }
    if (!matched) {
      const idx = suspects.findIndex(
        (s, i) => !usedUnpinned.has(i) && (s.location?.line === undefined || s.location?.line === null)
          && numericTokens(s.surface).has(normU),
      );
      if (idx >= 0) {
        usedUnpinned.add(idx);
        matched = suspects[idx];
      }
    }
    if (!matched) {
      err('unmatched_number_unaccounted', `孤儿数字 ${u.surface}（${u.id}，行 ${u.line}）在可读来源全文未出现且未在 suspects 中交待归类`);
      continue;
    }
    if (matched.class === 'non_factual' && isBlank(matched.note) && isBlank(matched.finding)) {
      err('orphan_non_factual_without_note', `孤儿数字 ${u.surface}（${u.id}）标为 non_factual，必须写出 note 或 finding 说明理由`);
    }
    if (matched.class === 'planned' && isBlank(matched.note) && isBlank(matched.finding)) {
      err('orphan_planned_without_note', `孤儿数字 ${u.surface}（${u.id}）标为 planned，必须写出 note 或 finding 说明出处/设定`);
    }
    if (matched.class === 'quoted' && matched.verdict === 'correct' && !matched.evidence) {
      err('orphan_quoted_without_evidence', `孤儿数字 ${u.surface}（${u.id}）在可读来源未出现，却无 evidence 判为 quoted/correct`);
    }
  }
}

function checkSurface(doc, auditDir, { surfaceArg, gate, strictMode }, err, warn) {
  const hasSurfaceField = Boolean(doc.surface && !isBlank(doc.surface.sha256));
  if (strictMode && !hasSurfaceField) {
    err('surface_required', 'fact-audit/1.1.0 必须绑定预扫清单 surface.sha256');
  }

  let surfPath = null;
  if (surfaceArg) {
    surfPath = resolve(surfaceArg);
    if (!existsSync(surfPath) || !statSync(surfPath).isFile()) {
      err('surface_absent', `找不到指定的预扫清单：${surfaceArg}`);
      return;
    }
  } else if (doc.surface?.path) {
    surfPath = resolve(auditDir, doc.surface.path);
    if (!existsSync(surfPath) || !statSync(surfPath).isFile()) {
      (gate ? err : warn)('surface_absent', `预扫清单不在磁盘上：${doc.surface.path}`);
      return;
    }
  }

  if (!surfPath) {
    if (strictMode && gate) {
      err('surface_file_required', 'fact-audit/1.1.0 在 --gate 下必须提供可读取的 surface.path 或 --surface <surface.json> 以校验预扫清单与孤儿数字交待');
    }
    if (gate && Array.isArray(doc.surface?.unmatched_ids) && doc.surface.unmatched_ids.length > 0) {
      const suspects = doc.suspects || [];
      for (const uid of doc.surface.unmatched_ids) {
        const matched = suspects.find((s) => s.surface_id === uid || s.id === uid);
        if (!matched) {
          err('unmatched_number_unaccounted', `内嵌 surface.unmatched_ids 中的孤儿数字 ${uid} 未在 suspects 中交待归类`);
        }
      }
    }
    return;
  }

  let surfDoc;
  try {
    surfDoc = JSON.parse(readFileSync(surfPath, 'utf8'));
  } catch (e) {
    err('surface_unreadable', `预扫清单读不了（${e.message}）：${surfPath}`);
    return;
  }
  if (!hasSurfaceField) {
    err('surface_required', '提供预扫清单时必须在 fact-audit.json 写入 surface.sha256');
  } else if (surfDoc.surface_sha256 !== doc.surface.sha256) {
    err('surface_sha256_mismatch', `surface.sha256（${doc.surface.sha256}）与磁盘预扫清单（${surfDoc.surface_sha256 ?? 'null'}）不一致`);
  }
  if (surfDoc.artifact?.sha256 !== doc.artifact.sha256) {
    err('surface_artifact_mismatch', '预扫清单绑定的成品哈希与 fact-audit.artifact.sha256 不一致，需重新预扫');
  }
  if (
    doc.surface?.unmatched_count !== undefined
    && doc.surface?.unmatched_count !== null
    && Array.isArray(surfDoc.unmatched_in_sources)
    && doc.surface.unmatched_count !== surfDoc.unmatched_in_sources.length
  ) {
    err('surface_unmatched_count_mismatch', `surface.unmatched_count（${doc.surface.unmatched_count}）与预扫清单（${surfDoc.unmatched_in_sources.length}）不一致`);
  }
  if (strictMode && gate && !Array.isArray(surfDoc.unmatched_in_sources)) {
    err('surface_unmatched_missing', '预扫清单缺少 unmatched_in_sources —— enumerate-surface.mjs 必须携带 --source-index 运行以启用孤儿数字核对');
  } else if (gate && Array.isArray(surfDoc.unmatched_in_sources) && surfDoc.unmatched_in_sources.length > 0) {
    reconcileOrphans(surfDoc.unmatched_in_sources, doc.suspects || [], err);
  }
}

function checkSuspects(doc, srcDoc, { gate, strictMode }, err, warn) {
  const sourcesById = srcDoc && Array.isArray(srcDoc.sources)
    ? new Map(srcDoc.sources.map((s) => [s.source_id, s]))
    : null;

  (doc.suspects || []).forEach((s, i) => {
    const where = `suspects[${i}](${s.id})`;

    if (s.evidence?.source_id && sourcesById) {
      const srcEntry = sourcesById.get(s.evidence.source_id);
      if (!srcEntry) {
        err('unknown_evidence_source', `${where} evidence.source_id 在来源索引中不存在：${s.evidence.source_id}`);
      } else if (srcEntry.provenance === 'summary') {
        err('summary_cited_as_evidence', `${where} 引用了 provenance=summary 的来源（${s.evidence.source_id}）作证据；summary 仅作线索不可作为结论依据`);
      }
    }

    if (s.class === 'derived' && (strictMode || s.check)) {
      verifyDerivedCheck(s, where, { strictCheckRequired: gate && strictMode, err, warn });
    } else if (gate && s.class === 'derived' && !s.check) {
      warn('derived_without_check', `${where} 是算出来的，但没把分子/分母/口径摊开`);
    }

    if (!gate) return;

    if (s.verdict === 'pending') err('pending_verdict', `${where} 还没裁定：${s.surface}`);
    if (s.verdict === 'confirmed' && isBlank(s.note)) err('confirmed_without_note', `${where} 判为要改，但没写改什么`);
    if (s.verdict === 'accepted_with_caveat' && s.decided_by !== 'human') {
      err('caveat_not_human', `${where} 带保留地接受必须由人裁定（decided_by=${s.decided_by ?? 'null'}）`);
    }
    if (s.verdict === 'accepted_with_caveat' && isBlank(s.note)) {
      err('caveat_without_note', `${where} 缺少用户接受边界的理由`);
    }
    if (s.verdict === 'confirmed' && !s.evidence && s.class !== 'planned' && s.class !== 'non_factual') {
      warn('confirmed_without_evidence', `${where} 判为要改，但没有指向来源证据`);
    }
    if (strictMode) {
      if (s.verdict === 'confirmed') err('confirmed_unresolved', `${where} 存在已确认错误未修正：${s.surface}`);
      if (s.verdict === 'no_source') err('no_source_unresolved', `${where} 存在无来源依据项未处理：${s.surface}`);
    }
  });
}

function finish(text, gate, doc, errors, warnings) {
  const fatal = errors.length > 0;
  if (text) {
    for (const w of warnings) console.log(`WARN  [${w.code}] ${w.message}`);
    for (const e of errors) console.log(`ERROR [${e.code}] ${e.message}`);
    const n = (doc.suspects || []).length;
    const toFix = (doc.suspects || []).filter((s) => s.verdict === 'confirmed').length;
    const tail = `共 ${n} 条疑点` + (gate && toFix ? `；其中 **${toFix} 条判为要改** —— 改完才是可交付` : '');
    console.log(fatal
      ? `\n${gate ? '交付门不放行' : '不合规'}：${errors.length} 个错误、${warnings.length} 个警告（${tail}）`
      : `\n${gate ? '交付门放行（都裁定过，不等于没问题）' : '合规'}：${warnings.length} 个警告（${tail}）`);
  } else {
    console.log(JSON.stringify({
      valid: !fatal,
      gate,
      errors,
      warnings,
      suspects: (doc.suspects || []).length,
      confirmed: (doc.suspects || []).filter((s) => s.verdict === 'confirmed').length,
    }, null, 2));
  }
  process.exit(fatal ? 1 : 0);
}

function main() {
  const { text, gate, strict, surfaceArg, file } = parseArgs(process.argv.slice(2));
  if (!file) {
    console.error('用法：node validate-fact-audit.mjs <fact-audit.json> [--gate] [--surface <surface.json>] [--strict] [--text]');
    process.exit(2);
  }
  const abs = resolve(file);
  if (!existsSync(abs)) {
    console.error(`找不到文件：${abs}`);
    process.exit(2);
  }
  let doc;
  try {
    doc = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (e) {
    console.error(`不是合法 JSON：${e.message}`);
    process.exit(2);
  }

  const errors = [];
  const warnings = [];
  const err = (code, message) => errors.push({ code, message });
  const warn = (code, message) => warnings.push({ code, message });

  validateSchema(doc, JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')), err, '$');
  if (errors.length) return finish(text, gate, doc, errors, warnings);

  const strictMode = doc.contract_version === 'fact-audit/1.1.0' || strict;
  if (!strictMode) {
    warn('legacy_fact_audit_contract', '契约是 fact-audit/1.0.0（过渡兼容模式）：未强制 v3 四条硬护栏；新核查请使用 fact-audit/1.1.0');
  }

  const auditDir = dirname(abs);
  checkArtifact(doc, auditDir, gate, err, warn, { strictMode });
  const srcDoc = checkSourceIndex(doc, auditDir, { gate, strictMode }, err, warn);
  checkSurface(doc, auditDir, { surfaceArg, gate, strictMode }, err, warn);
  checkSuspects(doc, srcDoc, { gate, strictMode }, err, warn);

  if (!gate) {
    const pending = (doc.suspects || []).filter((s) => s.verdict === 'pending').length;
    if (pending) warn('pending_in_draft', `草稿里还有 ${pending} 条未裁定（--gate 时会拦）`);
  }

  return finish(text, gate, doc, errors, warnings);
}

main();
