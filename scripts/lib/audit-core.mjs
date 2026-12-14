/**
 * 事实核查校验（audit）与交付硬门禁（gate）核心深模块（fact-audit/2.0.0）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, withFileLock } from './atomic-io.mjs';
import { cliFail, parseStrictArgs, strFlag } from './cli-args.mjs';
import { verifyDerivedCheck } from './derived-calc.mjs';
import { computeIndexSha256, computeSurfaceSha256, isBlank, sha256FileStream } from './json-hash.mjs';
import { loadSchemaCached, validateSchema } from './schema-validate.mjs';
import { isSkippedCoverage, validateSourceIndexDoc } from './source-index-core.mjs';
import { SURFACE_CONTRACT_VERSION } from './surface-core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const FACT_AUDIT_SCHEMA_PATH = resolve(HERE, '..', '..', 'contracts', 'fact-audit.schema.json');
export const CURRENT_FACT_AUDIT_VERSION = 'fact-audit/2.0.0';
const RETIRED_FACT_AUDIT_VERSIONS = new Set(['fact-audit/1.0.0', 'fact-audit/1.1.0']);

export const AUDIT_INIT_HELP = `用法：
  node fact-check.mjs audit init <成品> --source-index <source-index.json> --surface <surface.json> --out <fact-audit.json> [--checker <id>]

校验成品、来源台账与预扫清单三方哈希一致性及 surface_sha256 未篡改，原子写入 fact-audit/2.0.0 脚手架（含相对路径、三处精确 SHA-256 与逐条 surface_id 孤儿交待槽位）。
`;

export const AUDIT_HELP = `用法：
  node fact-check.mjs audit init <成品> --source-index <source-index.json> --surface <surface.json> --out <fact-audit.json> [--checker <id>]
  node fact-check.mjs audit <fact-audit.json> [--surface <surface.json>] [--text]

校验 fact-audit/2.0.0 结构、绑定哈希、来源台账与算式复算（草稿阶段允许 pending / confirmed / no_source 供作者返修）。
`;

export const GATE_HELP = `用法：
  node fact-check.mjs gate <fact-audit.json> [--surface <surface.json>] [--text]

执行 fact-audit/2.0.0 交付硬门禁：连带全量校验 source-index/4.0.0 来源台账（含未读盲区与关联产物完整性）、
重算预扫结果规范哈希、按显式 surface_id 严格 1:1 核对全部孤儿数字、零 eval 复算全部衍生算式、
拦截未解 pending / confirmed / no_source 与非法来源引用。
`;

function checkForbiddenTolerancePreSchema(doc, err) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return;
  for (const [arrName, idKey] of [['findings', 'id'], ['orphan_notes', 'surface_id']]) {
    if (!Array.isArray(doc[arrName])) continue;
    doc[arrName].forEach((item, i) => {
      const c = item?.check;
      if (c && typeof c === 'object' && Object.prototype.hasOwnProperty.call(c, 'tolerance') && c.tolerance !== undefined) {
        const label = item[idKey] ?? i;
        err(
          'derived_tolerance_forbidden',
          `${arrName}[${i}](${label}) 不允许在 check 中自定义 tolerance（容差由脚本按末位显示精度与前导位下限自动判定）`,
        );
      }
    });
  }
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

  // 直接调用统一来源台账校验核心：校验 source-index/4.0.0、来源血统、盲区完备性（含多层继承）与关联产物完整性
  const idxVal = await validateSourceIndexDoc(src, dirname(srcPath), { strictFiles: gate, stamp: false, _absPath: srcPath });
  if (!idxVal.valid) {
    const detail = idxVal.errors.map((e) => `${e.code}: ${e.message}`).join('；');
    err('source_index_invalid', `来源台账校验未通过（${doc.source_index.path}）：${detail}`);
    return null;
  }

  if (gate && isBlank(doc.source_index.index_sha256)) {
    err('index_sha256_required', 'fact-audit/2.0.0 在 gate 下必须提供非空的 source_index.index_sha256');
  }
  if (doc.source_index.index_sha256) {
    if (src.index_sha256 !== doc.source_index.index_sha256) {
      err('source_index_changed', '来源台账版本已变化，需要续检');
    } else if (computeIndexSha256(src) !== src.index_sha256) {
      err('source_index_changed', '来源台账内容已改动但未重新盖章，需要重新盖章并续检');
    }
  }
  return src;
}

function checkDuplicateSurfaceIdsOnly(orphanNotes, findings, err) {
  const seen = new Map();
  const track = (sid, where) => {
    if (seen.has(sid)) {
      err('duplicate_surface_id', `${where} 重复引用了 surface_id=${sid}（已在 ${seen.get(sid)} 引用）`);
      return;
    }
    seen.set(sid, where);
  };
  orphanNotes.forEach((n, i) => track(n.surface_id, `orphan_notes[${i}](${n.surface_id})`));
  findings.forEach((f, i) => {
    if (!isBlank(f.surface_id)) track(f.surface_id, `findings[${i}](${f.id})`);
  });
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findingContainsExactLiteral(findingSurface, orphanLiteral) {
  const text = String(findingSurface || '');
  const lit = String(orphanLiteral || '');
  if (!lit) return false;
  if (text === lit) return true;
  const pre = /^[-−]/.test(lit)
    ? '(?<![\\d.])'
    : '(?<!\\d,)(?:(?<![\\d.\\-−])|(?<=\\d[-−]))';
  const post = /\d$/.test(lit) ? '(?![\\d.]|,\\d)' : '(?![\\d.])';
  const re = new RegExp(`${pre}${escapeRegex(lit)}${post}`);
  return re.test(text);
}

function reconcileOrphans(unmatchedList, orphanNotes, findings, { gate, err }) {
  const unmatchedById = new Map(unmatchedList.map((u) => [u.id, u]));
  const accountedBy = new Map();

  const claimSurfaceId = (sid, where, literalSurface, { exactLiteral }) => {
    const u = unmatchedById.get(sid);
    if (!u) {
      err('unknown_surface_id', `${where} 引用了预扫清单中不存在的 surface_id：${sid}`);
      return;
    }
    if (accountedBy.has(sid)) {
      err('duplicate_surface_id', `${where} 重复交待了孤儿数字 ${sid}（已在 ${accountedBy.get(sid)} 交待）`);
      return;
    }
    accountedBy.set(sid, where);
    const literalOk = exactLiteral
      ? literalSurface === u.surface
      : findingContainsExactLiteral(literalSurface, u.surface);
    if (!literalOk) {
      err(
        'orphan_surface_mismatch',
        `${where} 的字面值 ${JSON.stringify(literalSurface)} 与预扫清单 ${sid} 的原始字面 ${JSON.stringify(u.surface)} 不一致`,
      );
    }
  };

  orphanNotes.forEach((n, i) => {
    const where = `orphan_notes[${i}](${n.surface_id})`;
    claimSurfaceId(n.surface_id, where, n.surface, { exactLiteral: true });
  });

  findings.forEach((f, i) => {
    if (isBlank(f.surface_id)) return;
    const where = `findings[${i}](${f.id})`;
    claimSurfaceId(f.surface_id, where, f.surface, { exactLiteral: false });
  });

  if (gate) {
    for (const u of unmatchedList) {
      if (!accountedBy.has(u.id)) {
        err(
          'unmatched_number_unaccounted',
          `孤儿数字 ${u.surface}（${u.id}，行 ${u.line}）在可读来源全文未出现，且未在 orphan_notes 或 findings 中按显式 surface_id 交待`,
        );
      }
    }
  }
}

function checkSurface(doc, auditDir, { surfaceArg, gate, srcDoc, cwd = process.cwd() }, err, warn) {
  const hasSurfaceField = Boolean(doc.surface && !isBlank(doc.surface.sha256));
  if (!hasSurfaceField) {
    err('surface_required', 'fact-audit/2.0.0 必须绑定预扫清单 surface.sha256');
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
      checkDuplicateSurfaceIdsOnly(doc.orphan_notes || [], doc.findings || [], err);
      return;
    }
  }

  if (!surfPath) {
    if (gate) {
      err('surface_file_required', 'fact-audit/2.0.0 在 gate 下必须提供可读取的 surface.path 或 --surface <surface.json> 以校验预扫清单与孤儿数字交待');
    }
    checkDuplicateSurfaceIdsOnly(doc.orphan_notes || [], doc.findings || [], err);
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
  if (surfDoc.contract_version !== SURFACE_CONTRACT_VERSION) {
    err(
      'unsupported_surface_contract',
      `不支持的预扫清单契约版本 ${JSON.stringify(surfDoc.contract_version)}；仅支持 ${SURFACE_CONTRACT_VERSION}`,
    );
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

  if (!Array.isArray(surfDoc.unmatched_in_sources)) {
    if (gate) {
      err('surface_unmatched_missing', '预扫清单缺少 unmatched_in_sources —— surface 必须携带 --source-index 运行以启用孤儿数字核对');
    }
    checkDuplicateSurfaceIdsOnly(doc.orphan_notes || [], doc.findings || [], err);
  } else {
    reconcileOrphans(surfDoc.unmatched_in_sources, doc.orphan_notes || [], doc.findings || [], { gate, err });
  }
}

function checkEvidenceSource(evidence, where, sourcesById, err) {
  if (!evidence?.source_id || !sourcesById) return;
  const srcEntry = sourcesById.get(evidence.source_id);
  if (!srcEntry) {
    err('unknown_evidence_source', `${where} evidence.source_id 在来源台账中不存在：${evidence.source_id}`);
  } else if (isSkippedCoverage(srcEntry.coverage?.status)) {
    err(
      'skipped_source_cited_as_evidence',
      `${where} 引用了 coverage.status=${srcEntry.coverage.status} 的未读/已排除来源（${evidence.source_id}）作证据；未读或排除来源不可作为结论依据`,
    );
  } else if (srcEntry.provenance === 'unverified_summary') {
    err(
      'summary_cited_as_evidence',
      `${where} 引用了 provenance=${srcEntry.provenance}（unverified_summary）的来源（${evidence.source_id}）作证据；无原件摘要仅作线索不可作为结论依据`,
    );
  }
}

function checkOrphanNotes(doc, sourcesById, err, warn) {
  (doc.orphan_notes || []).forEach((n, i) => {
    const where = `orphan_notes[${i}](${n.surface_id})`;
    checkEvidenceSource(n.evidence, where, sourcesById, err);

    if (n.category === 'derived') {
      verifyDerivedCheck(n, where, { strictCheckRequired: true, mode: 'orphan', err, warn });
      return;
    }
    if (n.category === 'planned' && isBlank(n.note)) {
      err('orphan_planned_without_note', `${where} 归类为 planned，必须填写非空 note 说明规划设定出处`);
    }
    if (n.category === 'non_factual' && isBlank(n.note)) {
      err('orphan_non_factual_without_note', `${where} 归类为 non_factual，必须填写非空 note 说明非事实归因`);
    }
    if (n.check) {
      verifyDerivedCheck(n, where, { strictCheckRequired: false, mode: 'orphan', err, warn });
    }
  });
}

function checkFindings(doc, sourcesById, { gate }, err, warn) {
  (doc.findings || []).forEach((f, i) => {
    const where = `findings[${i}](${f.id})`;
    checkEvidenceSource(f.evidence, where, sourcesById, err);

    if (f.check || f.kind === 'miscalc') {
      verifyDerivedCheck(f, where, { strictCheckRequired: false, mode: 'finding', err, warn });
    }

    if (f.verdict === 'confirmed' && isBlank(f.note)) {
      err('confirmed_without_note', `${where} 判为 confirmed，但没写具体修改说明 note`);
    }
    if (f.verdict === 'accepted_with_caveat' && f.decided_by !== 'human') {
      err('caveat_not_human', `${where} 带保留地接受必须由人裁定（decided_by=${f.decided_by ?? 'null'}）`);
    }
    if (f.verdict === 'accepted_with_caveat' && isBlank(f.note)) {
      err('caveat_without_note', `${where} 缺少用户接受边界的理由 note`);
    }
    if (f.verdict === 'confirmed' && !f.evidence) {
      warn('confirmed_without_evidence', `${where} 判为 confirmed，但没有指向来源证据`);
    }

    if (!gate) return;

    if (f.verdict === 'pending') err('pending_verdict', `${where} 还没裁定：${f.surface}`);
    if (f.verdict === 'confirmed') err('confirmed_unresolved', `${where} 存在已确认错误未修正：${f.surface}`);
    if (f.verdict === 'no_source') err('no_source_unresolved', `${where} 存在无来源依据项未处理：${f.surface}`);
  });
}

function formatAuditResult(text, gate, doc, errors, warnings) {
  const fatal = errors.length > 0;
  const findingCount = Array.isArray(doc?.findings) ? doc.findings.length : 0;
  const orphanNoteCount = Array.isArray(doc?.orphan_notes) ? doc.orphan_notes.length : 0;
  const confirmedCount = Array.isArray(doc?.findings)
    ? doc.findings.filter((f) => f.verdict === 'confirmed').length
    : 0;

  if (text) {
    const lines = [];
    for (const w of warnings) lines.push(`WARN  [${w.code}] ${w.message}`);
    for (const e of errors) lines.push(`ERROR [${e.code}] ${e.message}`);
    const tail = `共 ${findingCount} 条核查发现、${orphanNoteCount} 条孤儿交待` + (gate && confirmedCount ? `；其中 ${confirmedCount} 条判为要改` : '');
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
      findings: findingCount,
      orphan_notes: orphanNoteCount,
      confirmed: confirmedCount,
    }, null, 2),
  };
}

function toPosixRelative(fromDir, toPath) {
  const rel = relative(fromDir, toPath).split('\\').join('/');
  return rel || '.';
}

export async function runAuditInitCommand(argv, { cwd: rawCwd } = {}) {
  const cwd = rawCwd ? resolve(rawCwd) : process.cwd();
  const parsed = parseStrictArgs(argv, {
    values: ['--source-index', '--surface', '--out', '--checker'],
  });
  if (parsed.help) return { code: 0, stdout: AUDIT_INIT_HELP.trimEnd() };

  const artifactArg = parsed.positionals[0];
  const sourceIndexArg = strFlag(parsed.flags, '--source-index');
  const surfaceArg = strFlag(parsed.flags, '--surface');
  const outArg = strFlag(parsed.flags, '--out');
  const checkerRaw = strFlag(parsed.flags, '--checker');

  if (
    parsed.positionals.length !== 1
    || isBlank(artifactArg)
    || isBlank(sourceIndexArg)
    || isBlank(surfaceArg)
    || isBlank(outArg)
  ) {
    cliFail('用法：node fact-check.mjs audit init <成品> --source-index <source-index.json> --surface <surface.json> --out <fact-audit.json> [--checker <id>]');
  }

  const absArtifact = resolve(cwd, artifactArg);
  const absIndex = resolve(cwd, sourceIndexArg);
  const absSurface = resolve(cwd, surfaceArg);
  const absOut = resolve(cwd, outArg);

  if (!existsSync(absArtifact) || !statSync(absArtifact).isFile()) {
    cliFail(`artifact_absent: 找不到成品文件：${absArtifact}`);
  }
  if (!existsSync(absIndex) || !statSync(absIndex).isFile()) {
    cliFail(`source_index_absent: 找不到来源台账文件：${absIndex}`);
  }
  if (!existsSync(absSurface) || !statSync(absSurface).isFile()) {
    cliFail(`surface_absent: 找不到预扫清单文件：${absSurface}`);
  }

  let srcDoc;
  try {
    srcDoc = JSON.parse(readFileSync(absIndex, 'utf8'));
  } catch (e) {
    cliFail(`source_index_unreadable: 来源台账不是合法 JSON（${e.message}）：${absIndex}`);
  }
  const idxVal = await validateSourceIndexDoc(srcDoc, dirname(absIndex), {
    strictFiles: false,
    stamp: false,
    _absPath: absIndex,
  });
  if (!idxVal.valid) {
    const detail = idxVal.errors.map((e) => `${e.code}: ${e.message}`).join('；');
    cliFail(`source_index_invalid: 来源台账校验未通过：${detail}`);
  }
  if (isBlank(srcDoc.index_sha256)) {
    cliFail('index_sha256_required: 来源台账尚未盖章（index_sha256 为空），请先执行 ledger validate --stamp');
  }
  if (computeIndexSha256(srcDoc) !== srcDoc.index_sha256) {
    cliFail('source_index_changed: 来源台账内容已改动但未重新盖章，请先重新盖章');
  }

  let surfDoc;
  try {
    surfDoc = JSON.parse(readFileSync(absSurface, 'utf8'));
  } catch (e) {
    cliFail(`surface_unreadable: 预扫清单不是合法 JSON（${e.message}）：${absSurface}`);
  }
  if (!surfDoc || typeof surfDoc !== 'object' || Array.isArray(surfDoc)) {
    cliFail(`surface_unreadable: 预扫清单根节点必须是 JSON 对象：${absSurface}`);
  }
  if (surfDoc.contract_version !== SURFACE_CONTRACT_VERSION) {
    cliFail(`unsupported_surface_contract: 不支持的预扫清单契约版本 ${JSON.stringify(surfDoc.contract_version)}；仅支持 ${SURFACE_CONTRACT_VERSION}`);
  }

  const actualSurfaceSha = computeSurfaceSha256(surfDoc);
  if (surfDoc.surface_sha256 !== actualSurfaceSha) {
    cliFail(`surface_sha256_mismatch: 预扫清单内容与声明指纹不一致（疑似被篡改）：重算 ${actualSurfaceSha}，声明 ${surfDoc.surface_sha256 ?? 'null'}`);
  }
  if (!Array.isArray(surfDoc.unmatched_in_sources)) {
    cliFail('surface_unmatched_missing: 预扫清单缺少 unmatched_in_sources，请携带 --source-index 重新运行 surface');
  }

  const actualArtifactSha = await sha256FileStream(absArtifact);
  if (surfDoc.artifact?.sha256 !== actualArtifactSha) {
    cliFail(`surface_artifact_mismatch: 预扫清单绑定的成品哈希（${surfDoc.artifact?.sha256 ?? 'null'}）与当前成品（${actualArtifactSha}）不一致，请重新运行 surface`);
  }
  const surfIndexSha = surfDoc.source_index?.index_sha256 ?? null;
  if (surfIndexSha !== srcDoc.index_sha256) {
    cliFail(`surface_source_index_mismatch: 预扫清单绑定的来源台账哈希（${surfIndexSha ?? 'null'}）与当前来源台账（${srcDoc.index_sha256}）不一致，请重新运行 surface`);
  }

  const outDir = dirname(absOut);
  const nowIso = new Date().toISOString();
  const orphanNotes = surfDoc.unmatched_in_sources.map((u) => ({
    surface_id: u.id,
    surface: u.surface,
    line: u.line,
    category: null,
    note: '',
  }));

  const scaffold = {
    contract_version: CURRENT_FACT_AUDIT_VERSION,
    artifact: {
      path: toPosixRelative(outDir, absArtifact),
      sha256: actualArtifactSha,
    },
    source_index: {
      path: toPosixRelative(outDir, absIndex),
      index_sha256: srcDoc.index_sha256,
      read_at: nowIso,
    },
    surface: {
      path: toPosixRelative(outDir, absSurface),
      sha256: actualSurfaceSha,
      unmatched_count: orphanNotes.length,
    },
    checker: isBlank(checkerRaw) ? null : checkerRaw.trim(),
    checked_at: nowIso,
    findings: [],
    orphan_notes: orphanNotes,
  };

  await withFileLock(absOut, () => {
    atomicWriteFile(absOut, JSON.stringify(scaffold, null, 2) + '\n');
  });

  return {
    code: 0,
    stdout: JSON.stringify({
      ok: true,
      command: 'audit-init',
      contract_version: CURRENT_FACT_AUDIT_VERSION,
      path: absOut,
      artifact_sha256: actualArtifactSha,
      index_sha256: srcDoc.index_sha256,
      surface_sha256: actualSurfaceSha,
      unmatched_count: orphanNotes.length,
    }, null, 2),
  };
}

export async function runAuditOrGateCommand(argv, { gate = false, cwd: rawCwd } = {}) {
  const cwd = rawCwd ? resolve(rawCwd) : process.cwd();
  if (!gate && argv[0] === 'init') {
    return runAuditInitCommand(argv.slice(1), { cwd });
  }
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

  if (doc && typeof doc === 'object' && !Array.isArray(doc) && RETIRED_FACT_AUDIT_VERSIONS.has(doc.contract_version)) {
    err(
      'retired_fact_audit_contract',
      `${doc.contract_version} 已彻底退役，禁止降级或混用旧 suspects[] / blind_spots[] 格式；请升级至 ${CURRENT_FACT_AUDIT_VERSION}`,
    );
    return formatAuditResult(text, gate, doc, errors, warnings);
  }

  checkForbiddenTolerancePreSchema(doc, err);
  validateSchema(doc, loadSchemaCached(FACT_AUDIT_SCHEMA_PATH), err, '$');
  if (errors.length) return formatAuditResult(text, gate, doc, errors, warnings);

  const auditDir = dirname(abs);
  await checkArtifact(doc, auditDir, gate, err, warn);
  const srcDoc = await checkSourceIndex(doc, auditDir, { gate }, err, warn);
  checkSurface(doc, auditDir, { surfaceArg, gate, srcDoc, cwd }, err, warn);

  const sourcesById = srcDoc && Array.isArray(srcDoc.sources)
    ? new Map(srcDoc.sources.map((s) => [s.source_id, s]))
    : null;
  checkOrphanNotes(doc, sourcesById, err, warn);
  checkFindings(doc, sourcesById, { gate }, err, warn);

  if (!gate) {
    const pending = (doc.findings || []).filter((f) => f.verdict === 'pending').length;
    if (pending) warn('pending_in_draft', `草稿里还有 ${pending} 条未裁定（gate 时会拦）`);
  }

  return formatAuditResult(text, gate, doc, errors, warnings);
}
