/**
 * 来源台账（source-index/4.0.0 薄内核）核心深模块：
 * 严格单版本校验、开放 meta、通用 audit_layer.artifacts[] 完整性、精简 CLI 原子写入与 verified_analysis 血统继承。
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, withFileLock } from './atomic-io.mjs';
import { CliExit, cliFail, listFlag, parseStrictArgs, strFlag } from './cli-args.mjs';
import { computeIndexSha256, isBlank, sha256FileStream } from './json-hash.mjs';
import { loadSchemaCached, validateSchema } from './schema-validate.mjs';
import { EXTRACT_HELP, runExtractCommand } from './extract-core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SOURCE_INDEX_SCHEMA_PATH = resolve(HERE, '..', '..', 'contracts', 'source-index.schema.json');

export const CURRENT_CONTRACT_VERSION = 'source-index/4.0.0';
export const VALID_PROVENANCES = new Set(['source', 'verified_derived', 'unverified_summary']);
export const PROVENANCE_RANK = Object.freeze({
  source: 3,
  verified_derived: 2,
  unverified_summary: 1,
});
export const VALID_MODES = new Set([
  'source_file',
  'audit_companion',
  'normalized_table',
  'normalized_corpus',
  'verified_analysis',
]);
export const VALID_COVERAGES = new Set(['full', 'partial', 'sampled', 'excluded', 'unread']);
const SHA256_RE = /^[a-f0-9]{64}$/;
const WIN_ABS_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/;
export const SAFE_SOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isFilesystemRoot(p) {
  const r = resolve(p);
  return dirname(r) === r;
}

export function canonicalResolve(targetPath, maxHops = 20) {
  let cur = resolve(targetPath);
  for (let hop = 0; hop < maxHops; hop += 1) {
    try {
      return realpathSync(cur);
    } catch {
      try {
        const lst = lstatSync(cur);
        if (lst.isSymbolicLink()) {
          cur = resolve(dirname(cur), readlinkSync(cur));
          continue;
        }
      } catch {
        // cur does not exist; walk upward to nearest existing ancestor
      }
      const tail = [];
      let probe = cur;
      let redirected = false;
      while (true) {
        const parent = dirname(probe);
        if (parent === probe) return cur;
        const segment = probe.slice(parent.length + (parent.endsWith(sep) ? 0 : 1));
        tail.unshift(segment);
        probe = parent;
        try {
          const resolvedAncestor = realpathSync(probe);
          return join(resolvedAncestor, ...tail);
        } catch {
          try {
            const lst = lstatSync(probe);
            if (lst.isSymbolicLink()) {
              cur = join(resolve(dirname(probe), readlinkSync(probe)), ...tail);
              redirected = true;
              break;
            }
          } catch {
            // keep climbing
          }
        }
      }
      if (!redirected) return cur;
    }
  }
  return resolve(cur);
}

export function isPathWithin(targetCanonical, rootCanonical) {
  const rel = relative(rootCanonical, targetCanonical);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel));
}

function getPermittedArtifactRoots(indexDir, sourceRoot, auditLayer) {
  const roots = [];
  const canonIdx = canonicalResolve(indexDir);
  if (!isFilesystemRoot(canonIdx)) roots.push(canonIdx);
  if (sourceRoot) {
    const canonSrc = canonicalResolve(sourceRoot);
    if (!isFilesystemRoot(canonSrc) && !roots.includes(canonSrc)) {
      roots.push(canonSrc);
    }
  }
  if (auditLayer?.mode === 'verified_analysis' && auditLayer?.upstream_source_index?.path) {
    const upPath = auditLayer.upstream_source_index.path;
    if (typeof upPath === 'string' && !upPath.includes('\0') && !isBlank(upPath)) {
      const upDir = canonicalResolve(dirname(resolve(indexDir, upPath)));
      if (!isFilesystemRoot(upDir) && !roots.includes(upDir)) roots.push(upDir);
    }
  }
  return roots;
}

function validateArtifactPath(rawPath, indexDir, permittedRoots) {
  if (typeof rawPath !== 'string' || isBlank(rawPath)) {
    return { ok: false, reason: '关联产物路径不能为空' };
  }
  if (rawPath.includes('\0')) {
    return { ok: false, reason: '关联产物路径禁止包含 NUL 字节' };
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || WIN_ABS_PATH_RE.test(rawPath) || isAbsolute(rawPath)) {
    return { ok: false, reason: `关联产物必须使用相对路径，禁止绝对路径：${rawPath}` };
  }
  const absPath = resolve(indexDir, rawPath);
  const canonPath = canonicalResolve(absPath);
  const contained = permittedRoots.some((root) => isPathWithin(canonPath, root));
  if (!contained) {
    return { ok: false, reason: `关联产物相对路径越界逃逸允许根目录：${rawPath}` };
  }
  return { ok: true, absPath, canonPath };
}

export function isValidSourceId(id) {
  return typeof id === 'string' && SAFE_SOURCE_ID_RE.test(id) && !id.includes('..');
}

export function isSkippedCoverage(status) {
  return status === 'unread' || status === 'excluded';
}

/**
 * 血统式最差兜底上限（weakest-link）：
 * - 任一上游为 unverified_summary → 一律降级为 unverified_summary（绝不混源洗白）；
 * - 全部上游为合法 source / verified_derived → 派生分析最高可签发 verified_derived（永不冒充原始 source）；
 * - 空列表或含非法值 → null。
 */
export function computeProvenanceCeiling(provenances) {
  let hasValid = false;
  for (const raw of provenances || []) {
    if (typeof raw !== 'string' || !VALID_PROVENANCES.has(raw)) return null;
    hasValid = true;
    if (raw === 'unverified_summary') return 'unverified_summary';
  }
  return hasValid ? 'verified_derived' : null;
}

