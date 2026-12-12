/**
 * 事实核查校验（audit）与交付硬门禁（gate）核心深模块（fact-audit/1.1.0）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliFail, parseStrictArgs, strFlag } from './cli-args.mjs';
import { verifyDerivedCheck } from './derived-calc.mjs';
import { computeIndexSha256, computeSurfaceSha256, isBlank, sha256FileStream } from './json-hash.mjs';
import { loadSchemaCached, validateSchema } from './schema-validate.mjs';
import { isSkippedCoverage, normalizeProvenance, validateSourceIndexDoc } from './source-index-core.mjs';
import { NUMBER_RE } from './surface-core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const FACT_AUDIT_SCHEMA_PATH = resolve(HERE, '..', '..', 'contracts', 'fact-audit.schema.json');

export const AUDIT_HELP = `用法：
  node fact-check.mjs audit <fact-audit.json> [--surface <surface.json>] [--text]

校验 fact-audit/1.1.0 结构、绑定哈希、来源台账与算式复算（草稿阶段允许 pending / confirmed 供作者返修）。
`;

export const GATE_HELP = `用法：
  node fact-check.mjs gate <fact-audit.json> [--surface <surface.json>] [--text]

执行 fact-audit/1.1.0 交付硬门禁：连带全量校验来源台账、重算预扫清单规范哈希、逐条交待孤儿数字（含中文复合数字与成数）、
脚本复算全部 derived 算式、拦截未解 pending / confirmed / no_source 与 unverified_summary / unread / excluded 引用。
`;

function numericTokens(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(NUMBER_RE)) {
    out.add(m[0].replace(/,/g, '').replace(/^−/, '-'));
  }
  return out;
}

async function checkArtifact(doc, auditDir, gate, err, warn) {
  const artifactPath = resolve(auditDir, doc.artifact.path);
  if (existsSync(artifactPath) && statSync(artifactPath).isFile()) {
    const actualHash = await sha256FileStream(artifactPath);
    if (actualHash !== doc.artifact.sha256) {
      err('artifact_changed', `成品在核查之后被改过：${doc.artifact.path} —— 这份核查结论不适用于它现在的样子`);
    }
  } else {
    (gate ? err : warn)('artifact_absent', `成品不在磁盘上：${doc.artifact.path}`);
  }
}

async function checkSourceIndex(doc, auditDir, { gate }, err, warn) {
  const srcPath = resolve(auditDir, doc.source_index.path);
  if (!existsSync(srcPath) || !statSync(srcPath).isFile()) {
    (gate ? err : warn)('source_index_absent', `来源台账不在磁盘上：${doc.source_index.path}`);
    return null;
  }
  let src;
  try {
    src = JSON.parse(readFileSync(srcPath, 'utf8'));
  } catch (e) {
    (gate ? err : warn)('source_index_unreadable', `来源台账读不了（${e.message}）：${doc.source_index.path}`);
    return null;
  }

  // 直接调用统一来源台账校验核心，拦截空来源、缺 provenance、缺盲区、脏哈希、修复溯源产物失真与非法 verified_analysis
  const idxVal = await validateSourceIndexDoc(src, dirname(srcPath), { strictFiles: gate, stamp: false, _absPath: srcPath });
  for (const w of idxVal.warnings || []) {
    if (w.code === 'deprecated_provenance_enum' || w.code === 'provenance_unregistered') {
      warn(w.code, w.message);
    }
  }
  if (!idxVal.valid) {
    const detail = idxVal.errors.map((e) => `${e.code}: ${e.message}`).join('；');
    err('source_index_invalid', `来源台账校验未通过（${doc.source_index.path}）：${detail}`);
    return null;
  }
  if (gate && src.contract_version !== 'source-index/3.0.0' && src.contract_version !== 'source-index/2.1.0') {
    const missingProv = (src.sources || []).filter((s) => !isSkippedCoverage(s.coverage?.status) && isBlank(s.provenance));
    if (missingProv.length > 0) {
      err(
        'source_index_invalid',
        `交付门禁要求来源台账登记 provenance（${missingProv.map((s) => s.source_id).join(', ')} 缺失 provenance）`,
      );
      return null;
    }
  }

  if (gate && isBlank(doc.source_index.index_sha256)) {
    err('index_sha256_required', 'fact-audit/1.1.0 在 gate 下必须提供非空的 source_index.index_sha256');
  }
  if (doc.source_index.index_sha256) {
    if (src.index_sha256 !== doc.source_index.index_sha256) {
      err('source_index_changed', '来源台账版本已变化，需要续检');
    } else if (computeIndexSha256(src) !== src.index_sha256) {
      err('source_index_changed', '来源台账内容已改动但未重新盖章，需要重新盖章并续检');
    }
  }
  const identity = (b) => JSON.stringify([b.source_id ?? null, b.gap_scope ?? b.scope, b.reason, b.impact]);
  const expected = (src.blind_spots || []).map(identity);
  const got = new Set((doc.blind_spots || []).map(identity));
  for (const key of expected) {
    if (!got.has(key)) {
      const [, scope] = JSON.parse(key);
      err('blind_spot_not_carried', `来源台账里的盲区没有抄进本次核查：${scope} —— 下游会把它当全量`);
    }
  }
  return src;
}

function suspectMatchesOrphanSurface(suspectSurface, orphan) {
  const normU = String(orphan.surface).replace(/,/g, '').replace(/^−/, '-');
  if (numericTokens(suspectSurface).has(normU)) return true;
  const compactU = normU.replace(/\s+/g, '');
  if (compactU && /[^\d.,-]/.test(compactU)) {
    const compactS = String(suspectSurface || '').replace(/\s+/g, '');
    if (compactS.includes(compactU)) return true;
  }
  return false;
}

function reconcileOrphans(unmatchedList, suspects, err) {
  const usedUnpinned = new Set();
  for (const u of unmatchedList) {
    let matched = suspects.find((s) => s.surface_id === u.id || s.id === u.id);
    if (!matched) {
      matched = suspects.find(
        (s) => s.location?.line === u.line && suspectMatchesOrphanSurface(s.surface, u),
      );
    }
    if (!matched) {
      const idx = suspects.findIndex(
        (s, i) => !usedUnpinned.has(i) && (s.location?.line === undefined || s.location?.line === null)
          && suspectMatchesOrphanSurface(s.surface, u),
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

function checkSurface(doc, auditDir, { surfaceArg, gate, srcDoc, cwd = process.cwd() }, err, warn) {
  const hasSurfaceField = Boolean(doc.surface && !isBlank(doc.surface.sha256));
  if (!hasSurfaceField) {
    err('surface_required', 'fact-audit/1.1.0 必须绑定预扫清单 surface.sha256');
  }

  let surfPath = null;
  if (surfaceArg) {
    surfPath = resolve(cwd, surfaceArg);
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
    if (gate) {
      err('surface_file_required', 'fact-audit/1.1.0 在 gate 下必须提供可读取的 surface.path 或 --surface <surface.json> 以校验预扫清单与孤儿数字交待');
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
  if (!surfDoc || typeof surfDoc !== 'object' || Array.isArray(surfDoc)) {
    err('surface_unreadable', `预扫清单根节点必须是 JSON 对象：${surfPath}`);
    return;
  }
  const actualSurfaceSha = computeSurfaceSha256(surfDoc);
  const surfTampered = surfDoc.surface_sha256 !== actualSurfaceSha;
  if (surfTampered) {
    err(
      'surface_sha256_mismatch',
      `预扫清单内容与声明指纹不一致（疑似被篡改）：重算规范内容哈希为 ${actualSurfaceSha}，文件内声明 ${surfDoc.surface_sha256 ?? 'null'}`,
    );
  }
  if (!hasSurfaceField) {
    err('surface_required', '提供预扫清单时必须在 fact-audit.json 写入 surface.sha256');
  } else if (!surfTampered && actualSurfaceSha !== doc.surface.sha256) {
    err('surface_sha256_mismatch', `surface.sha256（${doc.surface.sha256}）与磁盘预扫清单（${actualSurfaceSha}）不一致`);
  }
  if (surfDoc.artifact?.sha256 !== doc.artifact.sha256) {
    err('surface_artifact_mismatch', '预扫清单绑定的成品哈希与 fact-audit.artifact.sha256 不一致，需重新预扫');
  }
  const surfIndexSha = surfDoc.source_index?.index_sha256 ?? null;
  const auditIndexSha = doc.source_index?.index_sha256 ?? null;
  const diskIndexSha = srcDoc?.index_sha256 ?? null;
  if (
    (auditIndexSha && surfIndexSha !== auditIndexSha)
    || (diskIndexSha && surfIndexSha !== diskIndexSha)
    || (surfIndexSha && srcDoc && surfIndexSha !== diskIndexSha)
  ) {
    err(
      'surface_source_index_mismatch',
      `预扫清单绑定的来源台账哈希（${surfIndexSha ?? 'null'}）与当前来源台账（${diskIndexSha ?? auditIndexSha ?? 'null'}）不一致，需基于最新 source-index.json 重新预扫`,
    );
  }
  if (
    doc.surface?.unmatched_count !== undefined
    && doc.surface?.unmatched_count !== null
    && Array.isArray(surfDoc.unmatched_in_sources)
    && doc.surface.unmatched_count !== surfDoc.unmatched_in_sources.length
  ) {
    err('surface_unmatched_count_mismatch', `surface.unmatched_count（${doc.surface.unmatched_count}）与预扫清单（${surfDoc.unmatched_in_sources.length}）不一致`);
  }
  if (gate && !Array.isArray(surfDoc.unmatched_in_sources)) {
    err('surface_unmatched_missing', '预扫清单缺少 unmatched_in_sources —— surface 必须携带 --source-index 运行以启用孤儿数字核对');
  } else if (gate && Array.isArray(surfDoc.unmatched_in_sources) && surfDoc.unmatched_in_sources.length > 0) {
    reconcileOrphans(surfDoc.unmatched_in_sources, doc.suspects || [], err);
  }
}

function checkSuspects(doc, srcDoc, { gate }, err, warn) {
  const sourcesById = srcDoc && Array.isArray(srcDoc.sources)
    ? new Map(srcDoc.sources.map((s) => [s.source_id, s]))
    : null;

  (doc.suspects || []).forEach((s, i) => {
    const where = `suspects[${i}](${s.id})`;

    if (s.evidence?.source_id && sourcesById) {
      const srcEntry = sourcesById.get(s.evidence.source_id);
      if (!srcEntry) {
        err('unknown_evidence_source', `${where} evidence.source_id 在来源台账中不存在：${s.evidence.source_id}`);
      } else if (isSkippedCoverage(srcEntry.coverage?.status)) {
        err(
          'skipped_source_cited_as_evidence',
          `${where} 引用了 coverage.status=${srcEntry.coverage.status} 的未读/已排除来源（${s.evidence.source_id}）作证据；未读或排除来源不可作为结论依据`,
        );
      } else {
        const { value: effProv } = normalizeProvenance(srcEntry.provenance, {
          isVerifiedAnalysis: srcEntry.audit_layer?.mode === 'verified_analysis',
        });
        if (effProv === 'unverified_summary') {
          err(
            'summary_cited_as_evidence',
            `${where} 引用了 provenance=${srcEntry.provenance}（unverified_summary）的来源（${s.evidence.source_id}）作证据；无原件摘要仅作线索不可作为结论依据`,
          );
        }
      }
    }

    if (s.class === 'derived') {
      verifyDerivedCheck(s, where, { strictCheckRequired: gate, err, warn });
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
    if (s.verdict === 'confirmed') err('confirmed_unresolved', `${where} 存在已确认错误未修正：${s.surface}`);
    if (s.verdict === 'no_source') err('no_source_unresolved', `${where} 存在无来源依据项未处理：${s.surface}`);
  });
}

function formatAuditResult(text, gate, doc, errors, warnings) {
  const fatal = errors.length > 0;
  if (text) {
    const lines = [];
    for (const w of warnings) lines.push(`WARN  [${w.code}] ${w.message}`);
    for (const e of errors) lines.push(`ERROR [${e.code}] ${e.message}`);
    const n = (doc?.suspects || []).length;
    const toFix = (doc?.suspects || []).filter((s) => s.verdict === 'confirmed').length;
    const tail = `共 ${n} 条疑点` + (gate && toFix ? `；其中 ${toFix} 条判为要改` : '');
    lines.push(fatal
      ? `\n${gate ? '交付门不放行' : '不合规'}：${errors.length} 个错误、${warnings.length} 个警告（${tail}）`
      : `\n${gate ? '交付门放行' : '合规'}：${warnings.length} 个警告（${tail}）`);
    return { code: fatal ? 1 : 0, stdout: lines.join('\n') };
  }
  return {
    code: fatal ? 1 : 0,
    stdout: JSON.stringify({
      valid: !fatal,
      gate,
      errors,
      warnings,
      suspects: (doc?.suspects || []).length,
      confirmed: (doc?.suspects || []).filter((s) => s.verdict === 'confirmed').length,
    }, null, 2),
  };
}

export async function runAuditOrGateCommand(argv, { gate = false, cwd: rawCwd } = {}) {
  const cwd = rawCwd ? resolve(rawCwd) : process.cwd();
  const parsed = parseStrictArgs(argv, {
    booleans: ['--text'],
    values: ['--surface'],
  });
  if (parsed.help) return { code: 0, stdout: (gate ? GATE_HELP : AUDIT_HELP).trimEnd() };
  const file = parsed.positionals[0];
  if (!file) {
    cliFail(`用法：node fact-check.mjs ${gate ? 'gate' : 'audit'} <fact-audit.json> [--surface <surface.json>] [--text]`);
  }
  const abs = resolve(cwd, file);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    cliFail(`找不到文件：${abs}`);
  }
  const text = Boolean(parsed.flags['--text']);
  const surfaceArg = strFlag(parsed.flags, '--surface') ?? null;

  let doc;
  try {
    doc = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (e) {
    cliFail(`不是合法 JSON：${e.message}`);
  }

  const errors = [];
  const warnings = [];
  const err = (code, message) => errors.push({ code, message });
  const warn = (code, message) => warnings.push({ code, message });

  if (doc && typeof doc === 'object' && doc.contract_version === 'fact-audit/1.0.0') {
    err('retired_fact_audit_contract', 'fact-audit/1.0.0 已彻底退役，禁止降级绕过四重确定性门禁；请使用 fact-audit/1.1.0');
    return formatAuditResult(text, gate, doc, errors, warnings);
  }

  validateSchema(doc, loadSchemaCached(FACT_AUDIT_SCHEMA_PATH), err, '$');
  if (errors.length) return formatAuditResult(text, gate, doc, errors, warnings);

  for (let i = 0; i < (doc.blind_spots || []).length; i += 1) {
    const b = doc.blind_spots[i];
    if (isBlank(b.gap_scope ?? b.scope)) {
      err('blind_spot_gap_scope_required', `blind_spots[${i}] 缺少非空的 gap_scope`);
    }
  }

  const auditDir = dirname(abs);
  await checkArtifact(doc, auditDir, gate, err, warn);
  const srcDoc = await checkSourceIndex(doc, auditDir, { gate }, err, warn);
  checkSurface(doc, auditDir, { surfaceArg, gate, srcDoc, cwd }, err, warn);
  checkSuspects(doc, srcDoc, { gate }, err, warn);

  if (!gate) {
    const pending = (doc.suspects || []).filter((s) => s.verdict === 'pending').length;
    if (pending) warn('pending_in_draft', `草稿里还有 ${pending} 条未裁定（gate 时会拦）`);
  }

  return formatAuditResult(text, gate, doc, errors, warnings);
}