function toPosixRelative(fromDir, toAbs) {
  const rel = relative(fromDir, toAbs).split('\\').join('/');
  return rel || '.';
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export const LEDGER_HELP = `用法：
  node fact-check.mjs ledger <子命令> [参数]
  node fact-check.mjs ledger <子命令> --help

子命令：
  init             初始化 source-index/4.0.0 薄内核骨架
  register         登记或更新来源条目（高频平铺参数，或规范 --json <file> / --json-stdin 单条/数组原子写入）
  remove           按 --id 原子移除过时来源条目（阻断仍被 verified_analysis 引用的上游）
  blind-spot       记录或更新研究盲区（blind_spots[].gap_scope）
  extract          按需抽取 PDF / Office 二进制文档纯文本核查底稿（audit_companion）
  import-analysis  导入分析箱产出的 verified_analysis 清单（按最差兜底继承 provenance 上限并递归继承全部盲区）
  validate         校验 source-index/4.0.0 契约、关联产物与文件指纹（可选 --strict-files / --stamp / --text）
`;

export const LEDGER_SUBCOMMAND_HELP = {
  init: `用法：node fact-check.mjs ledger init <source-index.json> --source-root <dir>

初始化空白 source-index/4.0.0 台账并绑定相对 source_root。
`,
  register: `用法：
  node fact-check.mjs ledger register <source-index.json> --id <source_id> --path <rel> --provenance <source|verified_derived|unverified_summary> [选项]
  node fact-check.mjs ledger register <source-index.json> (--json <file> | --json-stdin) [--stamp] [--strict-files]

平铺参数（高频单文件登记）：
  --id <source_id>              全局唯一来源标识
  --path <rel>                  相对 source_root 的文件路径
  --provenance <level>          source | verified_derived | unverified_summary（非 unread/excluded 必填）
  --coverage <status>           full | partial | sampled | excluded | unread（默认 full）
  --read-scope <str>            已读/已覆盖范围（coverage 为 partial/sampled 必填）
  --gap-scope <str>             未读缺口范围（写入 blind_spots[].gap_scope，绝不从 --read-scope 抄写）
  --reason <str>                未读全、排除或未读原因
  --impact <str>                信息不全会让哪些判断不成立

规范 JSON 输入（复杂 audit_layer / artifacts / meta / replaces / 多条原子事务）：
  --json <file>                 读取单个规范 source-index/4.0.0 条目对象或对象数组
  --json-stdin                  从标准输入读取单个规范条目对象或对象数组

通用开关：
  --stamp                       写入前全量校验并盖章 index_sha256
  --strict-files                校验时缺失文件或关联产物视为硬错误
`,
  remove: `用法：node fact-check.mjs ledger remove <source-index.json> --id <source_id>... [--stamp] [--strict-files]

原子移除指定的 source_id 条目（并清理其专属盲区）；若目标仍被剩余 verified_analysis 条目引用则拒绝移除。
`,
  'blind-spot': `用法：node fact-check.mjs ledger blind-spot <source-index.json> [--source-id <id>] --gap-scope <str> --reason <str> --impact <str> [--stamp] [--strict-files]

新增或按 (source_id, gap_scope) 覆盖更新一条盲区说明。
`,
  extract: EXTRACT_HELP,
  'import-analysis': `用法：node fact-check.mjs ledger import-analysis <source-index.json> (--manifest <verified-analysis.json> | --from-analysis <run-dir>) [--id <source_id>] [--provenance <level>] [--stamp] [--strict-files]

从分析箱运行目录或 verified-analysis.json 清单导入一等 verified_analysis 来源条目，
自动计算并校核上游 provenance 上限、固定关联产物哈希并继承全部上游 blind_spots[]。
`,
  validate: `用法：node fact-check.mjs ledger validate <source-index.json> [--text] [--strict-files] [--stamp]

校验 source-index/4.0.0 结构、血统来源等级、盲区配齐、通用关联产物完整性、verified_analysis 递归继承与文件指纹；传入 --stamp 同步写回规范化 index_sha256。
`,
};

async function checkOrigin(root, source, where, strictFiles, err, warn) {
  const skipped = isSkippedCoverage(source.coverage?.status);
  if (isBlank(source.origin.sha256)) {
    if (!skipped) err('origin_hash_required', `${where} coverage.status=${source.coverage?.status} 必须给 origin.sha256`);
  } else if (!SHA256_RE.test(source.origin.sha256)) {
    err('origin_sha256', `${where} origin.sha256 必须是 64 位小写十六进制`);
  }
  if (skipped) return;

  const p = resolve(root, source.origin.path);
  if (!existsSync(p) || !statSync(p).isFile()) {
    const msg = `${where} 来源文件不在磁盘上：${source.origin.path}${strictFiles ? '' : '（离线校验？）'}`;
    if (strictFiles) err('origin_file_absent', msg);
    else warn('origin_file_absent', msg);
    return;
  }
  if (source.origin.sha256 && (await sha256FileStream(p)) !== source.origin.sha256) {
    err('origin_hash_mismatch', `${where} origin.sha256 与磁盘文件不一致：${source.origin.path}`);
  }
  if (source.origin.bytes !== undefined && statSync(p).size !== source.origin.bytes) {
    err('origin_bytes_mismatch', `${where} origin.bytes 与磁盘文件大小不一致：${source.origin.path}`);
  }
}

async function checkAttachedArtifacts(indexDir, sourceRoot, source, where, { strictFiles }, err, warn) {
  const al = source.audit_layer;
  if (!Array.isArray(al?.artifacts) || al.artifacts.length === 0) return;

  const requireFileOnDisk = strictFiles || al.mode === 'verified_analysis';
  const permittedRoots = getPermittedArtifactRoots(indexDir, sourceRoot, al);

  for (let i = 0; i < al.artifacts.length; i += 1) {
    const art = al.artifacts[i];
    if (!isPlainObject(art)) {
      err('artifact_path_invalid', `${where} audit_layer.artifacts[${i}] 必须是规范对象`);
      continue;
    }
    const pathCheck = validateArtifactPath(art.path, indexDir, permittedRoots);
    if (!pathCheck.ok) {
      err('artifact_path_invalid', `${where} audit_layer.artifacts[${i}] ${pathCheck.reason}`);
      continue;
    }
    const { absPath } = pathCheck;
    const isRegularFile = existsSync(absPath) && statSync(absPath).isFile();
    if (!isRegularFile) {
      const msg = `${where} 关联产物不存在或不是普通文件：${art.path}${requireFileOnDisk ? '' : '（离线校验？）'}`;
      if (requireFileOnDisk) err('artifact_missing', msg);
      else warn('artifact_missing', msg);
      continue;
    }
    if (art.non_empty === true && isBlank(readFileSync(absPath, 'utf8'))) {
      err('artifact_empty', `${where} 关联产物声明 non_empty=true 但文件为空或仅含空白：${art.path}`);
    }
    if (!SHA256_RE.test(String(art.sha256 ?? ''))) {
      err('artifact_hash_mismatch', `${where} 关联产物缺少合法 64 位 SHA-256：${art.path}`);
      continue;
    }
    const diskSha = await sha256FileStream(absPath);
    if (diskSha !== art.sha256) {
      err('artifact_hash_mismatch', `${where} 关联产物 sha256 与磁盘文件不一致：${art.path}`);
    }
  }
}

function blindSpotBodyKey(bs) {
  return JSON.stringify([bs.gap_scope ?? '', bs.reason ?? '', bs.impact ?? '']);
}

function addUniqueBlindSpot(targetList, seenKeys, bs) {
  const scope = bs.gap_scope;
  const key = JSON.stringify([bs.source_id ?? null, scope ?? '', bs.reason ?? '', bs.impact ?? '']);
  if (seenKeys.has(key)) return;
  seenKeys.add(key);
  targetList.push({
    source_id: bs.source_id ?? null,
    gap_scope: scope,
    reason: bs.reason,
    impact: bs.impact,
  });
}

async function collectLineageRecursive({
  startDoc,
  startDir,
  startLedgerKey,
  startSourceIds,
  originWhere,
  strictFiles,
  depth,
  ancestors,
  activeNodes,
  visitedNodes,
  upstreamProvs,
  requiredBlindSpots,
  seenBlindSpotKeys,
  transitiveUpstreamIds,
  validateUpstreams,
  err,
}) {
  const MAX_DEPTH = 16;

  async function walk(targetDoc, targetDir, targetLedgerKey, sourceIds, curDepth) {
    if (curDepth > MAX_DEPTH) {
      err('verified_analysis_cycle', `${originWhere} upstream_source_index 嵌套过深或存在环`);
      return;
    }
    if (targetDoc?.contract_version !== CURRENT_CONTRACT_VERSION) {
      err(
        'verified_analysis_upstream_index_invalid',
        `${originWhere} 上游来源台账契约版本不受支持（${JSON.stringify(targetDoc?.contract_version)}）；仅支持 ${CURRENT_CONTRACT_VERSION}`,
      );
      return;
    }
    const targetById = new Map((targetDoc.sources || []).map((s) => [s.source_id, s]));
    const requestedSet = new Set(sourceIds);

    for (const bs of targetDoc.blind_spots || []) {
      if (!bs.source_id || requestedSet.has(bs.source_id)) {
        addUniqueBlindSpot(requiredBlindSpots, seenBlindSpotKeys, bs);
      }
    }

    for (const upId of sourceIds) {
      transitiveUpstreamIds.add(upId);
      const nodeKey = `${targetLedgerKey}#${upId}`;
      if (activeNodes.has(nodeKey)) {
        err('verified_analysis_cycle', `${originWhere} derived_from_sources 存在循环依赖：${upId}`);
        continue;
      }
      if (visitedNodes.has(nodeKey)) continue;

      const upSrc = targetById.get(upId);
      if (!upSrc) {
        err('verified_analysis_unknown_source', `${originWhere} derived_from_sources 指向不存在的上游来源：${upId}`);
        continue;
      }
      if (isSkippedCoverage(upSrc.coverage?.status)) {
        err(
          'verified_analysis_skipped_upstream',
          `${originWhere} derived_from_sources 包含未读/已排除来源（${upId}, status=${upSrc.coverage.status}），严禁将 unread/excluded 作为 verified_analysis 有效上游输入`,
        );
        continue;
      }
      const upIsVa = upSrc.audit_layer?.mode === 'verified_analysis';
      if (typeof upSrc.provenance === 'string' && VALID_PROVENANCES.has(upSrc.provenance) && (!upIsVa || upSrc.provenance !== 'source')) {
        upstreamProvs.push(upSrc.provenance);
      } else {
        err(
          'verified_analysis_upstream_provenance_invalid',
          `${originWhere} 上游来源 ${upId} 的 provenance 不合法：${JSON.stringify(upSrc.provenance)}`,
        );
      }

      if (upIsVa) {
        if (Array.isArray(upSrc.audit_layer.upstream_blind_spots)) {
          for (const bs of upSrc.audit_layer.upstream_blind_spots) {
            addUniqueBlindSpot(requiredBlindSpots, seenBlindSpotKeys, bs);
            if (bs.source_id) transitiveUpstreamIds.add(bs.source_id);
          }
        }
        if (Array.isArray(upSrc.audit_layer.upstream_provenance)) {
          for (const p of upSrc.audit_layer.upstream_provenance) {
            if (typeof p === 'string' && VALID_PROVENANCES.has(p)) upstreamProvs.push(p);
            else {
              err(
                'invalid_provenance_enum',
                `${originWhere} 上游来源 ${upId} 的 upstream_provenance 含非法枚举：${JSON.stringify(p)}`,
              );
            }
          }
        }

        const nextRef = isPlainObject(upSrc.audit_layer.upstream_source_index)
          ? upSrc.audit_layer.upstream_source_index
          : null;
        const nextSources = Array.isArray(upSrc.audit_layer.derived_from_sources)
          ? upSrc.audit_layer.derived_from_sources
          : [];
        activeNodes.add(nodeKey);
        try {
          if (nextRef && typeof nextRef.path === 'string') {
            const absNext = resolve(targetDir, nextRef.path);
            if (!existsSync(absNext) || !statSync(absNext).isFile()) {
              err('verified_analysis_upstream_index_missing', `${originWhere} 上游来源台账不存在：${nextRef.path}`);
            } else if (ancestors.has(absNext)) {
              err('verified_analysis_cycle', `${originWhere} upstream_source_index 存在循环引用：${nextRef.path}`);
            } else {
              let nextDoc = null;
              try {
                nextDoc = JSON.parse(readFileSync(absNext, 'utf8'));
              } catch (e) {
                err('verified_analysis_upstream_index_invalid', `${originWhere} 上游来源台账不是合法 JSON：${e.message}`);
              }
              if (nextDoc) {
                if (nextRef.index_sha256) {
                  if (nextDoc.index_sha256 !== nextRef.index_sha256 || computeIndexSha256(nextDoc) !== nextRef.index_sha256) {
                    err('verified_analysis_upstream_index_changed', `${originWhere} 上游来源台账 index_sha256 已变化或被篡改：${nextRef.path}`);
                  }
                }
                if (validateUpstreams) {
                  const nextAncestors = new Set(ancestors);
                  nextAncestors.add(absNext);
                  const nextVal = await validateSourceIndexDoc(nextDoc, dirname(absNext), {
                    strictFiles,
                    stamp: false,
                    _depth: curDepth + 1,
                    _absPath: absNext,
                    _ancestors: nextAncestors,
                  });
                  if (!nextVal.valid) {
                    err(
                      'verified_analysis_upstream_index_invalid',
                      `${originWhere} 上游来源台账校验未通过：${nextVal.errors.map((e) => e.code).join(', ')}`,
                    );
                  }
                }
                const nextAncestors = new Set(ancestors);
                nextAncestors.add(absNext);
                const savedAncestors = ancestors;
                ancestors = nextAncestors;
                try {
                  await walk(nextDoc, dirname(absNext), absNext, nextSources, curDepth + 1);
                } finally {
                  ancestors = savedAncestors;
                }
              }
            }
          } else if (nextSources.length > 0) {
            await walk(targetDoc, targetDir, targetLedgerKey, nextSources, curDepth + 1);
          }
        } finally {
          activeNodes.delete(nodeKey);
        }
      }

      visitedNodes.add(nodeKey);
    }
  }

  await walk(startDoc, startDir, startLedgerKey, startSourceIds, depth);
}

/**
 * 基于权威递归血统遍历（collectLineageRecursive）判定 verified_analysis 条目是否具备进入预扫数字池的资格：
 * 覆盖同台账与跨项目多跳 upstream_source_index、环检测、菱形 DAG、未读/排除上游与最差兜底 unverified_summary 拦截。
 */
export async function inspectVerifiedAnalysisUpstream(rootDoc, rootIdxAbs, rootSource) {
  const absRoot = resolve(rootIdxAbs);
  const rootDir = dirname(absRoot);
  const al = rootSource?.audit_layer;
  const derivedIds = Array.isArray(al?.derived_from_sources) ? al.derived_from_sources : [];
  if (derivedIds.length === 0 || rootSource?.provenance === 'source') {
    return { eligible: false, reason: 'verified_analysis_upstream_unavailable' };
  }

  const upstreamProvs = [];
  const errors = [];
  const err = (code, message) => errors.push({ code, message });

  if (Array.isArray(al?.upstream_provenance)) {
    for (const p of al.upstream_provenance) {
      if (typeof p === 'string' && VALID_PROVENANCES.has(p)) upstreamProvs.push(p);
      else err('invalid_provenance_enum', `upstream_provenance 含非法枚举：${JSON.stringify(p)}`);
    }
  }

  const upRef = isPlainObject(al?.upstream_source_index) && typeof al.upstream_source_index.path === 'string'
    ? al.upstream_source_index
    : null;
  const activeNodes = new Set([`${absRoot}#${rootSource.source_id}`]);
  const visitedNodes = new Set();
  const ancestors = new Set([absRoot]);
  const requiredBlindSpots = [];
  const seenBlindSpotKeys = new Set();
  const transitiveUpstreamIds = new Set();

  if (upRef) {
    const absUp = resolve(rootDir, upRef.path);
    if (ancestors.has(absUp) || !existsSync(absUp) || !statSync(absUp).isFile()) {
      return { eligible: false, reason: 'verified_analysis_upstream_unavailable' };
    }
    let upDoc;
    try {
      upDoc = JSON.parse(readFileSync(absUp, 'utf8'));
    } catch {
      return { eligible: false, reason: 'verified_analysis_upstream_unavailable' };
    }
    if (!upDoc || upDoc.contract_version !== CURRENT_CONTRACT_VERSION || !Array.isArray(upDoc.sources)) {
      return { eligible: false, reason: 'verified_analysis_upstream_unavailable' };
    }
    if (upRef.index_sha256) {
      if (upDoc.index_sha256 !== upRef.index_sha256 || computeIndexSha256(upDoc) !== upRef.index_sha256) {
        return { eligible: false, reason: 'verified_analysis_upstream_unavailable' };
      }
    }
    ancestors.add(absUp);
    await collectLineageRecursive({
      startDoc: upDoc,
      startDir: dirname(absUp),
      startLedgerKey: absUp,
      startSourceIds: derivedIds,
      originWhere: `surface(${rootSource.source_id})`,
      strictFiles: false,
      depth: 1,
      ancestors,
      activeNodes,
      visitedNodes,
      upstreamProvs,
      requiredBlindSpots,
      seenBlindSpotKeys,
      transitiveUpstreamIds,
      validateUpstreams: false,
      err,
    });
  } else {
    await collectLineageRecursive({
      startDoc: rootDoc,
      startDir: rootDir,
      startLedgerKey: absRoot,
      startSourceIds: derivedIds,
      originWhere: `surface(${rootSource.source_id})`,
      strictFiles: false,
      depth: 1,
      ancestors,
      activeNodes,
      visitedNodes,
      upstreamProvs,
      requiredBlindSpots,
      seenBlindSpotKeys,
      transitiveUpstreamIds,
      validateUpstreams: false,
      err,
    });
  }

  const hasSkippedUp = errors.some((e) => e.code === 'verified_analysis_skipped_upstream');
  const hasUnavailableUp = errors.some((e) => e.code !== 'verified_analysis_skipped_upstream');
  if (hasUnavailableUp) {
    return { eligible: false, reason: 'verified_analysis_upstream_unavailable' };
  }
  if (hasSkippedUp) {
    return { eligible: false, reason: 'verified_analysis_skipped_upstream' };
  }
  if (upstreamProvs.length > 0 && computeProvenanceCeiling(upstreamProvs) === 'unverified_summary') {
    return { eligible: false, reason: 'unverified_summary_provenance' };
  }
  return { eligible: true, reason: null };
}

async function checkVerifiedAnalysisLayer(
  doc,
  indexDir,
  source,
  where,
  sourcesById,
  { strictFiles, sourceRoot, depth, absPath, ancestors, upstreamSourceIds, checkBlindSpots = true },
  err,
  warn,
) {
  const al = source.audit_layer;
  if (!isBlank(al.path)) {
    const p = resolve(indexDir, al.path);
    if (!existsSync(p) || !statSync(p).isFile()) {
      err('audit_layer_missing', `${where} verified_analysis 清单文件不存在：${al.path}`);
    } else if (al.sha256 && (await sha256FileStream(p)) !== al.sha256) {
      err('audit_layer_hash_mismatch', `${where} audit_layer.sha256 与文件不一致：${al.path}`);
    }
  }
  if (isBlank(al.method)) warn('audit_layer_method_absent', `${where} verified_analysis 没记 method（分析箱标识）`);

  if (!Array.isArray(al.artifacts) || al.artifacts.length === 0) {
    err('verified_analysis_artifacts_required', `${where} mode=verified_analysis 必须提供非空 audit_layer.artifacts`);
  } else {
    await checkAttachedArtifacts(indexDir, sourceRoot, source, where, { strictFiles }, err, warn);
  }

  if (!Array.isArray(al.derived_from_sources) || al.derived_from_sources.length === 0) {
    err('verified_analysis_sources_required', `${where} mode=verified_analysis 必须声明 derived_from_sources`);
    return;
  }

  const currentLedgerKey = absPath ? resolve(absPath) : resolve(indexDir, '__current__');
  const upRef = isPlainObject(al.upstream_source_index) && typeof al.upstream_source_index.path === 'string'
    ? al.upstream_source_index
    : null;
  if (!upRef && al.derived_from_sources.includes(source.source_id)) {
    err('verified_analysis_cycle', `${where} derived_from_sources 不能引用自身：${source.source_id}`);
    return;
  }

  const upstreamProvs = [];
  const requiredBlindSpots = [];
  const seenBlindSpotKeys = new Set();
  const transitiveUpstreamIds = new Set();
  const activeNodes = new Set([`${currentLedgerKey}#${source.source_id}`]);
  const visitedNodes = new Set();
  const baseAncestors = new Set(ancestors || []);
  if (absPath) baseAncestors.add(resolve(absPath));

  if (upRef) {
    const absUp = resolve(indexDir, upRef.path);
    if (!existsSync(absUp) || !statSync(absUp).isFile()) {
      err('verified_analysis_upstream_index_missing', `${where} 上游来源台账不存在：${upRef.path}`);
    } else if (baseAncestors.has(absUp)) {
      err('verified_analysis_cycle', `${where} upstream_source_index 存在循环引用：${upRef.path}`);
    } else {
      let upDoc = null;
      try {
        upDoc = JSON.parse(readFileSync(absUp, 'utf8'));
      } catch (e) {
        err('verified_analysis_upstream_index_invalid', `${where} 上游来源台账不是合法 JSON：${e.message}`);
      }
      if (upDoc) {
        if (upRef.index_sha256) {
          if (upDoc.index_sha256 !== upRef.index_sha256 || computeIndexSha256(upDoc) !== upRef.index_sha256) {
            err('verified_analysis_upstream_index_changed', `${where} 上游来源台账 index_sha256 已变化或被篡改：${upRef.path}`);
          }
        }
        const nextAncestors = new Set(baseAncestors);
        nextAncestors.add(absUp);
        if (depth >= 16) {
          err('verified_analysis_cycle', `${where} upstream_source_index 嵌套过深或存在环`);
        } else {
          const upVal = await validateSourceIndexDoc(upDoc, dirname(absUp), {
            strictFiles,
            stamp: false,
            _depth: depth + 1,
            _absPath: absUp,
            _ancestors: nextAncestors,
          });
          if (!upVal.valid) {
            err(
              'verified_analysis_upstream_index_invalid',
              `${where} 上游来源台账校验未通过：${upVal.errors.map((e) => e.code).join(', ')}`,
            );
          }
        }
        if (upDoc.contract_version === CURRENT_CONTRACT_VERSION) {
          await collectLineageRecursive({
            startDoc: upDoc,
            startDir: dirname(absUp),
            startLedgerKey: absUp,
            startSourceIds: al.derived_from_sources,
            originWhere: where,
            strictFiles,
            depth: depth + 1,
            ancestors: nextAncestors,
            activeNodes,
            visitedNodes,
            upstreamProvs,
            requiredBlindSpots,
            seenBlindSpotKeys,
            transitiveUpstreamIds,
            validateUpstreams: false,
            err,
          });
        }
      }
    }
  } else {
    await collectLineageRecursive({
      startDoc: doc,
      startDir: indexDir,
      startLedgerKey: currentLedgerKey,
      startSourceIds: al.derived_from_sources,
      originWhere: where,
      strictFiles,
      depth: depth + 1,
      ancestors: baseAncestors,
      activeNodes,
      visitedNodes,
      upstreamProvs,
      requiredBlindSpots,
      seenBlindSpotKeys,
      transitiveUpstreamIds,
      validateUpstreams: true,
      err,
    });
  }

  for (const tid of transitiveUpstreamIds) upstreamSourceIds.add(tid);

  if (Array.isArray(al.upstream_provenance) && al.upstream_provenance.length > 0) {
    for (const rawProv of al.upstream_provenance) {
      if (!VALID_PROVENANCES.has(rawProv)) {
        err(
          'invalid_provenance_enum',
          `${where} audit_layer.upstream_provenance 包含非法枚举 ${JSON.stringify(rawProv)}；仅允许 source | verified_derived | unverified_summary`,
        );
      } else {
        upstreamProvs.push(rawProv);
      }
    }
  }

  if (Array.isArray(al.upstream_blind_spots)) {
    for (const bs of al.upstream_blind_spots) {
      addUniqueBlindSpot(requiredBlindSpots, seenBlindSpotKeys, bs);
      if (bs.source_id) {
        transitiveUpstreamIds.add(bs.source_id);
        upstreamSourceIds.add(bs.source_id);
      }
    }
  }

  const ceiling = computeProvenanceCeiling(upstreamProvs);
  if (!ceiling) {
    err('verified_analysis_no_readable_upstream', `${where} verified_analysis 没有任何已读且具合法 provenance 的上游来源`);
  } else if (source.provenance && VALID_PROVENANCES.has(source.provenance) && PROVENANCE_RANK[source.provenance] > PROVENANCE_RANK[ceiling]) {
    err(
      'verified_analysis_provenance_laundered',
      `${where} provenance=${source.provenance} 超过上游血统上限 ${ceiling}（禁止混源洗白或冒充原始 source）`,
    );
  }

  if (checkBlindSpots) {
    const currentBlindSpots = doc.blind_spots || [];
    for (const reqBs of requiredBlindSpots) {
      const reqScope = reqBs.gap_scope;
      const inherited = currentBlindSpots.some((cur) => {
        const sameBody = cur.gap_scope === reqScope && cur.reason === reqBs.reason && cur.impact === reqBs.impact;
        if (!sameBody) return false;
        return (
          (cur.source_id ?? null) === (reqBs.source_id ?? null)
          || cur.source_id === source.source_id
          || (cur.source_id && transitiveUpstreamIds.has(cur.source_id))
        );
      });
      if (!inherited) {
        err(
          'verified_analysis_blind_spot_missing',
          `${where} 未完整继承上游盲区：${reqScope}（来源 ${reqBs.source_id ?? '全局'}）`,
        );
      }
    }
  }
}

async function checkAuditLayer(doc, indexDir, source, where, sourcesById, opts, err, warn) {
  if (isSkippedCoverage(source.coverage?.status)) return;

  const al = source.audit_layer;
  if (!al) {
    err('audit_layer_required', `${where} 缺少 audit_layer`);
    return;
  }
  if (al.mode === 'source_file') {
    if (al.path) err('audit_layer_path_unexpected', `${where} mode=source_file 不该有 audit_layer.path`);
    if (al.sha256) err('audit_layer_hash_unexpected', `${where} mode=source_file 不该有 audit_layer.sha256`);
    await checkAttachedArtifacts(indexDir, opts.sourceRoot, source, where, opts, err, warn);
    return;
  }
  if (al.mode === 'verified_analysis') {
    await checkVerifiedAnalysisLayer(doc, indexDir, source, where, sourcesById, opts, err, warn);
    return;
  }
  if (isBlank(al.path)) {
    err('audit_layer_path_required', `${where} mode=${al.mode} 必须给 audit_layer.path`);
  } else {
    const p = resolve(indexDir, al.path);
    if (!existsSync(p) || !statSync(p).isFile()) err('audit_layer_missing', `${where} 派生层文件不存在：${al.path}`);
    else if (al.sha256 && (await sha256FileStream(p)) !== al.sha256) {
      err('audit_layer_hash_mismatch', `${where} audit_layer.sha256 与文件不一致：${al.path}`);
    } else if (!al.sha256) warn('audit_layer_hash_absent', `${where} 派生层没有 sha256，无法复算`);
  }
  if (isBlank(al.method)) warn('audit_layer_method_absent', `${where} 派生层没记 method（提取/转换方式）`);

  if (isBlank(al.derived_from_sha256) && isBlank(al.snapshot_sha256)) {
    err('audit_layer_unbound', `${where} 派生层未绑定上游：derived_from_sha256 与 snapshot_sha256 至少给一个`);
  }

  if (al.mode === 'audit_companion') {
    if (isBlank(al.derived_from_sha256) || al.derived_from_sha256 !== source.origin.sha256) {
      err('audit_companion_source_hash', `${where} 核查底稿必须绑定当前原文件哈希（derived_from_sha256 === origin.sha256）`);
    }
  }

  await checkAttachedArtifacts(indexDir, opts.sourceRoot, source, where, opts, err, warn);
}

function checkCoverage(source, where, err) {
  const c = source.coverage;
  if (c.status === 'sampled' || c.status === 'partial') {
    if (isBlank(c.read_scope)) err('coverage_scope_required', `${where} coverage.status=${c.status} 必须写 coverage.read_scope（实际读到哪）`);
  }
  if (c.status !== 'full') {
    if (isBlank(c.reason)) err('coverage_reason_required', `${where} coverage.status=${c.status} 必须写 coverage.reason`);
    if (isBlank(c.impact_if_incomplete)) {
      err('coverage_impact_required', `${where} coverage.status=${c.status} 必须写 coverage.impact_if_incomplete（未读全或未纳入它会让哪些判断不成立）`);
    }
  }
}

function checkProvenance(doc, err) {
  doc.sources.forEach((s, i) => {
    const where = `sources[${i}](${s.source_id})`;
    const isVa = s.audit_layer?.mode === 'verified_analysis';
    if (!isBlank(s.provenance)) {
      if (!VALID_PROVENANCES.has(s.provenance)) {
        err(
          'invalid_provenance_enum',
          `${where} provenance=${JSON.stringify(s.provenance)} 不属于 ${CURRENT_CONTRACT_VERSION} 受控枚举（仅允许 source | verified_derived | unverified_summary）`,
        );
        return;
      }
      if (s.provenance === 'verified_derived' && !isVa) {
        err(
          'verified_derived_requires_verified_analysis',
          `${where} provenance=verified_derived 仅允许配对 audit_layer.mode=verified_analysis 使用`,
        );
      }
    }
    if (isSkippedCoverage(s.coverage?.status)) return;
    if (isBlank(s.provenance)) {
      err('provenance_required', `${where} 契约 ${CURRENT_CONTRACT_VERSION} 要求登记 provenance（source/verified_derived/unverified_summary）—— 哈希只能证明文件没被改，证明不了内容血统可信`);
    }
  });
}

function checkBlindSpots(doc, seen, upstreamSourceIds, err) {
  const bySource = new Map();
  (doc.blind_spots || []).forEach((b, i) => {
    if (isBlank(b.gap_scope)) {
      err('blind_spot_gap_scope_required', `blind_spots[${i}] 缺少非空的 gap_scope（未读缺口范围）`);
    }
    if (b.source_id) {
      if (!seen.has(b.source_id) && !upstreamSourceIds.has(b.source_id)) {
        err('blind_spot_unknown_source', `blind_spots[${i}].source_id 指向不存在的来源：${b.source_id}`);
      }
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

function unsupportedVersionMessage(ver) {
  return `不支持的来源台账契约版本 ${JSON.stringify(ver)}；仅支持 ${CURRENT_CONTRACT_VERSION}，请升级该台账至 ${CURRENT_CONTRACT_VERSION}（薄内核顶层字段 + 开放 meta + 三值 provenance + read_scope/gap_scope + audit_layer.artifacts）`;
}

export async function validateSourceIndexDoc(
  doc,
  indexDir,
  { strictFiles = false, stamp = false, _depth = 0, _absPath = null, _ancestors = null } = {},
) {
  const errors = [];
  const warnings = [];
  const err = (code, message) => errors.push({ code, message });
  const warn = (code, message) => warnings.push({ code, message });

  if (isPlainObject(doc) && typeof doc.contract_version === 'string' && doc.contract_version !== CURRENT_CONTRACT_VERSION) {
    err('unsupported_contract_version', unsupportedVersionMessage(doc.contract_version));
    return {
      valid: false,
      errors,
      warnings,
      checked: { sources: Array.isArray(doc.sources) ? doc.sources.length : 0, blind_spots: Array.isArray(doc.blind_spots) ? doc.blind_spots.length : 0 },
    };
  }

  const schema = loadSchemaCached(SOURCE_INDEX_SCHEMA_PATH);
  validateSchema(doc, schema, err, '$');
  if (errors.length) {
    return {
      valid: false,
      errors,
      warnings,
      checked: { sources: (doc?.sources || []).length, blind_spots: (doc?.blind_spots || []).length },
    };
  }

  const root = resolve(indexDir, doc.source_root || '.');
  const seen = new Map();
  const sourcesById = new Map();
  const upstreamSourceIds = new Set();
  doc.sources.forEach((s, i) => {
    if (!isValidSourceId(s.source_id)) {
      err('invalid_source_id', `sources[${i}] source_id 非法（禁止冒号、斜杠与 ..）：${s.source_id}`);
    }
    if (seen.has(s.source_id)) err('duplicate_source_id', `source_id 重复：${s.source_id}`);
    seen.set(s.source_id, i);
    sourcesById.set(s.source_id, s);
    if (s.audit_layer?.mode === 'verified_analysis' && Array.isArray(s.audit_layer.derived_from_sources)) {
      for (const upId of s.audit_layer.derived_from_sources) upstreamSourceIds.add(upId);
    }
  });

  const ancestors = new Set(_ancestors || []);
  if (_absPath) ancestors.add(resolve(_absPath));

  for (let i = 0; i < doc.sources.length; i += 1) {
    const s = doc.sources[i];
    const where = `sources[${i}](${s.source_id})`;
    await checkOrigin(root, s, where, strictFiles, err, warn);
    await checkAuditLayer(
      doc,
      indexDir,
      s,
      where,
      sourcesById,
      { strictFiles, sourceRoot: root, depth: _depth, absPath: _absPath, ancestors, upstreamSourceIds },
      err,
      warn,
    );
    checkCoverage(s, where, err);
  }
  checkProvenance(doc, err);
  checkBlindSpots(doc, seen, upstreamSourceIds, err);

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

export async function validateSourceIndexFile(abs, { strictFiles = false, stamp = false, text = false } = {}) {
  if (!stamp) {
    const doc = JSON.parse(readFileSync(abs, 'utf8'));
    const result = await validateSourceIndexDoc(doc, dirname(abs), { strictFiles, stamp: false, _absPath: abs });
    return { doc, ...result };
  }
  return withFileLock(abs, async () => {
    const doc = JSON.parse(readFileSync(abs, 'utf8'));
    const result = await validateSourceIndexDoc(doc, dirname(abs), { strictFiles, stamp: true, _absPath: abs });
    let stderr = null;
    if (result.valid) {
      const next = { ...doc, index_sha256: result.computed_index_sha256 };
      atomicWriteFile(abs, JSON.stringify(next, null, 2) + '\n');
      if (!text) stderr = `已写入 index_sha256 = ${next.index_sha256}`;
      doc.index_sha256 = next.index_sha256;
    }
    return { doc, stderr, ...result };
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

function readIndexFile(indexPath) {
  const abs = resolve(indexPath);
  if (!existsSync(abs)) cliFail(`找不到来源台账文件：${abs}`);
  let doc;
  try {
    doc = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (e) {
    cliFail(`来源台账不是合法 JSON：${e.message}`);
  }
  if (!isPlainObject(doc) || !Array.isArray(doc.sources)) {
    cliFail(`来源台账缺少 sources 数组：${abs}`);
  }
  return { abs, doc };
}

function assertWritableLedger(doc) {
  if (doc?.contract_version !== CURRENT_CONTRACT_VERSION) {
    cliFail(`unsupported_contract_version: ${unsupportedVersionMessage(doc?.contract_version)}`);
  }
}

async function validateWrittenVerifiedAnalysisLineage(doc, abs, builtList, { strictFiles = false } = {}) {
  const vaEntries = builtList
    .map((b) => b.entry)
    .filter((entry) => entry?.audit_layer?.mode === 'verified_analysis' && !isSkippedCoverage(entry.coverage?.status));
  if (vaEntries.length === 0) return;

  const indexDir = dirname(abs);
  const sourceRoot = resolve(indexDir, doc.source_root || '.');
  const sourcesById = new Map((doc.sources || []).map((s) => [s.source_id, s]));
  const upstreamSourceIds = new Set();
  const ancestors = new Set([resolve(abs)]);
  const errors = [];
  const warnings = [];
  const err = (code, message) => errors.push({ code, message });
  const warn = (code, message) => warnings.push({ code, message });

  for (const entry of vaEntries) {
    const idx = (doc.sources || []).findIndex((s) => s.source_id === entry.source_id);
    const where = `sources[${idx >= 0 ? idx : '?'}](${entry.source_id})`;
    await checkVerifiedAnalysisLayer(
      doc,
      indexDir,
      entry,
      where,
      sourcesById,
      { strictFiles, sourceRoot, depth: 0, absPath: abs, ancestors, upstreamSourceIds, checkBlindSpots: false },
      err,
      warn,
    );
  }

  if (errors.length > 0) {
    throw new CliExit(1, {
      stdout: formatSourceIndexReport({
        valid: false,
        errors,
        warnings,
        checked: { sources: (doc.sources || []).length, blind_spots: (doc.blind_spots || []).length },
      }, false),
    });
  }
}

async function writeDoc(abs, doc, { stamp = false, strictFiles = false } = {}) {
  assertWritableLedger(doc);
  doc.contract_version = CURRENT_CONTRACT_VERSION;
  if (!Array.isArray(doc.blind_spots)) doc.blind_spots = [];
  if (stamp) {
    const result = await validateSourceIndexDoc(doc, dirname(abs), { strictFiles, stamp: true, _absPath: abs });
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

const ALLOWED_REG_ENTRY_KEYS = new Set([
  'source_id',
  'origin',
  'provenance',
  'coverage',
  'audit_layer',
  'meta',
  'blind_spot',
  'blind_spots',
  'replaces',
]);
const ALLOWED_ORIGIN_KEYS = new Set(['path', 'sha256', 'bytes']);
const ALLOWED_COVERAGE_KEYS = new Set(['status', 'read_scope', 'reason', 'impact_if_incomplete']);
const ALLOWED_AUDIT_LAYER_KEYS = new Set([
  'mode', 'path', 'sha256', 'derived_from_sha256', 'snapshot_sha256',
  'method', 'anchor_marks', 'artifacts', 'derived_from_sources',
  'upstream_source_index', 'upstream_provenance', 'upstream_blind_spots',
]);
const ALLOWED_ARTIFACT_KEYS = new Set(['path', 'sha256', 'non_empty', 'role']);
const ALLOWED_UPSTREAM_INDEX_KEYS = new Set(['path', 'index_sha256']);
const ALLOWED_BLIND_SPOT_KEYS = new Set(['source_id', 'gap_scope', 'reason', 'impact']);

function assertOnlyAllowedKeys(obj, allowed, contextLabel, hint = '') {
  const unknown = Object.keys(obj).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    const suffix = hint ? `（${hint}）` : '';
    cliFail(`${contextLabel} 包含未知或已退役字段：${unknown.join(', ')}${suffix}`);
  }
}

async function pinAttachedArtifacts(indexDir, sourceRoot, auditLayer, rawArtifacts, errPrefix = '') {
  if (!Array.isArray(rawArtifacts)) {
    cliFail(`${errPrefix}audit_layer.artifacts 必须是规范对象数组`);
  }
  const permittedRoots = getPermittedArtifactRoots(indexDir, sourceRoot, auditLayer);
  const pinned = [];
  for (let i = 0; i < rawArtifacts.length; i += 1) {
    const art = rawArtifacts[i];
    if (!isPlainObject(art)) {
      cliFail(`${errPrefix}audit_layer.artifacts[${i}] 必须是规范对象 { path, sha256?, non_empty?, role? }`);
    }
    assertOnlyAllowedKeys(
      art,
      ALLOWED_ARTIFACT_KEYS,
      `${errPrefix}audit_layer.artifacts[${i}]`,
      '仅允许 path, sha256, non_empty, role',
    );
    const pathCheck = validateArtifactPath(art.path, indexDir, permittedRoots);
    if (!pathCheck.ok) {
      cliFail(`${errPrefix}artifact_path_invalid: audit_layer.artifacts[${i}] ${pathCheck.reason}`);
    }
    const { absPath } = pathCheck;
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      cliFail(`${errPrefix}artifact_missing: 关联产物不存在或不是普通文件：${art.path}`);
    }
    if (art.non_empty !== undefined && typeof art.non_empty !== 'boolean') {
      cliFail(`${errPrefix}audit_layer.artifacts[${i}].non_empty 必须是布尔值`);
    }
    if (art.role !== undefined && art.role !== null && (typeof art.role !== 'string' || isBlank(art.role))) {
      cliFail(`${errPrefix}audit_layer.artifacts[${i}].role 必须是非空字符串或 null`);
    }
    if (art.non_empty === true && isBlank(readFileSync(absPath, 'utf8'))) {
      cliFail(`${errPrefix}artifact_empty: 关联产物声明 non_empty=true 但文件为空或仅含空白：${art.path}`);
    }
    if (art.sha256 !== undefined && art.sha256 !== null && !SHA256_RE.test(String(art.sha256))) {
      cliFail(`${errPrefix}artifact_hash_mismatch: audit_layer.artifacts[${i}].sha256 必须是 64 位小写十六进制`);
    }
    const diskSha = await sha256FileStream(absPath);
    if (art.sha256 && art.sha256 !== diskSha) {
      cliFail(`${errPrefix}artifact_hash_mismatch: 关联产物 sha256 与磁盘文件不一致：${art.path}`);
    }
    pinned.push({
      path: art.path,
      sha256: diskSha,
      ...(art.non_empty !== undefined ? { non_empty: art.non_empty } : {}),
      ...(art.role !== undefined && art.role !== null ? { role: art.role } : {}),
    });
  }
  return pinned;
}

async function buildAuditLayer(indexDir, sourceRoot, rawAl, { originSha256, skipped }, errPrefix = '') {
  if (rawAl === null) {
    if (skipped) return null;
    cliFail(`${errPrefix}非 unread/excluded 来源的 audit_layer 不能为 null`);
  }
  const alSpec = rawAl ?? { mode: 'source_file' };
  const mode = alSpec.mode ?? 'source_file';
  if (!VALID_MODES.has(mode)) {
    cliFail(`${errPrefix}非法 audit_layer.mode ${JSON.stringify(mode)}；必须是 ${[...VALID_MODES].join(' | ')}`);
  }

  if (mode === 'source_file') {
    if (!isBlank(alSpec.path)) {
      cliFail(`${errPrefix}mode=source_file 时不得传入 audit_layer.path`);
    }
    if (!isBlank(alSpec.sha256)) {
      cliFail(`${errPrefix}mode=source_file 时不得传入 audit_layer.sha256`);
    }
    let pinnedArtifacts = null;
    if (!skipped && Array.isArray(alSpec.artifacts) && alSpec.artifacts.length > 0) {
      pinnedArtifacts = await pinAttachedArtifacts(indexDir, sourceRoot, { mode }, alSpec.artifacts, errPrefix);
    }
    return {
      mode: 'source_file',
      path: null,
      sha256: null,
      derived_from_sha256: null,
      snapshot_sha256: null,
      method: alSpec.method ?? null,
      anchor_marks: null,
      ...(pinnedArtifacts ? { artifacts: pinnedArtifacts } : {}),
    };
  }

  if (mode === 'verified_analysis') {
    if (!Array.isArray(alSpec.artifacts) || alSpec.artifacts.length === 0) {
      cliFail(`${errPrefix}mode=verified_analysis 必须提供非空 audit_layer.artifacts`);
    }
    if (!Array.isArray(alSpec.derived_from_sources) || alSpec.derived_from_sources.length === 0) {
      cliFail(`${errPrefix}mode=verified_analysis 必须提供非空 audit_layer.derived_from_sources`);
    }
    for (const upId of alSpec.derived_from_sources) {
      if (!isValidSourceId(upId)) {
        cliFail(`${errPrefix}audit_layer.derived_from_sources 包含非法 source_id：${JSON.stringify(upId)}`);
      }
    }

    let upstreamIndexObj = null;
    if (alSpec.upstream_source_index !== undefined && alSpec.upstream_source_index !== null) {
      const ref = alSpec.upstream_source_index;
      if (!isPlainObject(ref) || isBlank(ref.path)) {
        cliFail(`${errPrefix}audit_layer.upstream_source_index 必须是规范对象 { path, index_sha256? }`);
      }
      assertOnlyAllowedKeys(ref, ALLOWED_UPSTREAM_INDEX_KEYS, `${errPrefix}audit_layer.upstream_source_index`);
      const absUp = resolve(indexDir, ref.path);
      if (!existsSync(absUp) || !statSync(absUp).isFile()) {
        cliFail(`${errPrefix}上游来源台账不存在：${ref.path}`);
      }
      let upDoc;
      try {
        upDoc = JSON.parse(readFileSync(absUp, 'utf8'));
      } catch (e) {
        cliFail(`${errPrefix}上游来源台账不是合法 JSON：${e.message}`);
      }
      assertWritableLedger(upDoc);
      if (ref.index_sha256 !== undefined && ref.index_sha256 !== null && !SHA256_RE.test(String(ref.index_sha256))) {
        cliFail(`${errPrefix}upstream_source_index.index_sha256 必须是 64 位小写十六进制`);
      }
      upstreamIndexObj = {
        path: ref.path,
        index_sha256: ref.index_sha256 ?? upDoc.index_sha256 ?? null,
      };
    }

    const pinnedArtifacts = await pinAttachedArtifacts(
      indexDir,
      sourceRoot,
      { mode: 'verified_analysis', ...(upstreamIndexObj ? { upstream_source_index: upstreamIndexObj } : {}) },
      alSpec.artifacts,
      errPrefix,
    );

    let manifestSha = null;
    if (!isBlank(alSpec.path)) {
      const absManifest = resolve(indexDir, alSpec.path);
      if (!existsSync(absManifest) || !statSync(absManifest).isFile()) {
        cliFail(`${errPrefix}verified_analysis 清单文件不存在：${alSpec.path}`);
      }
      manifestSha = await sha256FileStream(absManifest);
      if (alSpec.sha256 && alSpec.sha256 !== manifestSha) {
        cliFail(`${errPrefix}audit_layer.sha256 与清单文件不一致：${alSpec.path}`);
      }
    }

    return {
      mode: 'verified_analysis',
      path: alSpec.path ?? null,
      sha256: manifestSha,
      derived_from_sha256: alSpec.derived_from_sha256 ?? null,
      snapshot_sha256: alSpec.snapshot_sha256 ?? null,
      method: alSpec.method ?? null,
      anchor_marks: null,
      artifacts: pinnedArtifacts,
      derived_from_sources: alSpec.derived_from_sources,
      ...(upstreamIndexObj ? { upstream_source_index: upstreamIndexObj } : {}),
      ...(Array.isArray(alSpec.upstream_provenance) ? { upstream_provenance: alSpec.upstream_provenance } : {}),
      ...(Array.isArray(alSpec.upstream_blind_spots) ? { upstream_blind_spots: alSpec.upstream_blind_spots } : {}),
    };
  }

  // audit_companion | normalized_table | normalized_corpus
  if (skipped && isBlank(alSpec.path)) {
    return {
      mode,
      path: null,
      sha256: null,
      derived_from_sha256: null,
      snapshot_sha256: null,
      method: alSpec.method ?? null,
      anchor_marks: alSpec.anchor_marks ?? null,
    };
  }
  const auditPath = alSpec.path;
  if (isBlank(auditPath)) {
    cliFail(`${errPrefix}mode=${mode} 时必须传入 audit_layer.path`);
  }
  const absAudit = resolve(indexDir, auditPath);
  if (!existsSync(absAudit) || !statSync(absAudit).isFile()) {
    cliFail(`${errPrefix}派生层文件不存在：${auditPath}`);
  }
  const diskAuditSha = await sha256FileStream(absAudit);
  if (alSpec.sha256 !== undefined && alSpec.sha256 !== null) {
    if (!SHA256_RE.test(String(alSpec.sha256))) {
      cliFail(`${errPrefix}audit_layer.sha256 必须是 64 位小写十六进制`);
    }
    if (alSpec.sha256 !== diskAuditSha) {
      cliFail(`${errPrefix}audit_layer.sha256 与磁盘文件不一致：${auditPath}`);
    }
  }
  const snapshotSha = alSpec.snapshot_sha256 ?? null;
  if (snapshotSha !== null && !SHA256_RE.test(snapshotSha)) {
    cliFail(`${errPrefix}audit_layer.snapshot_sha256 必须是 64 位小写十六进制`);
  }
  const explicitDerived = alSpec.derived_from_sha256;
  if (explicitDerived !== undefined && explicitDerived !== null && !SHA256_RE.test(explicitDerived)) {
    cliFail(`${errPrefix}audit_layer.derived_from_sha256 必须是 64 位小写十六进制`);
  }
  const derivedFrom = explicitDerived ?? (skipped ? null : originSha256);

  let pinnedArtifacts = null;
  if (!skipped && Array.isArray(alSpec.artifacts) && alSpec.artifacts.length > 0) {
    pinnedArtifacts = await pinAttachedArtifacts(indexDir, sourceRoot, { mode }, alSpec.artifacts, errPrefix);
  }

  return {
    mode,
    path: auditPath,
    sha256: diskAuditSha,
    derived_from_sha256: derivedFrom,
    snapshot_sha256: snapshotSha,
    method: alSpec.method ?? null,
    anchor_marks: alSpec.anchor_marks ?? null,
    ...(pinnedArtifacts ? { artifacts: pinnedArtifacts } : {}),
  };
}

function parseBlindSpotItem(raw, defaultSourceId, errPrefix) {
  if (!isPlainObject(raw)) cliFail(`${errPrefix}必须是规范盲区对象 { gap_scope, reason, impact }`);
  assertOnlyAllowedKeys(
    raw,
    ALLOWED_BLIND_SPOT_KEYS,
    errPrefix,
    '仅允许 source_id, gap_scope, reason, impact（scope 已退役，请改用 gap_scope）',
  );
  if (isBlank(raw.gap_scope) || isBlank(raw.reason) || isBlank(raw.impact)) {
    cliFail(`${errPrefix}必须提供非空的 gap_scope、reason 与 impact`);
  }
  const sid = raw.source_id === undefined ? defaultSourceId : raw.source_id;
  if (sid !== null && !isValidSourceId(sid)) {
    cliFail(`${errPrefix}source_id 非法：${JSON.stringify(sid)}`);
  }
  return {
    source_id: sid,
    gap_scope: String(raw.gap_scope),
    reason: String(raw.reason),
    impact: String(raw.impact),
  };
}

function parseCanonicalRegisterItem(raw, idx, isArray) {
  const errPrefix = isArray ? `json[${idx}] ` : 'json ';
  if (!isPlainObject(raw)) {
    cliFail(`${errPrefix}必须是 source-index/4.0.0 规范条目对象`);
  }
  assertOnlyAllowedKeys(
    raw,
    ALLOWED_REG_ENTRY_KEYS,
    errPrefix.trim(),
    '仅接受 source-index/4.0.0 规范字段：source_id, origin, provenance, coverage, audit_layer, meta, blind_spot, blind_spots, replaces；消费方自定义元数据（role/kind/notes/url/counts/anchors 等）请放入 meta',
  );

  const sourceId = raw.source_id;
  if (isBlank(sourceId)) cliFail(`${errPrefix}缺少必填字段 source_id`);
  if (!isValidSourceId(sourceId)) {
    cliFail(`${errPrefix}非法 source_id ${JSON.stringify(sourceId)}；仅允许 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ 且不得含 ..`);
  }

  if (!isPlainObject(raw.origin)) {
    cliFail(`${errPrefix}缺少规范 origin 对象 { path, sha256?, bytes? }`);
  }
  assertOnlyAllowedKeys(raw.origin, ALLOWED_ORIGIN_KEYS, `${errPrefix}origin`, '仅允许 path, sha256, bytes；url 请移入 meta');
  if (isBlank(raw.origin.path)) cliFail(`${errPrefix}origin.path 必须是非空相对路径`);
  if (raw.origin.sha256 !== undefined && raw.origin.sha256 !== null && !SHA256_RE.test(String(raw.origin.sha256))) {
    cliFail(`${errPrefix}origin.sha256 必须是 64 位小写十六进制`);
  }
  if (raw.origin.bytes !== undefined && (!Number.isInteger(raw.origin.bytes) || raw.origin.bytes < 0)) {
    cliFail(`${errPrefix}origin.bytes 必须是非负整数`);
  }

  let coverage = { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null };
  if (raw.coverage !== undefined) {
    if (!isPlainObject(raw.coverage)) {
      cliFail(`${errPrefix}coverage 必须是规范对象 { status, read_scope?, reason?, impact_if_incomplete? }`);
    }
    assertOnlyAllowedKeys(
      raw.coverage,
      ALLOWED_COVERAGE_KEYS,
      `${errPrefix}coverage`,
      '仅允许 status, read_scope, reason, impact_if_incomplete（scope 已退役，counts 请移入 meta）',
    );
    const st = raw.coverage.status;
    if (!VALID_COVERAGES.has(st)) {
      cliFail(`${errPrefix}coverage.status 非法：${JSON.stringify(st)}；允许 ${[...VALID_COVERAGES].join(' | ')}`);
    }
    for (const field of ['read_scope', 'reason', 'impact_if_incomplete']) {
      if (raw.coverage[field] !== undefined && raw.coverage[field] !== null && typeof raw.coverage[field] !== 'string') {
        cliFail(`${errPrefix}coverage.${field} 必须是字符串或 null`);
      }
    }
    coverage = {
      status: st,
      read_scope: raw.coverage.read_scope ?? null,
      reason: raw.coverage.reason ?? null,
      impact_if_incomplete: raw.coverage.impact_if_incomplete ?? null,
    };
  }

  const provenance = raw.provenance === null ? undefined : raw.provenance;
  if (provenance !== undefined && !VALID_PROVENANCES.has(provenance)) {
    cliFail(`${errPrefix}非法 provenance ${JSON.stringify(provenance)}；必须是 source | verified_derived | unverified_summary`);
  }

  const hasAuditLayer = Object.prototype.hasOwnProperty.call(raw, 'audit_layer');
  let auditLayerSpec = undefined;
  if (hasAuditLayer) {
    if (raw.audit_layer === null) {
      auditLayerSpec = null;
    } else if (!isPlainObject(raw.audit_layer)) {
      cliFail(`${errPrefix}audit_layer 必须是规范对象或 null`);
    } else {
      assertOnlyAllowedKeys(
        raw.audit_layer,
        ALLOWED_AUDIT_LAYER_KEYS,
        `${errPrefix}audit_layer`,
        'analysis_artifacts 已退役，请改用 audit_layer.artifacts',
      );
      for (const field of ['path', 'sha256', 'derived_from_sha256', 'snapshot_sha256', 'method', 'anchor_marks']) {
        if (raw.audit_layer[field] !== undefined && raw.audit_layer[field] !== null && typeof raw.audit_layer[field] !== 'string') {
          cliFail(`${errPrefix}audit_layer.${field} 必须是字符串或 null`);
        }
      }
      if (raw.audit_layer.upstream_provenance !== undefined && raw.audit_layer.upstream_provenance !== null) {
        if (!Array.isArray(raw.audit_layer.upstream_provenance) || !raw.audit_layer.upstream_provenance.every((p) => VALID_PROVENANCES.has(p))) {
          cliFail(`${errPrefix}audit_layer.upstream_provenance 必须是 source | verified_derived | unverified_summary 数组`);
        }
      }
      if (raw.audit_layer.upstream_blind_spots !== undefined && raw.audit_layer.upstream_blind_spots !== null) {
        if (!Array.isArray(raw.audit_layer.upstream_blind_spots)) {
          cliFail(`${errPrefix}audit_layer.upstream_blind_spots 必须是数组`);
        }
        raw.audit_layer.upstream_blind_spots.forEach((b, bIdx) => {
          parseBlindSpotItem(b, null, `${errPrefix}audit_layer.upstream_blind_spots[${bIdx}]`);
        });
      }
      auditLayerSpec = raw.audit_layer;
    }
  }

  const hasMeta = Object.prototype.hasOwnProperty.call(raw, 'meta');
  if (hasMeta && !isPlainObject(raw.meta)) {
    cliFail(`${errPrefix}meta 必须是 JSON 对象`);
  }

  const blindSpots = [];
  if (raw.blind_spot !== undefined && raw.blind_spot !== null) {
    blindSpots.push(parseBlindSpotItem(raw.blind_spot, sourceId, `${errPrefix}blind_spot`));
  }
  if (raw.blind_spots !== undefined && raw.blind_spots !== null) {
    if (!Array.isArray(raw.blind_spots)) cliFail(`${errPrefix}blind_spots 必须是数组`);
    raw.blind_spots.forEach((b, bIdx) => {
      blindSpots.push(parseBlindSpotItem(b, sourceId, `${errPrefix}blind_spots[${bIdx}]`));
    });
  }

  const replaces = [];
  if (raw.replaces !== undefined && raw.replaces !== null) {
    if (!Array.isArray(raw.replaces) || !raw.replaces.every((x) => isValidSourceId(x))) {
      cliFail(`${errPrefix}replaces 必须是合法 source_id 字符串数组`);
    }
    replaces.push(...raw.replaces);
  }

  return {
    sourceId,
    originRel: String(raw.origin.path),
    expectedOriginSha256: raw.origin.sha256 ?? null,
    provenance,
    coverage,
    hasAuditLayer,
    auditLayerSpec,
    hasMeta,
    meta: hasMeta ? raw.meta : undefined,
    blindSpots,
    replaces,
    fromFlatFlags: false,
    errPrefix,
  };
}

function flatFlagsToSpec(flags) {
  const sourceId = strFlag(flags, '--id');
  const originRel = strFlag(flags, '--path');
  const provenance = strFlag(flags, '--provenance');
  const coverageStatus = strFlag(flags, '--coverage') ?? 'full';
  const readScope = strFlag(flags, '--read-scope') ?? null;
  const gapScope = strFlag(flags, '--gap-scope') ?? null;
  const reason = strFlag(flags, '--reason') ?? null;
  const impact = strFlag(flags, '--impact') ?? null;

  if (isBlank(sourceId)) cliFail('register 必须提供 --id');
  if (!isValidSourceId(sourceId)) {
    cliFail(`非法 source_id ${JSON.stringify(sourceId)}；仅允许 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ 且不得含 ..`);
  }
  if (isBlank(originRel)) cliFail('register 必须提供 --path');
  if (!VALID_COVERAGES.has(coverageStatus)) {
    cliFail(`register --coverage 非法：${JSON.stringify(coverageStatus)}；允许 ${[...VALID_COVERAGES].join(' | ')}`);
  }
  if (provenance !== undefined && !VALID_PROVENANCES.has(provenance)) {
    cliFail(`非法 --provenance ${JSON.stringify(provenance)}；必须是 source | verified_derived | unverified_summary`);
  }
  if (!isBlank(gapScope) && (isBlank(reason) || isBlank(impact))) {
    if (coverageStatus !== 'partial' && coverageStatus !== 'sampled') {
      cliFail('提供 --gap-scope 时必须同时提供 --reason 与 --impact');
    }
  }
  const blindSpots = !isBlank(gapScope) && !isBlank(reason) && !isBlank(impact)
    ? [{ source_id: sourceId, gap_scope: gapScope, reason, impact }]
    : [];

  return {
    sourceId,
    originRel,
    expectedOriginSha256: null,
    provenance,
    coverage: {
      status: coverageStatus,
      read_scope: readScope,
      reason,
      impact_if_incomplete: impact,
    },
    hasAuditLayer: false,
    auditLayerSpec: undefined,
    hasMeta: false,
    meta: undefined,
    blindSpots,
    rawGapScope: gapScope,
    replaces: [],
    fromFlatFlags: true,
    errPrefix: '',
  };
}

async function validateAndBuildEntry(indexDir, sourceRoot, spec, existingEntry = null, existingBlindSpots = []) {
  const { errPrefix, sourceId, originRel, provenance, coverage } = spec;
  const skipped = isSkippedCoverage(coverage.status);

  if (!skipped && provenance === undefined) {
    cliFail(`${errPrefix}provenance 为必填项（source | verified_derived | unverified_summary），非 unread/excluded 来源绝不允许缺省或静默伪造`);
  }

  const preserveExistingAuditLayer = Boolean(
    !spec.hasAuditLayer
      && existingEntry
      && !skipped
      && existingEntry.origin?.path === originRel
      && existingEntry.audit_layer,
  );
  const effectiveMode = spec.hasAuditLayer
    ? (spec.auditLayerSpec?.mode ?? null)
    : (preserveExistingAuditLayer ? existingEntry.audit_layer.mode : 'source_file');

  if (provenance === 'verified_derived' && effectiveMode !== 'verified_analysis') {
    cliFail(`${errPrefix}verified_derived_requires_verified_analysis: provenance=verified_derived 仅允许配对 audit_layer.mode=verified_analysis 使用`);
  }
  if (!skipped && effectiveMode === 'verified_analysis' && provenance === 'source') {
    cliFail(`${errPrefix}verified_analysis_provenance_laundered: mode=verified_analysis 严禁声明 provenance=source，仅允许 verified_derived 或 unverified_summary`);
  }

  if (coverage.status === 'partial' || coverage.status === 'sampled') {
    if (isBlank(coverage.read_scope)) {
      cliFail(`${errPrefix}coverage=${coverage.status} 必须提供 ${spec.fromFlatFlags ? '--read-scope' : 'coverage.read_scope'}（已读/已覆盖范围）`);
    }
    const hasExistingSourceBs = existingBlindSpots.some((b) => b.source_id === sourceId);
    const hasNewSourceBs = spec.blindSpots.some((b) => b.source_id === sourceId);
    if (!hasNewSourceBs && (spec.fromFlatFlags || !hasExistingSourceBs)) {
      if (!spec.fromFlatFlags || isBlank(spec.rawGapScope)) {
        cliFail(
          `${errPrefix}coverage=${coverage.status} 必须提供 ${spec.fromFlatFlags ? '--gap-scope' : 'blind_spot: { gap_scope, reason, impact }'}（未读缺口范围，且绝不从 read_scope 抄写）`,
        );
      }
    }
    if (isBlank(coverage.reason)) {
      cliFail(`${errPrefix}coverage=${coverage.status} 必须提供 ${spec.fromFlatFlags ? '--reason' : 'coverage.reason'}（未读全或抽样原因）`);
    }
    if (isBlank(coverage.impact_if_incomplete)) {
      cliFail(`${errPrefix}coverage=${coverage.status} 必须提供 ${spec.fromFlatFlags ? '--impact' : 'coverage.impact_if_incomplete'}（信息不全会让哪些判断不成立）`);
    }
  }
  if (skipped && isBlank(coverage.reason)) {
    cliFail(`${errPrefix}coverage=${coverage.status} 必须提供 ${spec.fromFlatFlags ? '--reason' : 'coverage.reason'}`);
  }
  if (skipped && isBlank(coverage.impact_if_incomplete)) {
    cliFail(`${errPrefix}coverage=${coverage.status} 必须提供 ${spec.fromFlatFlags ? '--impact' : 'coverage.impact_if_incomplete'}（未纳入它会让哪些判断不成立）`);
  }

  let origin;
  if (skipped) {
    origin = { path: originRel, sha256: null };
  } else {
    const absOrigin = resolve(sourceRoot, originRel);
    if (!existsSync(absOrigin) || !statSync(absOrigin).isFile()) {
      cliFail(`${errPrefix}来源文件不存在：${absOrigin}`);
    }
    const st = statSync(absOrigin);
    const diskSha = await sha256FileStream(absOrigin);
    if (spec.expectedOriginSha256 && spec.expectedOriginSha256 !== diskSha) {
      cliFail(`${errPrefix}origin.sha256 与磁盘文件不一致：${originRel}`);
    }
    origin = {
      path: originRel,
      sha256: diskSha,
      bytes: st.size,
    };
  }

  let auditLayer;
  if (preserveExistingAuditLayer) {
    auditLayer = structuredClone(existingEntry.audit_layer);
  } else {
    auditLayer = await buildAuditLayer(
      indexDir,
      sourceRoot,
      spec.hasAuditLayer ? spec.auditLayerSpec : { mode: 'source_file' },
      { originSha256: origin.sha256, skipped },
      errPrefix,
    );
  }

  const effectiveMeta = spec.hasMeta ? spec.meta : (existingEntry?.meta ? structuredClone(existingEntry.meta) : undefined);

  const entry = {
    source_id: sourceId,
    origin,
    ...(provenance ? { provenance } : {}),
    coverage: {
      status: coverage.status,
      read_scope: coverage.read_scope ?? null,
      reason: coverage.reason ?? null,
      impact_if_incomplete: coverage.impact_if_incomplete ?? null,
    },
    ...(auditLayer !== null ? { audit_layer: auditLayer } : {}),
    ...(effectiveMeta !== undefined ? { meta: effectiveMeta } : {}),
  };

  return { entry, blindSpots: spec.blindSpots };
}

function upsertBlindSpot(doc, bs) {
  if (!Array.isArray(doc.blind_spots)) doc.blind_spots = [];
  const idx = doc.blind_spots.findIndex(
    (b) => (b.source_id ?? null) === (bs.source_id ?? null) && b.gap_scope === bs.gap_scope,
  );
  if (idx >= 0) doc.blind_spots[idx] = bs;
  else doc.blind_spots.push(bs);
}

function applyBuiltEntries(doc, builtList) {
  if (!Array.isArray(doc.blind_spots)) doc.blind_spots = [];
  for (const { entry, blindSpots } of builtList) {
    const existingIdx = doc.sources.findIndex((s) => s.source_id === entry.source_id);
    if (existingIdx >= 0) doc.sources[existingIdx] = entry;
    else doc.sources.push(entry);
    for (const bs of blindSpots) upsertBlindSpot(doc, bs);
  }
}

function assertRemovableSourceIds(remainingSources, removeIdSet) {
  if (!removeIdSet || removeIdSet.size === 0) return;
  for (const s of remainingSources) {
    if (s.audit_layer?.mode !== 'verified_analysis') continue;
    if (s.audit_layer.upstream_source_index) continue;
    const deps = Array.isArray(s.audit_layer.derived_from_sources) ? s.audit_layer.derived_from_sources : [];
    for (const dep of deps) {
      if (removeIdSet.has(dep)) {
        cliFail(
          `source_referenced_by_verified_analysis: 无法移除来源 ${dep}，仍被剩余 verified_analysis 条目 ${s.source_id} 的 derived_from_sources 引用`,
        );
      }
    }
  }
}

const DEPRECATED_SCOPE_FLAGS = Object.freeze({
  '--scope': '请明确区分 --read-scope（已读范围）与 --gap-scope（未读缺口）',
  '--coverage-scope': '请明确区分 --read-scope（已读范围）与 --gap-scope（未读缺口）',
});

const DEPRECATED_REGISTER_FLAGS = Object.freeze({
  ...DEPRECATED_SCOPE_FLAGS,
  '--replace-ids': '请改用 ledger remove --id <id> 或在规范 --json/--json-stdin 条目中声明 replaces: [...] ',
  '--batch-file': '请改用 ledger register --json <file> 或 --json-stdin',
});

const FLAT_REGISTER_FLAGS = ['--id', '--path', '--provenance', '--coverage', '--read-scope', '--gap-scope', '--reason', '--impact'];

async function cmdInit(argv, cwd) {
  const parsed = parseStrictArgs(argv, { values: ['--source-root'] });
  if (parsed.help) return { code: 0, stdout: LEDGER_SUBCOMMAND_HELP.init.trimEnd() };
  const outFile = parsed.positionals[0];
  const sourceRoot = strFlag(parsed.flags, '--source-root');
  if (!outFile || isBlank(sourceRoot)) {
    cliFail('用法：node fact-check.mjs ledger init <source-index.json> --source-root <dir>');
  }
  const abs = resolve(cwd, outFile);
  mkdirSync(dirname(abs), { recursive: true });
  const doc = {
    contract_version: CURRENT_CONTRACT_VERSION,
    source_root: sourceRoot.trim(),
    index_sha256: null,
    sources: [],
    blind_spots: [],
  };
  await withFileLock(abs, () => {
    atomicWriteFile(abs, JSON.stringify(doc, null, 2) + '\n');
  });
  return { code: 0, stdout: JSON.stringify({ ok: true, command: 'init', path: abs, source_root: doc.source_root }, null, 2) };
}

async function cmdRegister(argv, cwd, stdin) {
  const parsed = parseStrictArgs(argv, {
    booleans: ['--stamp', '--strict-files', '--json-stdin'],
    values: [...FLAT_REGISTER_FLAGS, '--json'],
    deprecatedFlags: DEPRECATED_REGISTER_FLAGS,
  });
  if (parsed.help) return { code: 0, stdout: LEDGER_SUBCOMMAND_HELP.register.trimEnd() };
  const indexFile = parsed.positionals[0];
  if (!indexFile) {
    cliFail('用法：node fact-check.mjs ledger register <source-index.json> (--id <id> --path <rel> --provenance <p> ... | --json <file> | --json-stdin) [--stamp] [--strict-files]');
  }
  const abs = resolve(cwd, indexFile);
  if (!existsSync(abs)) cliFail(`找不到来源台账文件：${abs}`);

  const jsonFile = strFlag(parsed.flags, '--json');
  const useJsonStdin = Boolean(parsed.flags['--json-stdin']);
  const hasFlatFlags = FLAT_REGISTER_FLAGS.some((k) => parsed.flags[k] !== undefined);

  if (jsonFile !== undefined && useJsonStdin) {
    cliFail('--json 与 --json-stdin 不能同时使用');
  }
  if ((jsonFile !== undefined || useJsonStdin) && hasFlatFlags) {
    cliFail('--json / --json-stdin 规范 JSON 模式不能与平铺参数（--id / --path / --provenance 等）混用');
  }

  let specs;
  let isSingleObjectOutput = true;
  if (jsonFile !== undefined || useJsonStdin) {
    let rawJson;
    if (jsonFile !== undefined) {
      const absJson = resolve(cwd, jsonFile);
      if (!existsSync(absJson) || !statSync(absJson).isFile()) {
        cliFail(`找不到规范登记 JSON 文件：${absJson}`);
      }
      rawJson = readFileSync(absJson, 'utf8');
    } else if (stdin !== undefined && stdin !== null) {
      rawJson = String(stdin);
    } else {
      rawJson = readFileSync(0, 'utf8');
    }

    let payload;
    try {
      payload = JSON.parse(rawJson);
    } catch (e) {
      cliFail(`register JSON 输入不是合法 JSON：${e.message}`);
    }
    if (Array.isArray(payload)) {
      isSingleObjectOutput = false;
      specs = payload.map((item, idx) => parseCanonicalRegisterItem(item, idx, true));
    } else if (isPlainObject(payload)) {
      isSingleObjectOutput = true;
      specs = [parseCanonicalRegisterItem(payload, 0, false)];
    } else {
      cliFail('register --json / --json-stdin 输入必须是单个规范条目对象或对象数组');
    }
  } else {
    specs = [flatFlagsToSpec(parsed.flags)];
  }

  const stamp = Boolean(parsed.flags['--stamp']);
  const strictFiles = Boolean(parsed.flags['--strict-files']);
  const upsertedIds = new Set(specs.map((s) => s.sourceId));
  const replaceCandidates = new Set();
  for (const s of specs) {
    for (const rid of s.replaces) {
      if (!upsertedIds.has(rid)) replaceCandidates.add(rid);
    }
  }

  let actuallyReplaced = [];
  const updated = await withFileLock(abs, async () => {
    const { doc } = readIndexFile(abs);
    assertWritableLedger(doc);
    const indexDir = dirname(abs);
    const sourceRoot = resolve(indexDir, doc.source_root || '.');
    const existingIds = new Set(doc.sources.map((s) => s.source_id));
    const effectiveRemoveSet = new Set([...replaceCandidates].filter((id) => existingIds.has(id)));
    actuallyReplaced = [...effectiveRemoveSet];

    const workingById = new Map(doc.sources.map((s) => [s.source_id, s]));
    const existingBlindSpots = Array.isArray(doc.blind_spots) ? doc.blind_spots : [];
    const builtList = [];
    for (const spec of specs) {
      const built = await validateAndBuildEntry(
        indexDir,
        sourceRoot,
        spec,
        workingById.get(spec.sourceId) ?? null,
        existingBlindSpots,
      );
      workingById.set(built.entry.source_id, built.entry);
      builtList.push(built);
    }

    const nextDoc = {
      ...doc,
      sources: doc.sources.filter((s) => !effectiveRemoveSet.has(s.source_id)),
      blind_spots: existingBlindSpots.filter((b) => !effectiveRemoveSet.has(b.source_id)),
    };
    applyBuiltEntries(nextDoc, builtList);
    assertRemovableSourceIds(nextDoc.sources, effectiveRemoveSet);
    await validateWrittenVerifiedAnalysisLineage(nextDoc, abs, builtList, { strictFiles });
    return writeDoc(abs, nextDoc, { stamp, strictFiles });
  });

  const out = {
    ok: true,
    command: 'register',
    ...(isSingleObjectOutput && specs.length === 1 ? { source_id: specs[0].sourceId } : {}),
    count: specs.length,
    source_ids: specs.map((s) => s.sourceId),
    ...(actuallyReplaced.length > 0 ? { replaced_ids: actuallyReplaced } : {}),
    index_sha256: updated.index_sha256,
  };
  return { code: 0, stdout: JSON.stringify(out, null, 2) };
}

async function cmdRemove(argv, cwd) {
  const parsed = parseStrictArgs(argv, {
    booleans: ['--stamp', '--strict-files'],
    multiValues: ['--id'],
  });
  if (parsed.help) return { code: 0, stdout: LEDGER_SUBCOMMAND_HELP.remove.trimEnd() };
  const indexFile = parsed.positionals[0];
  const rawIds = listFlag(parsed.flags, '--id');
  if (!indexFile || rawIds.length === 0) {
    cliFail('用法：node fact-check.mjs ledger remove <source-index.json> --id <source_id>... [--stamp] [--strict-files]');
  }
  for (const id of rawIds) {
    if (!isValidSourceId(id)) cliFail(`非法 source_id：${JSON.stringify(id)}`);
  }
  const abs = resolve(cwd, indexFile);
  if (!existsSync(abs)) cliFail(`找不到来源台账文件：${abs}`);

  const removeSet = new Set(rawIds);
  const stamp = Boolean(parsed.flags['--stamp']);
  const strictFiles = Boolean(parsed.flags['--strict-files']);

  const updated = await withFileLock(abs, async () => {
    const { doc } = readIndexFile(abs);
    assertWritableLedger(doc);
    const existingIds = new Set(doc.sources.map((s) => s.source_id));
    const missing = [...removeSet].filter((id) => !existingIds.has(id));
    if (missing.length > 0) {
      cliFail(`source_id_not_found: 来源台账中不存在待移除的 source_id：${missing.join(', ')}`);
    }
    const remainingSources = doc.sources.filter((s) => !removeSet.has(s.source_id));
    assertRemovableSourceIds(remainingSources, removeSet);

    const nextDoc = {
      ...doc,
      sources: remainingSources,
      blind_spots: (doc.blind_spots || []).filter((b) => !removeSet.has(b.source_id)),
    };
    return writeDoc(abs, nextDoc, { stamp, strictFiles });
  });

  return {
    code: 0,
    stdout: JSON.stringify({
      ok: true,
      command: 'remove',
      removed_ids: [...removeSet],
      remaining_sources: updated.sources.length,
      index_sha256: updated.index_sha256,
    }, null, 2),
  };
}

async function cmdBlindSpot(argv, cwd) {
  const parsed = parseStrictArgs(argv, {
    booleans: ['--stamp', '--strict-files'],
    values: ['--source-id', '--gap-scope', '--reason', '--impact'],
    deprecatedFlags: DEPRECATED_SCOPE_FLAGS,
  });
  if (parsed.help) return { code: 0, stdout: LEDGER_SUBCOMMAND_HELP['blind-spot'].trimEnd() };
  const indexFile = parsed.positionals[0];
  if (!indexFile) cliFail('用法：node fact-check.mjs ledger blind-spot <source-index.json> [--source-id <id>] --gap-scope <str> --reason <str> --impact <str> [--stamp]');
  const abs = resolve(cwd, indexFile);
  if (!existsSync(abs)) cliFail(`找不到来源台账文件：${abs}`);
  const sourceId = strFlag(parsed.flags, '--source-id') ?? null;
  const gapScope = strFlag(parsed.flags, '--gap-scope');
  const reason = strFlag(parsed.flags, '--reason');
  const impact = strFlag(parsed.flags, '--impact');
  if (isBlank(gapScope) || isBlank(reason) || isBlank(impact)) {
    cliFail('blind-spot 必须提供非空的 --gap-scope、--reason 与 --impact');
  }
  const stamp = Boolean(parsed.flags['--stamp']);
  const strictFiles = Boolean(parsed.flags['--strict-files']);
  const updated = await withFileLock(abs, async () => {
    const { doc } = readIndexFile(abs);
    assertWritableLedger(doc);
    if (sourceId !== null && !doc.sources.some((s) => s.source_id === sourceId)) {
      cliFail(`blind-spot 指向的 source_id 不存在：${sourceId}`);
    }
    upsertBlindSpot(doc, { source_id: sourceId, gap_scope: gapScope, reason, impact });
    return writeDoc(abs, doc, { stamp, strictFiles });
  });
  return {
    code: 0,
    stdout: JSON.stringify({ ok: true, command: 'blind-spot', source_id: sourceId, blind_spots: updated.blind_spots.length, index_sha256: updated.index_sha256 }, null, 2),
  };
}

async function cmdImportAnalysis(argv, cwd) {
  const parsed = parseStrictArgs(argv, {
    booleans: ['--stamp', '--strict-files'],
    values: ['--manifest', '--from-analysis', '--id', '--provenance'],
  });
  if (parsed.help) return { code: 0, stdout: LEDGER_SUBCOMMAND_HELP['import-analysis'].trimEnd() };
  const indexFile = parsed.positionals[0];
  const manifestOpt = strFlag(parsed.flags, '--manifest');
  const fromAnalysisOpt = strFlag(parsed.flags, '--from-analysis');
  if (!indexFile || (!manifestOpt && !fromAnalysisOpt)) {
    cliFail('用法：node fact-check.mjs ledger import-analysis <source-index.json> (--manifest <verified-analysis.json> | --from-analysis <run-dir>) [--id <id>] [--provenance <level>] [--stamp] [--strict-files]');
  }

  let absManifest = resolve(cwd, manifestOpt ?? fromAnalysisOpt);
  if (existsSync(absManifest) && statSync(absManifest).isDirectory()) {
    const candidate = resolve(absManifest, 'verified-analysis.json');
    if (!existsSync(candidate)) {
      cliFail(`分析运行目录缺少 verified-analysis.json：${absManifest}`);
    }
    absManifest = candidate;
  }
  if (!existsSync(absManifest) || !statSync(absManifest).isFile()) {
    cliFail(`找不到 verified-analysis 清单：${absManifest}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(absManifest, 'utf8'));
  } catch (e) {
    cliFail(`verified-analysis 清单不是合法 JSON：${e.message}`);
  }
  const manifestDir = dirname(absManifest);

  const sourceId = strFlag(parsed.flags, '--id') ?? manifest.source_id;
  if (!isValidSourceId(sourceId)) {
    cliFail(`导入分析层的 source_id 非法：${JSON.stringify(sourceId)}`);
  }
  if (isBlank(manifest.report_path)) cliFail('verified-analysis 清单缺少 report_path');
  if (isBlank(manifest.source_index)) cliFail('verified-analysis 清单缺少 source_index');
  if (!Array.isArray(manifest.derived_from_sources) || manifest.derived_from_sources.length === 0) {
    cliFail('verified-analysis 清单缺少非空 derived_from_sources');
  }
  const rawManifestArtifacts = Array.isArray(manifest.artifacts) ? manifest.artifacts : null;
  if (!rawManifestArtifacts || rawManifestArtifacts.length === 0) {
    cliFail('verified-analysis 清单缺少非空 artifacts');
  }

  const absReport = resolve(manifestDir, manifest.report_path);
  if (!existsSync(absReport) || !statSync(absReport).isFile()) {
    cliFail(`分析报告文件不存在：${absReport}`);
  }
  const absUpIdx = resolve(manifestDir, manifest.source_index);
  if (!existsSync(absUpIdx) || !statSync(absUpIdx).isFile()) {
    cliFail(`上游来源台账不存在：${absUpIdx}`);
  }
  const upDoc = JSON.parse(readFileSync(absUpIdx, 'utf8'));
  const upVal = await validateSourceIndexDoc(upDoc, dirname(absUpIdx), {
    strictFiles: Boolean(parsed.flags['--strict-files']),
    stamp: false,
    _absPath: absUpIdx,
  });
  if (!upVal.valid) {
    cliFail(`上游来源台账未通过校验：${upVal.errors.map((e) => `${e.code}: ${e.message}`).join('; ')}`);
  }

  const lineageErrors = [];
  const upstreamProvs = [];
  const rawCollectedSpots = [];
  const seenBlindSpotKeys = new Set();
  const transitiveUpstreamIds = new Set();
  await collectLineageRecursive({
    startDoc: upDoc,
    startDir: dirname(absUpIdx),
    startLedgerKey: absUpIdx,
    startSourceIds: manifest.derived_from_sources,
    originWhere: `import-analysis(${sourceId})`,
    strictFiles: Boolean(parsed.flags['--strict-files']),
    depth: 1,
    ancestors: new Set([absUpIdx]),
    activeNodes: new Set(),
    visitedNodes: new Set(),
    upstreamProvs,
    requiredBlindSpots: rawCollectedSpots,
    seenBlindSpotKeys,
    transitiveUpstreamIds,
    validateUpstreams: false,
    err: (code, message) => lineageErrors.push({ code, message }),
  });
  if (lineageErrors.length > 0) {
    cliFail(lineageErrors.map((e) => `${e.code}: ${e.message}`).join('; '));
  }

  const ceiling = computeProvenanceCeiling(upstreamProvs);
  if (!ceiling) {
    cliFail('上游 derived_from_sources 不含任何已读且带合法 provenance 的来源，无法导入');
  }
  const overrideProv = strFlag(parsed.flags, '--provenance');
  if (overrideProv && !VALID_PROVENANCES.has(overrideProv)) {
    cliFail(`非法 --provenance：${overrideProv}（必须是 source | verified_derived | unverified_summary）`);
  }
  if (overrideProv && PROVENANCE_RANK[overrideProv] > PROVENANCE_RANK[ceiling]) {
    cliFail(`verified_analysis_provenance_laundered: --provenance=${overrideProv} 超过上游血统上限 ${ceiling}`);
  }
  const finalProv = overrideProv ?? ceiling;

  const absTarget = resolve(cwd, indexFile);
  if (!existsSync(absTarget)) cliFail(`找不到目标来源台账文件：${absTarget}`);
  const stamp = Boolean(parsed.flags['--stamp']);
  const strictFiles = Boolean(parsed.flags['--strict-files']);

  const inheritedRawSpots = [];
  const seenBodyKeys = new Set();
  for (const b of rawCollectedSpots) {
    const bk = blindSpotBodyKey(b);
    if (seenBodyKeys.has(bk)) continue;
    seenBodyKeys.add(bk);
    inheritedRawSpots.push(b);
  }

  const importedMeta = {
    ...(isPlainObject(manifest.meta) ? manifest.meta : {}),
    ...(manifest.kind !== undefined ? { kind: manifest.kind } : {}),
    ...(manifest.role !== undefined ? { role: manifest.role } : {}),
    ...(manifest.counts !== undefined ? { counts: manifest.counts } : {}),
  };

  const updated = await withFileLock(absTarget, async () => {
    const { doc } = readIndexFile(absTarget);
    assertWritableLedger(doc);
    const targetDir = dirname(absTarget);
    const targetSourceRoot = resolve(targetDir, doc.source_root || '.');
    const relOrigin = toPosixRelative(targetSourceRoot, absReport);
    const relManifest = toPosixRelative(targetDir, absManifest);
    const relUpIdx = toPosixRelative(targetDir, absUpIdx);
    const relArtifacts = rawManifestArtifacts.map((item) => {
      const artPath = typeof item === 'string' ? item : item?.path;
      if (isBlank(artPath)) cliFail('manifest.artifacts 包含无效条目');
      const absArt = resolve(manifestDir, artPath);
      return {
        path: toPosixRelative(targetDir, absArt),
        ...(isPlainObject(item) && typeof item.non_empty === 'boolean' ? { non_empty: item.non_empty } : {}),
        ...(isPlainObject(item) && typeof item.role === 'string' && !isBlank(item.role) ? { role: item.role } : {}),
      };
    });

    const targetSourceIds = new Set(doc.sources.map((s) => s.source_id));
    const inheritedSpots = inheritedRawSpots.map((b) => ({
      source_id: b.source_id ? (targetSourceIds.has(b.source_id) ? b.source_id : sourceId) : null,
      gap_scope: b.gap_scope,
      reason: b.reason,
      impact: b.impact,
    }));

    const built = await validateAndBuildEntry(targetDir, targetSourceRoot, {
      sourceId,
      originRel: relOrigin,
      expectedOriginSha256: null,
      provenance: finalProv,
      coverage: { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null },
      hasAuditLayer: true,
      auditLayerSpec: {
        mode: 'verified_analysis',
        path: relManifest,
        method: manifest.method ?? 'verified_analysis',
        artifacts: relArtifacts,
        derived_from_sources: manifest.derived_from_sources,
        upstream_source_index: { path: relUpIdx, index_sha256: upDoc.index_sha256 ?? null },
        upstream_provenance: upstreamProvs,
        upstream_blind_spots: inheritedRawSpots.map((b) => ({
          source_id: b.source_id ?? null,
          gap_scope: b.gap_scope,
          reason: b.reason,
          impact: b.impact,
        })),
      },
      hasMeta: Object.keys(importedMeta).length > 0,
      meta: Object.keys(importedMeta).length > 0 ? importedMeta : undefined,
      blindSpots: inheritedSpots,
      replaces: [],
      fromFlatFlags: false,
      errPrefix: '',
    });

    applyBuiltEntries(doc, [built]);
    return writeDoc(absTarget, doc, { stamp, strictFiles });
  });

  return {
    code: 0,
    stdout: JSON.stringify({
      ok: true,
      command: 'import-analysis',
      source_id: sourceId,
      provenance: finalProv,
      inherited_blind_spots: inheritedRawSpots.length,
      index_sha256: updated.index_sha256,
    }, null, 2),
  };
}

async function cmdValidate(argv, cwd) {
  const parsed = parseStrictArgs(argv, {
    booleans: ['--strict-files', '--stamp', '--text'],
  });
  if (parsed.help) return { code: 0, stdout: LEDGER_SUBCOMMAND_HELP.validate.trimEnd() };
  const indexFile = parsed.positionals[0];
  if (!indexFile) cliFail('用法：node fact-check.mjs ledger validate <source-index.json> [--text] [--strict-files] [--stamp]');
  const abs = resolve(cwd, indexFile);
  if (!existsSync(abs)) cliFail(`找不到文件：${abs}`);
  const strictFiles = Boolean(parsed.flags['--strict-files']);
  const stamp = Boolean(parsed.flags['--stamp']);
  const text = Boolean(parsed.flags['--text']);
  let result;
  try {
    result = await validateSourceIndexFile(abs, { strictFiles, stamp, text });
  } catch (e) {
    cliFail(`不是合法 JSON：${e.message}`);
  }
  return { code: result.valid ? 0 : 1, stdout: formatSourceIndexReport(result, text), stderr: result.stderr ?? null };
}

export async function runLedgerCommand(argv, options = {}) {
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    return { code: 0, stdout: LEDGER_HELP.trimEnd() };
  }
  if (sub === 'register-batch') {
    cliFail(`子命令 ledger register-batch 已退役；请改用 ledger register <source-index.json> --json <file> 或 --json-stdin（单条对象或数组原子写入）\n\n${LEDGER_HELP.trimEnd()}`);
  }
  if (sub === 'stamp') {
    cliFail(`子命令 ledger stamp 已退役；请改用 ledger validate <source-index.json> --stamp\n\n${LEDGER_HELP.trimEnd()}`);
  }
  if (!LEDGER_SUBCOMMAND_HELP[sub]) {
    cliFail(`未知 ledger 子命令：${sub}\n\n${LEDGER_HELP.trimEnd()}`);
  }
  if (sub === 'init') return cmdInit(rest, cwd);
  if (sub === 'register') return cmdRegister(rest, cwd, options.stdin);
  if (sub === 'remove') return cmdRemove(rest, cwd);
  if (sub === 'blind-spot') return cmdBlindSpot(rest, cwd);
  if (sub === 'extract') return runExtractCommand(rest, options);
  if (sub === 'import-analysis') return cmdImportAnalysis(rest, cwd);
  if (sub === 'validate') return cmdValidate(rest, cwd);
  cliFail(`未知 ledger 子命令：${sub}`);
}
