/**
 * 来源台账（source-index/3.0.0，只读兼容 2.1.0 / 2.0.0）核心深模块：
 * 校验、写入、批量原子登记与 verified_analysis 分析层血统继承。
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, withFileLock } from './atomic-io.mjs';
import { CliExit, cliFail, parseJsonFlag, parseStrictArgs, strFlag } from './cli-args.mjs';
import { computeIndexSha256, isBlank, sha256FileStream } from './json-hash.mjs';
import { loadSchemaCached, validateSchema } from './schema-validate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SOURCE_INDEX_SCHEMA_PATH = resolve(HERE, '..', '..', 'contracts', 'source-index.schema.json');

export const CURRENT_CONTRACT_VERSION = 'source-index/3.0.0';
export const VALID_KINDS = new Set(['document', 'workbook', 'corpus', 'image', 'media', 'other']);
export const VALID_PROVENANCES = new Set(['source', 'verified_derived', 'unverified_summary']);
export const LEGACY_PROVENANCE_MAP = Object.freeze({
  primary: 'source',
  secondary: 'source',
  press: 'source',
  summary: 'unverified_summary',
});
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
export const REPAIR_ARTIFACT_ROLES = Object.freeze({
  WORKING_FILE: 'repaired_working_file',
  SCRIPT: 'repair_script',
  LOG: 'repair_log',
});
export const REPAIR_ANCHOR_KINDS = Object.freeze({
  WORKING_FILE: 'repaired-working-file',
  SCRIPT: 'repair-script',
  LOG: 'repair-log',
});
const REPAIR_ROLE_SET = new Set(Object.values(REPAIR_ARTIFACT_ROLES));
const REPAIR_ANCHOR_SET = new Set(Object.values(REPAIR_ANCHOR_KINDS));
const SHA256_RE = /^[a-f0-9]{64}$/;
export const SAFE_SOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function isValidSourceId(id) {
  return typeof id === 'string' && SAFE_SOURCE_ID_RE.test(id) && !id.includes('..');
}

export function isSkippedCoverage(status) {
  return status === 'unread' || status === 'excluded';
}

export function normalizeProvenance(prov, { isVerifiedAnalysis = false } = {}) {
  if (typeof prov !== 'string') return { value: null, deprecated: false };
  if (VALID_PROVENANCES.has(prov)) return { value: prov, deprecated: false };
  if (Object.prototype.hasOwnProperty.call(LEGACY_PROVENANCE_MAP, prov)) {
    const mapped = LEGACY_PROVENANCE_MAP[prov];
    if (isVerifiedAnalysis && mapped === 'source') {
      return { value: 'verified_derived', deprecated: true };
    }
    return { value: mapped, deprecated: true };
  }
  return { value: null, deprecated: false };
}

/**
 * 血统式最差兜底上限（weakest-link）：
 * - 任一上游为 unverified_summary（含旧枚举 summary）→ 一律降级为 unverified_summary（绝不混源洗白）；
 * - 全部上游为合法 source / verified_derived → 派生分析最高可签发 verified_derived（永不冒充原始 source）；
 * - 空列表或含非法值 → null。
 */
export function computeProvenanceCeiling(provenances) {
  let hasValid = false;
  for (const raw of provenances || []) {
    const { value } = normalizeProvenance(raw);
    if (!value) return null;
    hasValid = true;
    if (value === 'unverified_summary') return 'unverified_summary';
  }
  return hasValid ? 'verified_derived' : null;
}

function toPosixRelative(fromDir, toAbs) {
  const rel = relative(fromDir, toAbs).split('\\').join('/');
  return rel || '.';
}

function normalizeArtifactSpec(item) {
  if (typeof item === 'string') return { path: item, sha256: null, role: null };
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    return {
      path: item.path,
      sha256: item.sha256 ?? null,
      role: item.role ?? null,
    };
  }
  return null;
}

function normalizeUpstreamIndexRef(ref) {
  if (!ref) return null;
  if (typeof ref === 'string') return { path: ref, index_sha256: null };
  if (typeof ref === 'object' && !Array.isArray(ref) && typeof ref.path === 'string') {
    return { path: ref.path, index_sha256: ref.index_sha256 ?? null };
  }
  return null;
}

export const LEDGER_HELP = `用法：
  node fact-check.mjs ledger <子命令> [参数]
  node fact-check.mjs ledger <子命令> --help

子命令：
  init             初始化 source-index/3.0.0 骨架
  register         登记或更新单个来源条目
  register-batch   通过 JSON 数组批量原子登记来源条目（--batch-file 或 stdin）
  blind-spot       记录或更新研究盲区（blind_spots[].gap_scope）
  import-analysis  导入分析箱产出的 verified_analysis 清单（按最差兜底继承 provenance 上限并递归继承全部盲区）
  stamp            校验台账并写入规范化 index_sha256
  validate         校验台账契约与文件指纹（可选 --strict-files / --stamp / --text）
`;

export const LEDGER_SUBCOMMAND_HELP = {
  init: `用法：node fact-check.mjs ledger init <source-index.json> --source-root <dir>

初始化空白 source-index/3.0.0 台账并绑定相对 source_root。
`,
  register: `用法：node fact-check.mjs ledger register <source-index.json> --id <source_id> --path <rel> --kind <kind> --role <str> --provenance <source|verified_derived|unverified_summary> [选项]

选项：
  --coverage <full|partial|sampled|excluded|unread>
  --read-scope <str>            已读/已覆盖范围（写入 coverage.read_scope）
  --gap-scope <str>             未读缺口范围（写入 blind_spots[].gap_scope，绝不从 --read-scope 抄写）
  --reason <str>                未读全、排除或未读原因
  --impact <str>                信息不全会让哪些判断不成立（别名 --impact-if-incomplete）
  --mode <source_file|audit_companion|normalized_table|normalized_corpus|verified_analysis>
  --audit-path <rel>            派生审计层相对路径
  --audit-method <str>          提取/转换/分析方法
  --anchor-marks <str>          派生文本锚标记
  --snapshot-sha256 <hex>       上游已确认快照哈希
  --derived-from-sha256 <hex>   派生层绑定原文件哈希
  --analysis-artifacts <json>   分析或修复溯源产物列表（verified_analysis 或 normalized_table/normalized_corpus，相对路径或 {path,sha256,role} 对象数组）
  --derived-from-sources <json> verified_analysis 上游 source_id 数组
  --upstream-source-index <rel> verified_analysis 引用的上游 source-index.json 相对路径
  --url <str>                   可选：原始网络链接（写入 origin.url）
  --acquisition <json>          可选：采集元信息对象（accessed_at / published_at / publisher / method / license）
  --evidence-role <str>         可选：证据角色悬挂位
  --analysis-unit <str>         分析单位
  --counts <json>               计数对象（非负整数）
  --anchors <json>              锚点数组
  --conflicts <json>            客观事实冲突数组
  --notes <str>                 备注
  --stamp                       写入前全量校验并盖章 index_sha256
  --strict-files                校验时缺失源文件视为硬错误
`,
  'register-batch': `用法：node fact-check.mjs ledger register-batch <source-index.json> [--batch-file <path>] [--stamp] [--strict-files]

从 --batch-file 或标准输入读取 JSON 对象数组，原子校验全量条目并批量写入。
`,
  'blind-spot': `用法：node fact-check.mjs ledger blind-spot <source-index.json> [--source-id <id>] --gap-scope <str> --reason <str> --impact <str> [--stamp] [--strict-files]

新增或按 (source_id, gap_scope) 覆盖更新一条盲区说明。
`,
  'import-analysis': `用法：node fact-check.mjs ledger import-analysis <source-index.json> (--manifest <verified-analysis.json> | --from-analysis <run-dir>) [--id <source_id>] [--provenance <level>] [--role <str>] [--stamp] [--strict-files]

从分析箱运行目录或 verified-analysis.json 清单导入一等 verified_analysis 来源条目，
自动计算并校核上游 provenance 上限、固定产物哈希并继承全部上游 blind_spots[]。
`,
  stamp: `用法：node fact-check.mjs ledger stamp <source-index.json> [--strict-files] [--text]

重新校验台账并将规范化 index_sha256 写回索引文件。
`,
  validate: `用法：node fact-check.mjs ledger validate <source-index.json> [--text] [--strict-files] [--stamp]

校验 source-index/3.0.0（及只读兼容 2.1.0 / 2.0.0）结构、血统来源等级、盲区配齐、verified_analysis 递归继承与文件指纹。
`,
};

async function checkOrigin(root, source, where, strictFiles, err, warn) {
  const skipped = isSkippedCoverage(source.coverage?.status);
  if (isBlank(source.origin.sha256)) {
    if (!skipped) err('origin_hash_required', `${where} coverage.status=${source.coverage?.status} 必须给 origin.sha256`);
  } else if (!SHA256_RE.test(source.origin.sha256)) {
    err('origin_sha256', `${where} origin.sha256 必须是 64 位小写十六进制`);
  }
  if (isBlank(source.role) && !skipped) {
    err('role_required', `${where} 读过的来源必须写 role（这份材料在项目里干什么用）`);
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

function blindSpotBodyKey(bs) {
  return JSON.stringify([bs.gap_scope ?? bs.scope ?? '', bs.reason ?? '', bs.impact ?? '']);
}

function addUniqueBlindSpot(targetList, seenKeys, bs) {
  const scope = bs.gap_scope ?? bs.scope;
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
      const { value: normUpProv } = normalizeProvenance(upSrc.provenance, {
        isVerifiedAnalysis: upSrc.audit_layer?.mode === 'verified_analysis',
      });
      if (normUpProv) {
        upstreamProvs.push(normUpProv);
      }

      if (upSrc.audit_layer?.mode === 'verified_analysis') {
        if (Array.isArray(upSrc.audit_layer.upstream_blind_spots)) {
          for (const bs of upSrc.audit_layer.upstream_blind_spots) {
            addUniqueBlindSpot(requiredBlindSpots, seenBlindSpotKeys, bs);
            if (bs.source_id) transitiveUpstreamIds.add(bs.source_id);
          }
        }
        if (Array.isArray(upSrc.audit_layer.upstream_provenance)) {
          for (const p of upSrc.audit_layer.upstream_provenance) {
            const { value: np } = normalizeProvenance(p);
            if (np) upstreamProvs.push(np);
          }
        }

        const nextRef = normalizeUpstreamIndexRef(upSrc.audit_layer.upstream_source_index);
        const nextSources = Array.isArray(upSrc.audit_layer.derived_from_sources)
          ? upSrc.audit_layer.derived_from_sources
          : [];
        activeNodes.add(nodeKey);
        try {
          if (nextRef) {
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

async function checkVerifiedAnalysisLayer(
  doc,
  indexDir,
  source,
  where,
  sourcesById,
  { strictFiles, depth, absPath, ancestors, upstreamSourceIds, checkBlindSpots = true },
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

  if (!Array.isArray(al.analysis_artifacts) || al.analysis_artifacts.length === 0) {
    err('verified_analysis_artifacts_required', `${where} mode=verified_analysis 必须提供非空 analysis_artifacts`);
  } else {
    for (let i = 0; i < al.analysis_artifacts.length; i += 1) {
      const art = normalizeArtifactSpec(al.analysis_artifacts[i]);
      if (!art || isBlank(art.path)) {
        err('verified_analysis_artifact_missing', `${where} analysis_artifacts[${i}] 缺少有效 path`);
        continue;
      }
      const absArt = resolve(indexDir, art.path);
      if (!existsSync(absArt) || !statSync(absArt).isFile()) {
        err('verified_analysis_artifact_missing', `${where} 分析产物不存在：${art.path}`);
      } else if (art.sha256 && (await sha256FileStream(absArt)) !== art.sha256) {
        err('verified_analysis_artifact_hash_mismatch', `${where} 分析产物 sha256 不一致：${art.path}`);
      }
    }
  }

  if (!Array.isArray(al.derived_from_sources) || al.derived_from_sources.length === 0) {
    err('verified_analysis_sources_required', `${where} mode=verified_analysis 必须声明 derived_from_sources`);
    return;
  }

  const currentLedgerKey = absPath ? resolve(absPath) : resolve(indexDir, '__current__');
  const upRef = normalizeUpstreamIndexRef(al.upstream_source_index);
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
    const normalizedSnaps = [];
    for (const rawProv of al.upstream_provenance) {
      const { value, deprecated } = normalizeProvenance(rawProv);
      if (doc.contract_version === CURRENT_CONTRACT_VERSION && deprecated) {
        err(
          'invalid_provenance_enum',
          `${where} audit_layer.upstream_provenance 包含已淘汰的 2.1.0 枚举 ${JSON.stringify(rawProv)}；source-index/3.0.0 仅允许 source | verified_derived | unverified_summary`,
        );
      } else if (deprecated) {
        warn(
          'deprecated_provenance_enum',
          `${where} audit_layer.upstream_provenance 使用了已弃用枚举 ${JSON.stringify(rawProv)}（已映射为 ${value}），请迁移至 source-index/3.0.0`,
        );
      }
      if (value) normalizedSnaps.push(value);
    }
    if (normalizedSnaps.length > 0) {
      // 同时存在快照与实读来源时合并做最差兜底防篡改
      upstreamProvs.push(...normalizedSnaps);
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
  const { value: effSourceProv } = normalizeProvenance(source.provenance, { isVerifiedAnalysis: true });
  if (!ceiling) {
    err('verified_analysis_no_readable_upstream', `${where} verified_analysis 没有任何已读且具合法 provenance 的上游来源`);
  } else if (effSourceProv && PROVENANCE_RANK[effSourceProv] > PROVENANCE_RANK[ceiling]) {
    err(
      'verified_analysis_provenance_laundered',
      `${where} provenance=${source.provenance} 超过上游血统上限 ${ceiling}（禁止混源洗白或冒充原始 source）`,
    );
  }

  if (checkBlindSpots) {
    const currentBlindSpots = doc.blind_spots || [];
    for (const reqBs of requiredBlindSpots) {
      const reqScope = reqBs.gap_scope ?? reqBs.scope;
      const inherited = currentBlindSpots.some((cur) => {
        const curScope = cur.gap_scope ?? cur.scope;
        const sameBody = curScope === reqScope && cur.reason === reqBs.reason && cur.impact === reqBs.impact;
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

export function hasRepairedLineageSignal(source) {
  if (!source || typeof source !== 'object') return false;
  const mode = source.audit_layer?.mode;
  if (mode !== 'normalized_corpus' && mode !== 'normalized_table') return false;
  if (Array.isArray(source.audit_layer?.analysis_artifacts) && source.audit_layer.analysis_artifacts.length > 0) {
    return true;
  }
  if (typeof source.audit_layer?.method === 'string' && /repaired_from\s*:/i.test(source.audit_layer.method)) {
    return true;
  }
  if (
    Array.isArray(source.anchors)
    && source.anchors.some((a) => a && typeof a === 'object' && REPAIR_ANCHOR_SET.has(a.kind))
  ) {
    return true;
  }
  return false;
}

const REPAIR_ROLE_SPECS = Object.freeze([
  {
    role: REPAIR_ARTIFACT_ROLES.WORKING_FILE,
    label: '修复工作文件',
    missingCode: 'repaired_working_file_missing',
    hashCode: 'repaired_working_file_hash_mismatch',
    requireNonEmpty: false,
    emptyCode: null,
  },
  {
    role: REPAIR_ARTIFACT_ROLES.SCRIPT,
    label: '修复脚本',
    missingCode: 'repaired_script_missing',
    hashCode: 'repaired_script_hash_mismatch',
    requireNonEmpty: false,
    emptyCode: null,
  },
  {
    role: REPAIR_ARTIFACT_ROLES.LOG,
    label: '修复日志 (repair-log.md)',
    missingCode: 'repaired_log_missing',
    hashCode: 'repaired_log_hash_mismatch',
    requireNonEmpty: true,
    emptyCode: 'repaired_log_empty',
  },
]);

async function checkRepairedLineageArtifacts(indexDir, sourceRoot, source, where, { strictFiles }, err, warn) {
  const al = source.audit_layer;
  const rawArtifacts = Array.isArray(al?.analysis_artifacts) ? al.analysis_artifacts : [];
  const normalized = rawArtifacts.map((item) => normalizeArtifactSpec(item));

  if (!strictFiles) {
    for (let i = 0; i < normalized.length; i += 1) {
      const art = normalized[i];
      const spec = REPAIR_ROLE_SPECS.find((r) => r.role === art?.role);
      const missingCode = spec?.missingCode ?? 'audit_layer_missing';
      const hashCode = spec?.hashCode ?? 'audit_layer_hash_mismatch';
      if (!art || isBlank(art.path)) {
        err(missingCode, `${where} analysis_artifacts[${i}] 缺少有效 path`);
        continue;
      }
      const absArt = resolve(indexDir, art.path);
      if (!existsSync(absArt) || !statSync(absArt).isFile()) {
        warn(missingCode, `${where} 修复溯源产物不在磁盘上：${art.path}（离线校验？）`);
      } else if (art.sha256 && (await sha256FileStream(absArt)) !== art.sha256) {
        err(hashCode, `${where} 修复溯源产物 sha256 与磁盘文件不一致：${art.path}`);
      }
    }
    return;
  }

  const absRaw = !isBlank(source.origin?.path) ? resolve(sourceRoot, source.origin.path) : null;
  for (const roleSpec of REPAIR_ROLE_SPECS) {
    const art = normalized.find((a) => a && a.role === roleSpec.role);
    if (!art || isBlank(art.path)) {
      err(roleSpec.missingCode, `${where} audit_layer.analysis_artifacts 缺少必填${roleSpec.label} (${roleSpec.role})`);
      continue;
    }
    const absArt = resolve(indexDir, art.path);
    if (!existsSync(absArt) || !statSync(absArt).isFile()) {
      err(roleSpec.missingCode, `${where} ${roleSpec.label}文件不存在：${art.path}`);
      continue;
    }
    if (roleSpec.requireNonEmpty && roleSpec.emptyCode && isBlank(readFileSync(absArt, 'utf8'))) {
      err(roleSpec.emptyCode, `${where} ${roleSpec.label}不能为空文件：${art.path}`);
    }
    if (!SHA256_RE.test(String(art.sha256 ?? ''))) {
      err(roleSpec.hashCode, `${where} ${roleSpec.label}缺少合法 64 位 SHA-256：${art.path}`);
      continue;
    }
    const diskSha = await sha256FileStream(absArt);
    if (diskSha !== art.sha256) {
      err(roleSpec.hashCode, `${where} ${roleSpec.label} sha256 与磁盘文件不一致：${art.path}`);
    }
    if (roleSpec.role === REPAIR_ARTIFACT_ROLES.WORKING_FILE) {
      if (absRaw && safeRealpath(absArt) === safeRealpath(absRaw)) {
        err('repaired_origin_in_place_mutation', `${where} 修复工作文件与未改动原件指向同一文件（禁止原地改原件）：${art.path}`);
      }
      if (al.snapshot_sha256 && art.sha256 && al.snapshot_sha256 !== art.sha256) {
        err('repaired_working_file_hash_mismatch', `${where} audit_layer.snapshot_sha256 与 repaired_working_file 哈希不一致`);
      }
    }
  }

  for (let i = 0; i < normalized.length; i += 1) {
    const art = normalized[i];
    if (art && REPAIR_ROLE_SET.has(art.role)) continue;
    if (!art || isBlank(art.path)) {
      err('audit_layer_missing', `${where} analysis_artifacts[${i}] 缺少有效 path`);
      continue;
    }
    const absArt = resolve(indexDir, art.path);
    if (!existsSync(absArt) || !statSync(absArt).isFile()) {
      err('audit_layer_missing', `${where} 修复溯源附加产物不存在：${art.path}`);
    } else if (!SHA256_RE.test(String(art.sha256 ?? ''))) {
      err('audit_layer_hash_mismatch', `${where} 修复溯源附加产物缺少合法 64 位 SHA-256：${art.path}`);
    } else if ((await sha256FileStream(absArt)) !== art.sha256) {
      err('audit_layer_hash_mismatch', `${where} 修复溯源附加产物 sha256 与磁盘文件不一致：${art.path}`);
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
    if (Array.isArray(al.analysis_artifacts) && al.analysis_artifacts.length > 0) {
      err('audit_layer_artifacts_unexpected', `${where} mode=source_file 不该有 audit_layer.analysis_artifacts`);
    }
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
    if (!existsSync(p)) err('audit_layer_missing', `${where} 派生层文件不存在：${al.path}`);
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
    if (Array.isArray(al.analysis_artifacts) && al.analysis_artifacts.length > 0) {
      err('audit_layer_artifacts_unexpected', `${where} mode=audit_companion 不该有 audit_layer.analysis_artifacts`);
    }
  }

  if ((al.mode === 'normalized_corpus' || al.mode === 'normalized_table') && hasRepairedLineageSignal(source)) {
    await checkRepairedLineageArtifacts(indexDir, opts.sourceRoot, source, where, opts, err, warn);
  }
}

function checkCoverage(doc, source, where, err, warn) {
  const c = source.coverage;
  if (
    (doc.contract_version === 'source-index/2.1.0' || doc.contract_version === CURRENT_CONTRACT_VERSION)
    && c.scope !== undefined && c.scope !== null && c.read_scope === undefined
  ) {
    warn('deprecated_scope_field', `${where} coverage.scope 已废弃，请迁移至 coverage.read_scope`);
  }
  if (c.status === 'sampled' || c.status === 'partial') {
    const readScope = c.read_scope ?? c.scope;
    if (isBlank(readScope)) err('coverage_scope_required', `${where} coverage.status=${c.status} 必须写 coverage.read_scope（实际读到哪）`);
  }
  if (isSkippedCoverage(c.status)) {
    if (isBlank(c.reason)) err('coverage_reason_required', `${where} coverage.status=${c.status} 必须写 coverage.reason`);
    if (isBlank(c.impact_if_incomplete)) {
      err('coverage_impact_required', `${where} ${c.status} 必须写 impact_if_incomplete（未纳入它会让哪些判断不成立）`);
    }
  } else if (c.status !== 'full' && isBlank(c.impact_if_incomplete)) {
    warn('coverage_impact_absent', `${where} 没读全却没写 impact_if_incomplete（会让哪些判断不成立）`);
  }
}

function checkProvenance(doc, err, warn) {
  const ver = doc.contract_version;
  if (ver === 'source-index/2.0.0') {
    warn('provenance_unregistered', '契约是 2.0.0：未登记 provenance（source/verified_derived/unverified_summary）。旧索引可读，但无法区分支撑依据与无原件摘要；新索引请写 3.0.0 并逐条补上');
  }
  doc.sources.forEach((s, i) => {
    const where = `sources[${i}](${s.source_id})`;
    const isVa = s.audit_layer?.mode === 'verified_analysis';
    if (!isBlank(s.provenance)) {
      const { value: norm, deprecated } = normalizeProvenance(s.provenance, { isVerifiedAnalysis: isVa });
      if (ver === CURRENT_CONTRACT_VERSION) {
        if (!VALID_PROVENANCES.has(s.provenance)) {
          err(
            'invalid_provenance_enum',
            `${where} provenance=${JSON.stringify(s.provenance)} 不属于 source-index/3.0.0 受控枚举（仅允许 source | verified_derived | unverified_summary）`,
          );
          return;
        }
      } else if (deprecated) {
        warn(
          'deprecated_provenance_enum',
          `${where} 使用了已弃用的 ${ver} provenance=${JSON.stringify(s.provenance)}，已只读映射为 ${norm}；请迁移至 source-index/3.0.0`,
        );
      }
      if (norm === 'verified_derived' && !isVa) {
        err(
          'verified_derived_requires_verified_analysis',
          `${where} provenance=verified_derived 仅允许配对 audit_layer.mode=verified_analysis 使用`,
        );
      }
    }
    if (isSkippedCoverage(s.coverage?.status)) return;
    if (ver !== 'source-index/2.0.0' && isBlank(s.provenance)) {
      err('provenance_required', `${where} 契约 ${ver} 要求登记 provenance（source/verified_derived/unverified_summary）—— 哈希只能证明文件没被改，证明不了内容血统可信`);
    }
  });
}

function checkBlindSpots(doc, seen, upstreamSourceIds, err, warn) {
  const bySource = new Map();
  (doc.blind_spots || []).forEach((b, i) => {
    if (
      (doc.contract_version === 'source-index/2.1.0' || doc.contract_version === CURRENT_CONTRACT_VERSION)
      && b.scope !== undefined && b.gap_scope === undefined
    ) {
      warn('deprecated_scope_field', `blind_spots[${i}].scope 已废弃，请迁移至 blind_spots[${i}].gap_scope`);
    }
    const gapScope = b.gap_scope ?? b.scope;
    if (isBlank(gapScope)) {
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

export async function validateSourceIndexDoc(
  doc,
  indexDir,
  { strictFiles = false, stamp = false, _depth = 0, _absPath = null, _ancestors = null } = {},
) {
  const errors = [];
  const warnings = [];
  const err = (code, message) => errors.push({ code, message });
  const warn = (code, message) => warnings.push({ code, message });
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
    checkCoverage(doc, s, where, err, warn);
  }
  checkProvenance(doc, err, warn);
  checkBlindSpots(doc, seen, upstreamSourceIds, err, warn);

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
    const legacyReasons = findLegacyLedgerReasons(doc);
    if (legacyReasons.length > 0) {
      return {
        doc,
        valid: false,
        errors: [{
          code: 'legacy_ledger_write_forbidden',
          message: `deprecated_provenance_enum: 禁止对旧版台账盖章写入（${legacyReasons.join('；')}）；仅只读命令（validate/surface/audit/gate）兼容 2.1.0，请先迁移至 ${CURRENT_CONTRACT_VERSION}（source | verified_derived | unverified_summary）`,
        }],
        warnings: [],
        checked: { sources: (doc?.sources || []).length, blind_spots: (doc?.blind_spots || []).length },
      };
    }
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
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.sources)) {
    cliFail(`来源台账缺少 sources 数组：${abs}`);
  }
  return { abs, doc };
}

function findLegacyLedgerReasons(doc) {
  const reasons = [];
  if (doc?.contract_version && doc.contract_version !== CURRENT_CONTRACT_VERSION) {
    reasons.push(`contract_version=${doc.contract_version}`);
  }
  for (const s of doc?.sources || []) {
    if (typeof s?.provenance === 'string' && Object.prototype.hasOwnProperty.call(LEGACY_PROVENANCE_MAP, s.provenance)) {
      reasons.push(`sources[${s.source_id}].provenance=${s.provenance}`);
    }
    if (Array.isArray(s?.audit_layer?.upstream_provenance)) {
      for (const rawProv of s.audit_layer.upstream_provenance) {
        if (typeof rawProv === 'string' && Object.prototype.hasOwnProperty.call(LEGACY_PROVENANCE_MAP, rawProv)) {
          reasons.push(`sources[${s.source_id}].audit_layer.upstream_provenance=${rawProv}`);
        }
      }
    }
  }
  return reasons;
}

function assertWritableLedger(doc) {
  const reasons = findLegacyLedgerReasons(doc);
  if (reasons.length > 0) {
    cliFail(
      `legacy_ledger_write_forbidden (deprecated_provenance_enum): 禁止直接写入或覆盖旧版台账（${reasons.join('；')}）；仅只读命令（validate/surface/audit/gate）兼容 2.1.0，请先将台账迁移至 ${CURRENT_CONTRACT_VERSION}（source | verified_derived | unverified_summary）后再写入`,
    );
  }
}

async function validateWrittenVerifiedAnalysisLineage(doc, abs, builtList, { strictFiles = false } = {}) {
  const vaEntries = builtList
    .map((b) => b.entry)
    .filter((entry) => entry?.audit_layer?.mode === 'verified_analysis' && !isSkippedCoverage(entry.coverage?.status));
  if (vaEntries.length === 0) return;

  const indexDir = dirname(abs);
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
      { strictFiles, depth: 0, absPath: abs, ancestors, upstreamSourceIds, checkBlindSpots: false },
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

async function buildAuditLayer(indexDir, spec, { originSha256, absOrigin = null, skipped }, errPrefix = '') {
  const mode = spec.mode ?? 'source_file';
  if (!VALID_MODES.has(mode)) {
    cliFail(`${errPrefix}非法 mode ${JSON.stringify(mode)}；必须是 ${[...VALID_MODES].join(' | ')}`);
  }
  if (
    spec.analysisArtifacts !== undefined
    && spec.analysisArtifacts !== null
    && mode !== 'verified_analysis'
    && mode !== 'normalized_corpus'
    && mode !== 'normalized_table'
  ) {
    cliFail(`${errPrefix}mode=${mode} 不支持 analysis_artifacts（仅允许 verified_analysis | normalized_table | normalized_corpus）`);
  }
  if (mode === 'source_file') {
    if (spec.auditPath) {
      cliFail(`${errPrefix}mode=source_file 时不得传入 audit_path`);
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
  if (mode === 'verified_analysis') {
    if (!Array.isArray(spec.analysisArtifacts) || spec.analysisArtifacts.length === 0) {
      cliFail(`${errPrefix}mode=verified_analysis 必须提供非空 --analysis-artifacts`);
    }
    if (!Array.isArray(spec.derivedFromSources) || spec.derivedFromSources.length === 0) {
      cliFail(`${errPrefix}mode=verified_analysis 必须提供非空 --derived-from-sources`);
    }
    const pinnedArtifacts = [];
    for (let i = 0; i < spec.analysisArtifacts.length; i += 1) {
      const art = normalizeArtifactSpec(spec.analysisArtifacts[i]);
      if (!art || isBlank(art.path)) {
        cliFail(`${errPrefix}analysis_artifacts[${i}] 必须提供有效相对路径`);
      }
      const absArt = resolve(indexDir, art.path);
      if (!existsSync(absArt) || !statSync(absArt).isFile()) {
        cliFail(`${errPrefix}分析产物不存在：${art.path}`);
      }
      const artSha = await sha256FileStream(absArt);
      pinnedArtifacts.push({
        path: art.path,
        sha256: artSha,
        ...(art.role ? { role: art.role } : {}),
      });
    }

    let manifestSha = null;
    if (!isBlank(spec.auditPath)) {
      const absManifest = resolve(indexDir, spec.auditPath);
      if (!existsSync(absManifest) || !statSync(absManifest).isFile()) {
        cliFail(`${errPrefix}verified_analysis 清单文件不存在：${spec.auditPath}`);
      }
      manifestSha = await sha256FileStream(absManifest);
    }

    let upstreamIndexObj = null;
    if (spec.upstreamSourceIndex) {
      const ref = normalizeUpstreamIndexRef(spec.upstreamSourceIndex);
      if (!ref || isBlank(ref.path)) cliFail(`${errPrefix}upstream_source_index 格式无效`);
      const absUp = resolve(indexDir, ref.path);
      if (!existsSync(absUp) || !statSync(absUp).isFile()) {
        cliFail(`${errPrefix}上游来源台账不存在：${ref.path}`);
      }
      const upDoc = JSON.parse(readFileSync(absUp, 'utf8'));
      upstreamIndexObj = {
        path: ref.path,
        index_sha256: ref.index_sha256 ?? upDoc.index_sha256 ?? null,
      };
    }

    return {
      mode: 'verified_analysis',
      path: spec.auditPath ?? null,
      sha256: manifestSha,
      derived_from_sha256: spec.derivedFromSha256 ?? null,
      snapshot_sha256: spec.snapshotSha256 ?? null,
      method: spec.auditMethod ?? null,
      anchor_marks: null,
      analysis_artifacts: pinnedArtifacts,
      derived_from_sources: spec.derivedFromSources,
      ...(upstreamIndexObj ? { upstream_source_index: upstreamIndexObj } : {}),
      ...(Array.isArray(spec.upstreamProvenance) ? { upstream_provenance: spec.upstreamProvenance } : {}),
      ...(Array.isArray(spec.upstreamBlindSpots) ? { upstream_blind_spots: spec.upstreamBlindSpots } : {}),
    };
  }
  if (skipped && isBlank(spec.auditPath)) {
    return {
      mode,
      path: null,
      sha256: null,
      derived_from_sha256: null,
      snapshot_sha256: null,
      method: spec.auditMethod ?? null,
      anchor_marks: spec.anchorMarks ?? null,
    };
  }
  const auditPath = spec.auditPath;
  if (isBlank(auditPath)) {
    cliFail(`${errPrefix}mode=${mode} 时必须传入 audit_path`);
  }
  const absAudit = resolve(indexDir, auditPath);
  if (!existsSync(absAudit) || !statSync(absAudit).isFile()) {
    cliFail(`${errPrefix}派生层文件不存在：${auditPath}`);
  }
  const snapshotSha = spec.snapshotSha256 ?? null;
  if (snapshotSha !== null && !SHA256_RE.test(snapshotSha)) {
    cliFail(`${errPrefix}snapshot_sha256 必须是 64 位小写十六进制`);
  }
  const explicitDerived = spec.derivedFromSha256;
  if (explicitDerived !== undefined && explicitDerived !== null && !SHA256_RE.test(explicitDerived)) {
    cliFail(`${errPrefix}derived_from_sha256 必须是 64 位小写十六进制`);
  }
  const derivedFrom = explicitDerived ?? (skipped ? null : originSha256);
  let pinnedRepairedArtifacts = null;
  if ((mode === 'normalized_corpus' || mode === 'normalized_table') && spec.analysisArtifacts !== undefined && spec.analysisArtifacts !== null) {
    if (!Array.isArray(spec.analysisArtifacts)) {
      cliFail(`${errPrefix}analysis_artifacts 必须是 JSON 数组或 null`);
    }
    if (spec.analysisArtifacts.length > 0) {
      if (spec.provenance !== 'source') {
        cliFail(`${errPrefix}repaired_origin_invalid_provenance: 声明修复溯源产物时未改动原件 provenance 必须为 "source"`);
      }
      pinnedRepairedArtifacts = [];
      for (let i = 0; i < spec.analysisArtifacts.length; i += 1) {
        const art = normalizeArtifactSpec(spec.analysisArtifacts[i]);
        if (!art || isBlank(art.path)) {
          cliFail(`${errPrefix}analysis_artifacts[${i}] 必须提供有效相对路径`);
        }
        const absArt = resolve(indexDir, art.path);
        if (!existsSync(absArt) || !statSync(absArt).isFile()) {
          cliFail(`${errPrefix}修复溯源产物不存在：${art.path}`);
        }
        if (art.sha256 !== null && art.sha256 !== undefined && !SHA256_RE.test(String(art.sha256))) {
          cliFail(`${errPrefix}analysis_artifacts[${i}].sha256 必须是 64 位小写十六进制`);
        }
        const artSha = await sha256FileStream(absArt);
        if (art.sha256 && art.sha256 !== artSha) {
          cliFail(`${errPrefix}修复溯源产物 sha256 与磁盘文件不一致：${art.path}`);
        }
        if (art.role === REPAIR_ARTIFACT_ROLES.LOG && isBlank(readFileSync(absArt, 'utf8'))) {
          cliFail(`${errPrefix}repaired_log_empty: 修复日志不能为空文件：${art.path}`);
        }
        if (art.role === REPAIR_ARTIFACT_ROLES.WORKING_FILE && absOrigin && safeRealpath(absArt) === safeRealpath(absOrigin)) {
          cliFail(`${errPrefix}repaired_origin_in_place_mutation: 修复工作文件与未改动原件指向同一文件（禁止原地改原件）：${art.path}`);
        }
        pinnedRepairedArtifacts.push({
          ...(art.role ? { role: art.role } : {}),
          path: art.path,
          sha256: artSha,
        });
      }
      const roleSet = new Set(pinnedRepairedArtifacts.map((a) => a.role).filter(Boolean));
      if (!roleSet.has(REPAIR_ARTIFACT_ROLES.WORKING_FILE)) {
        cliFail(`${errPrefix}repaired_working_file_missing: 修复溯源产物缺少 ${REPAIR_ARTIFACT_ROLES.WORKING_FILE}`);
      }
      if (!roleSet.has(REPAIR_ARTIFACT_ROLES.SCRIPT)) {
        cliFail(`${errPrefix}repaired_script_missing: 修复溯源产物缺少 ${REPAIR_ARTIFACT_ROLES.SCRIPT}`);
      }
      if (!roleSet.has(REPAIR_ARTIFACT_ROLES.LOG)) {
        cliFail(`${errPrefix}repaired_log_missing: 修复溯源产物缺少 ${REPAIR_ARTIFACT_ROLES.LOG}`);
      }
    }
  }
  return {
    mode,
    path: auditPath,
    sha256: await sha256FileStream(absAudit),
    derived_from_sha256: derivedFrom,
    snapshot_sha256: snapshotSha,
    method: spec.auditMethod ?? null,
    anchor_marks: spec.anchorMarks ?? null,
    ...(pinnedRepairedArtifacts && pinnedRepairedArtifacts.length > 0
      ? { analysis_artifacts: pinnedRepairedArtifacts }
      : {}),
  };
}

function flagsToSpec(flags) {
  return {
    sourceId: strFlag(flags, '--id'),
    originRel: strFlag(flags, '--path'),
    originUrl: strFlag(flags, '--url'),
    acquisition: parseJsonFlag(flags, '--acquisition'),
    kind: strFlag(flags, '--kind'),
    coverageStatus: strFlag(flags, '--coverage') ?? 'full',
    provenance: strFlag(flags, '--provenance'),
    role: strFlag(flags, '--role'),
    evidenceRole: strFlag(flags, '--evidence-role'),
    readScope: strFlag(flags, '--read-scope') ?? null,
    gapScope: strFlag(flags, '--gap-scope') ?? null,
    reason: strFlag(flags, '--reason') ?? null,
    impact: strFlag(flags, '--impact') ?? strFlag(flags, '--impact-if-incomplete') ?? null,
    counts: parseJsonFlag(flags, '--counts') ?? null,
    anchors: parseJsonFlag(flags, '--anchors'),
    conflicts: parseJsonFlag(flags, '--conflicts'),
    analysisUnit: strFlag(flags, '--analysis-unit'),
    notes: strFlag(flags, '--notes'),
    mode: strFlag(flags, '--mode'),
    auditPath: strFlag(flags, '--audit-path'),
    auditMethod: strFlag(flags, '--audit-method'),
    anchorMarks: strFlag(flags, '--anchor-marks'),
    snapshotSha256: strFlag(flags, '--snapshot-sha256'),
    derivedFromSha256: strFlag(flags, '--derived-from-sha256'),
    analysisArtifacts: parseJsonFlag(flags, '--analysis-artifacts'),
    derivedFromSources: parseJsonFlag(flags, '--derived-from-sources'),
    upstreamSourceIndex: strFlag(flags, '--upstream-source-index'),
  };
}

function normalizeBatchItem(raw, idx) {
  const errPrefix = `batch[${idx}] `;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    cliFail(`${errPrefix}必须是 JSON 对象`);
  }
  const covObj = raw.coverage && typeof raw.coverage === 'object' && !Array.isArray(raw.coverage) ? raw.coverage : null;
  const alObj = raw.audit_layer && typeof raw.audit_layer === 'object' && !Array.isArray(raw.audit_layer) ? raw.audit_layer : null;
  const pickStr = (...vals) => {
    for (const v of vals) {
      if (v !== undefined && v !== null) return String(v);
    }
    return undefined;
  };
  let analysisArtifacts;
  if (Object.prototype.hasOwnProperty.call(raw, 'analysis_artifacts')) {
    analysisArtifacts = raw.analysis_artifacts;
  } else if (Object.prototype.hasOwnProperty.call(raw, 'analysis-artifacts')) {
    analysisArtifacts = raw['analysis-artifacts'];
  } else if (alObj && Object.prototype.hasOwnProperty.call(alObj, 'analysis_artifacts')) {
    analysisArtifacts = alObj.analysis_artifacts;
  }
  return {
    sourceId: pickStr(raw.id, raw.source_id),
    originRel: pickStr(raw.path, raw.origin?.path),
    originUrl: pickStr(raw.url, raw.origin?.url),
    acquisition: raw.acquisition,
    kind: pickStr(raw.kind),
    coverageStatus: pickStr(covObj?.status, typeof raw.coverage === 'string' ? raw.coverage : undefined) ?? 'full',
    provenance: pickStr(raw.provenance),
    role: pickStr(raw.role),
    evidenceRole: pickStr(raw.evidence_role, raw['evidence-role']),
    readScope: pickStr(raw.read_scope, raw['read-scope'], covObj?.read_scope, raw.scope, covObj?.scope) ?? null,
    gapScope: pickStr(raw.gap_scope, raw['gap-scope']) ?? null,
    reason: pickStr(raw.reason, covObj?.reason) ?? null,
    impact: pickStr(raw.impact, raw.impact_if_incomplete, raw['impact-if-incomplete'], covObj?.impact_if_incomplete) ?? null,
    counts: raw.counts !== undefined ? raw.counts : (covObj?.counts !== undefined ? covObj.counts : null),
    anchors: raw.anchors,
    conflicts: raw.conflicts,
    analysisUnit: pickStr(raw.analysis_unit, raw['analysis-unit']),
    notes: pickStr(raw.notes),
    mode: pickStr(raw.mode, alObj?.mode),
    auditPath: pickStr(raw.audit_path, raw['audit-path'], alObj?.path),
    auditMethod: pickStr(raw.audit_method, raw['audit-method'], alObj?.method),
    anchorMarks: pickStr(raw.anchor_marks, raw['anchor-marks'], alObj?.anchor_marks),
    snapshotSha256: pickStr(raw.snapshot_sha256, raw['snapshot-sha256'], alObj?.snapshot_sha256),
    derivedFromSha256: pickStr(raw.derived_from_sha256, raw['derived-from-sha256'], alObj?.derived_from_sha256),
    analysisArtifacts,
    derivedFromSources: raw.derived_from_sources ?? raw['derived-from-sources'] ?? alObj?.derived_from_sources,
    upstreamSourceIndex: raw.upstream_source_index ?? raw['upstream-source-index'] ?? alObj?.upstream_source_index,
    upstreamProvenance: raw.upstream_provenance ?? alObj?.upstream_provenance,
    upstreamBlindSpots: raw.upstream_blind_spots ?? alObj?.upstream_blind_spots,
    errPrefix,
  };
}

async function validateAndBuildEntry(indexDir, sourceRoot, spec, existingEntry = null) {
  const errPrefix = spec.errPrefix || '';
  const {
    sourceId, originRel, originUrl, acquisition, kind, coverageStatus, provenance, role, evidenceRole,
    readScope, gapScope, reason, impact, counts, anchors, conflicts, analysisUnit, notes,
  } = spec;

  if (isBlank(sourceId)) cliFail(`${errPrefix}register 必须提供 id / source_id`);
  if (!isValidSourceId(sourceId)) {
    cliFail(`${errPrefix}非法 source_id ${JSON.stringify(sourceId)}；仅允许 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ 且不得含 ..`);
  }
  if (isBlank(originRel)) cliFail(`${errPrefix}register 必须提供 path`);
  if (!VALID_KINDS.has(kind)) cliFail(`${errPrefix}register kind 非法：${JSON.stringify(kind)}；允许 ${[...VALID_KINDS].join(' | ')}`);
  if (!VALID_COVERAGES.has(coverageStatus)) cliFail(`${errPrefix}register coverage 非法：${JSON.stringify(coverageStatus)}`);

  const skipped = isSkippedCoverage(coverageStatus);
  if (provenance !== undefined && !VALID_PROVENANCES.has(provenance)) {
    cliFail(`${errPrefix}非法 provenance ${JSON.stringify(provenance)}；必须是 source | verified_derived | unverified_summary`);
  }
  if (!skipped && provenance === undefined) {
    cliFail(`${errPrefix}provenance 为必填项（source | verified_derived | unverified_summary），非 unread/excluded 来源绝不允许缺省或静默伪造`);
  }
  const existingAl = existingEntry?.audit_layer ?? null;
  const preserveExistingNormalizedLayer = Boolean(
    existingEntry
      && !skipped
      && existingEntry.origin?.path === originRel
      && (existingAl?.mode === 'normalized_corpus' || existingAl?.mode === 'normalized_table')
      && (spec.mode === undefined || spec.mode === existingAl.mode),
  );
  const mode = spec.mode ?? (preserveExistingNormalizedLayer ? existingAl.mode : 'source_file');
  if (provenance === 'verified_derived' && mode !== 'verified_analysis') {
    cliFail(`${errPrefix}verified_derived_requires_verified_analysis: provenance=verified_derived 仅允许配对 --mode verified_analysis 使用`);
  }
  if (!skipped && mode === 'verified_analysis' && provenance === 'source') {
    cliFail(`${errPrefix}verified_analysis_provenance_laundered: mode=verified_analysis 严禁声明 provenance=source，仅允许 verified_derived 或 unverified_summary`);
  }
  if (!skipped && isBlank(role)) {
    cliFail(`${errPrefix}非 unread/excluded 来源必须提供非空 role`);
  }
  if (coverageStatus === 'partial' || coverageStatus === 'sampled') {
    if (isBlank(readScope)) {
      cliFail(`${errPrefix}coverage=${coverageStatus} 必须提供 --read-scope（已读/已覆盖范围）`);
    }
    if (isBlank(gapScope)) {
      cliFail(`${errPrefix}coverage=${coverageStatus} 必须提供 --gap-scope（未读缺口范围，且绝不从 --read-scope 抄写）`);
    }
    if (isBlank(reason)) {
      cliFail(`${errPrefix}coverage=${coverageStatus} 必须提供 --reason（未读全或抽样原因）`);
    }
    if (isBlank(impact)) {
      cliFail(`${errPrefix}coverage=${coverageStatus} 必须提供 --impact（信息不全会让哪些判断不成立）`);
    }
  }
  if (skipped && isBlank(reason)) {
    cliFail(`${errPrefix}coverage=${coverageStatus} 必须提供 --reason`);
  }
  if (skipped && isBlank(impact)) {
    cliFail(`${errPrefix}coverage=${coverageStatus} 必须提供 --impact（未纳入它会让哪些判断不成立）`);
  }
  if (!isBlank(gapScope) && (isBlank(reason) || isBlank(impact))) {
    cliFail(`${errPrefix}提供 --gap-scope 时必须同时提供 --reason 与 --impact`);
  }
  if (acquisition !== undefined && acquisition !== null && (typeof acquisition !== 'object' || Array.isArray(acquisition))) {
    cliFail(`${errPrefix}acquisition 必须是 JSON 对象`);
  }

  if (counts !== null && counts !== undefined) {
    if (typeof counts !== 'object' || Array.isArray(counts)) cliFail(`${errPrefix}counts 必须是 JSON 对象`);
    for (const [k, v] of Object.entries(counts)) {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
        cliFail(`${errPrefix}counts.${k} 必须是非负整数`);
      }
    }
  }
  if (anchors !== undefined && !Array.isArray(anchors)) cliFail(`${errPrefix}anchors 必须是 JSON 数组`);
  if (conflicts !== undefined && !Array.isArray(conflicts)) cliFail(`${errPrefix}conflicts 必须是 JSON 数组`);

  let origin;
  let absOrigin = null;
  if (skipped) {
    origin = { path: originRel, sha256: null, ...(!isBlank(originUrl) ? { url: originUrl } : {}) };
  } else {
    absOrigin = resolve(sourceRoot, originRel);
    if (!existsSync(absOrigin) || !statSync(absOrigin).isFile()) {
      cliFail(`${errPrefix}来源文件不存在：${absOrigin}`);
    }
    const st = statSync(absOrigin);
    origin = {
      path: originRel,
      sha256: await sha256FileStream(absOrigin),
      bytes: st.size,
      ...(!isBlank(originUrl) ? { url: originUrl } : {}),
    };
  }

  const effectiveSpec = preserveExistingNormalizedLayer
    ? {
        ...spec,
        mode,
        auditPath: spec.auditPath ?? existingAl.path,
        auditMethod: spec.auditMethod ?? existingAl.method,
        anchorMarks: spec.anchorMarks ?? existingAl.anchor_marks,
        snapshotSha256: spec.snapshotSha256 ?? existingAl.snapshot_sha256,
        analysisArtifacts: spec.analysisArtifacts !== undefined ? spec.analysisArtifacts : existingAl.analysis_artifacts,
      }
    : { ...spec, mode };
  const effectiveAnchors = anchors !== undefined
    ? anchors
    : (preserveExistingNormalizedLayer && Array.isArray(existingEntry?.anchors) ? existingEntry.anchors : undefined);

  const auditLayer = await buildAuditLayer(indexDir, effectiveSpec, { originSha256: origin.sha256, absOrigin, skipped }, errPrefix);
  const entry = {
    source_id: sourceId,
    origin,
    ...(acquisition !== undefined ? { acquisition } : {}),
    kind,
    ...(!isBlank(role) ? { role } : {}),
    ...(provenance ? { provenance } : {}),
    ...(!isBlank(evidenceRole) ? { evidence_role: evidenceRole } : {}),
    audit_layer: auditLayer,
    coverage: {
      status: coverageStatus,
      read_scope: readScope,
      reason,
      impact_if_incomplete: impact,
      counts: counts ?? null,
    },
    ...(analysisUnit !== undefined ? { analysis_unit: analysisUnit } : {}),
    ...(effectiveAnchors !== undefined ? { anchors: effectiveAnchors } : {}),
    ...(conflicts !== undefined ? { conflicts } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };

  const blindSpot = !isBlank(gapScope) && !isBlank(reason) && !isBlank(impact)
    ? { source_id: sourceId, gap_scope: gapScope, reason, impact }
    : null;

  return { entry, blindSpot };
}

function upsertBlindSpot(doc, bs) {
  if (!Array.isArray(doc.blind_spots)) doc.blind_spots = [];
  const targetScope = bs.gap_scope ?? bs.scope;
  const idx = doc.blind_spots.findIndex(
    (b) => (b.source_id ?? null) === (bs.source_id ?? null) && (b.gap_scope ?? b.scope) === targetScope,
  );
  if (idx >= 0) doc.blind_spots[idx] = bs;
  else doc.blind_spots.push(bs);
}

function applyBuiltEntries(doc, builtList) {
  if (!Array.isArray(doc.blind_spots)) doc.blind_spots = [];
  for (const { entry, blindSpot } of builtList) {
    const existingIdx = doc.sources.findIndex((s) => s.source_id === entry.source_id);
    if (existingIdx >= 0) doc.sources[existingIdx] = entry;
    else doc.sources.push(entry);
    if (blindSpot) upsertBlindSpot(doc, blindSpot);
  }
}

async function cmdRegister(argv, cwd) {
  const parsed = parseStrictArgs(argv, {
    booleans: ['--stamp', '--strict-files'],
    values: [
      '--id', '--path', '--kind', '--coverage', '--provenance', '--role', '--evidence-role',
      '--read-scope', '--gap-scope', '--reason', '--impact', '--impact-if-incomplete',
      '--counts', '--anchors', '--conflicts', '--analysis-unit', '--notes',
      '--mode', '--audit-path', '--audit-method', '--anchor-marks',
      '--snapshot-sha256', '--derived-from-sha256',
      '--url', '--acquisition',
      '--analysis-artifacts', '--derived-from-sources', '--upstream-source-index',
      '--replace-ids',
    ],
  });
  if (parsed.help) return { code: 0, stdout: LEDGER_SUBCOMMAND_HELP.register.trimEnd() };
  const indexFile = parsed.positionals[0];
  if (!indexFile) cliFail('用法：node fact-check.mjs ledger register <source-index.json> --id <id> --path <rel> --kind <kind> ...');
  const abs = resolve(cwd, indexFile);
  if (!existsSync(abs)) cliFail(`找不到来源台账文件：${abs}`);

  const spec = flagsToSpec(parsed.flags);
  const parsedIds = parseJsonFlag(parsed.flags, '--replace-ids');
  let replaceIdSet = null;
  if (parsedIds !== undefined) {
    if (!Array.isArray(parsedIds) || !parsedIds.every((x) => typeof x === 'string' && x.trim().length > 0)) {
      cliFail('--replace-ids 必须是非空字符串组成的 JSON 数组');
    }
    replaceIdSet = new Set(parsedIds.map((x) => x.trim()));
  }
  const stamp = Boolean(parsed.flags['--stamp']);
  const strictFiles = Boolean(parsed.flags['--strict-files']);
  const updated = await withFileLock(abs, async () => {
    const { doc } = readIndexFile(abs);
    assertWritableLedger(doc);
    if (replaceIdSet && replaceIdSet.size > 0) {
      replaceIdSet.delete(spec.sourceId);
      if (replaceIdSet.size > 0) {
        doc.sources = (doc.sources || []).filter((s) => !replaceIdSet.has(s.source_id));
      }
    }
    const indexDir = dirname(abs);
    const sourceRoot = resolve(indexDir, doc.source_root || '.');
    const existingEntry = doc.sources.find((s) => s.source_id === spec.sourceId) ?? null;
    const built = await validateAndBuildEntry(indexDir, sourceRoot, spec, existingEntry);
    applyBuiltEntries(doc, [built]);
    await validateWrittenVerifiedAnalysisLineage(doc, abs, [built], { strictFiles });
    return writeDoc(abs, doc, { stamp, strictFiles });
  });
  return {
    code: 0,
    stdout: JSON.stringify({ ok: true, command: 'register', source_id: spec.sourceId, index_sha256: updated.index_sha256 }, null, 2),
  };
}

async function cmdRegisterBatch(argv, cwd, stdin) {
  const parsed = parseStrictArgs(argv, {
    booleans: ['--stamp', '--strict-files'],
    values: ['--batch-file'],
  });
  if (parsed.help) return { code: 0, stdout: LEDGER_SUBCOMMAND_HELP['register-batch'].trimEnd() };
  const indexFile = parsed.positionals[0];
  if (!indexFile) cliFail('用法：node fact-check.mjs ledger register-batch <source-index.json> [--batch-file <path>] [--stamp] [--strict-files]');
  const abs = resolve(cwd, indexFile);
  if (!existsSync(abs)) cliFail(`找不到来源台账文件：${abs}`);

  const batchFile = strFlag(parsed.flags, '--batch-file');
  let rawBatch;
  if (batchFile !== undefined) {
    const absBatch = resolve(cwd, batchFile);
    if (!existsSync(absBatch) || !statSync(absBatch).isFile()) {
      cliFail(`找不到批量登记文件：${absBatch}`);
    }
    rawBatch = readFileSync(absBatch, 'utf8');
  } else if (stdin !== undefined && stdin !== null) {
    rawBatch = String(stdin);
  } else {
    rawBatch = readFileSync(0, 'utf8');
  }

  let items;
  try {
    items = JSON.parse(rawBatch);
  } catch (e) {
    cliFail(`register-batch 输入不是合法 JSON：${e.message}`);
  }
  if (!Array.isArray(items)) {
    cliFail('register-batch 输入必须是 JSON 数组');
  }

  const specs = items.map((item, idx) => normalizeBatchItem(item, idx));
  const stamp = Boolean(parsed.flags['--stamp']);
  const strictFiles = Boolean(parsed.flags['--strict-files']);
  const updated = await withFileLock(abs, async () => {
    const { doc } = readIndexFile(abs);
    assertWritableLedger(doc);
    const indexDir = dirname(abs);
    const sourceRoot = resolve(indexDir, doc.source_root || '.');
    const workingById = new Map(doc.sources.map((s) => [s.source_id, s]));
    const builtList = [];
    for (const spec of specs) {
      const built = await validateAndBuildEntry(indexDir, sourceRoot, spec, workingById.get(spec.sourceId) ?? null);
      workingById.set(built.entry.source_id, built.entry);
      builtList.push(built);
    }
    applyBuiltEntries(doc, builtList);
    await validateWrittenVerifiedAnalysisLineage(doc, abs, builtList, { strictFiles });
    return writeDoc(abs, doc, { stamp, strictFiles });
  });

  return {
    code: 0,
    stdout: JSON.stringify({
      ok: true,
      command: 'register-batch',
      count: specs.length,
      source_ids: specs.map((s) => s.sourceId),
      index_sha256: updated.index_sha256,
    }, null, 2),
  };
}

async function cmdBlindSpot(argv, cwd) {
  const parsed = parseStrictArgs(argv, {
    booleans: ['--stamp', '--strict-files'],
    values: ['--source-id', '--gap-scope', '--reason', '--impact'],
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
    values: ['--manifest', '--from-analysis', '--id', '--provenance', '--role'],
  });
  if (parsed.help) return { code: 0, stdout: LEDGER_SUBCOMMAND_HELP['import-analysis'].trimEnd() };
  const indexFile = parsed.positionals[0];
  const manifestOpt = strFlag(parsed.flags, '--manifest');
  const fromAnalysisOpt = strFlag(parsed.flags, '--from-analysis');
  if (!indexFile || (!manifestOpt && !fromAnalysisOpt)) {
    cliFail('用法：node fact-check.mjs ledger import-analysis <source-index.json> (--manifest <verified-analysis.json> | --from-analysis <run-dir>) [--stamp]');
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
  if (!Array.isArray(manifest.analysis_artifacts) || manifest.analysis_artifacts.length === 0) {
    cliFail('verified-analysis 清单缺少非空 analysis_artifacts');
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

  // Deduplicate transitive blind spots that share identical (gap_scope, reason, impact)
  const inheritedRawSpots = [];
  const seenBodyKeys = new Set();
  for (const b of rawCollectedSpots) {
    const bk = blindSpotBodyKey(b);
    if (seenBodyKeys.has(bk)) continue;
    seenBodyKeys.add(bk);
    inheritedRawSpots.push(b);
  }

  const updated = await withFileLock(absTarget, async () => {
    const { doc } = readIndexFile(absTarget);
    assertWritableLedger(doc);
    const targetDir = dirname(absTarget);
    const targetSourceRoot = resolve(targetDir, doc.source_root || '.');
    const relOrigin = toPosixRelative(targetSourceRoot, absReport);
    const relManifest = toPosixRelative(targetDir, absManifest);
    const relUpIdx = toPosixRelative(targetDir, absUpIdx);
    const relArtifacts = manifest.analysis_artifacts.map((item) => {
      const norm = normalizeArtifactSpec(item);
      if (!norm || isBlank(norm.path)) cliFail('manifest.analysis_artifacts 包含无效条目');
      const absArt = resolve(manifestDir, norm.path);
      return {
        path: toPosixRelative(targetDir, absArt),
        ...(norm.role ? { role: norm.role } : {}),
      };
    });

    const targetSourceIds = new Set(doc.sources.map((s) => s.source_id));
    const inheritedSpots = inheritedRawSpots.map((b) => ({
      source_id: b.source_id ? (targetSourceIds.has(b.source_id) ? b.source_id : sourceId) : null,
      gap_scope: b.gap_scope ?? b.scope,
      reason: b.reason,
      impact: b.impact,
    }));

    const built = await validateAndBuildEntry(targetDir, targetSourceRoot, {
      sourceId,
      originRel: relOrigin,
      kind: manifest.kind ?? 'document',
      coverageStatus: 'full',
      provenance: finalProv,
      role: strFlag(parsed.flags, '--role') ?? manifest.role ?? '已验证分析报告',
      readScope: null,
      gapScope: null,
      reason: null,
      impact: null,
      counts: manifest.counts ?? null,
      mode: 'verified_analysis',
      auditPath: relManifest,
      auditMethod: manifest.method ?? 'verified_analysis',
      analysisArtifacts: relArtifacts,
      derivedFromSources: manifest.derived_from_sources,
      upstreamSourceIndex: { path: relUpIdx, index_sha256: upDoc.index_sha256 ?? null },
      upstreamProvenance: upstreamProvs,
      upstreamBlindSpots: inheritedRawSpots.map((b) => ({
        source_id: b.source_id ?? null,
        gap_scope: b.gap_scope ?? b.scope,
        reason: b.reason,
        impact: b.impact,
      })),
    });

    applyBuiltEntries(doc, [built]);
    for (const bs of inheritedSpots) upsertBlindSpot(doc, bs);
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

async function cmdStamp(argv, cwd) {
  const parsed = parseStrictArgs(argv, {
    booleans: ['--strict-files', '--text'],
  });
  if (parsed.help) return { code: 0, stdout: LEDGER_SUBCOMMAND_HELP.stamp.trimEnd() };
  const indexFile = parsed.positionals[0];
  if (!indexFile) cliFail('用法：node fact-check.mjs ledger stamp <source-index.json> [--strict-files] [--text]');
  const abs = resolve(cwd, indexFile);
  if (!existsSync(abs)) cliFail(`找不到文件：${abs}`);
  const strictFiles = Boolean(parsed.flags['--strict-files']);
  const text = Boolean(parsed.flags['--text']);
  const result = await validateSourceIndexFile(abs, { strictFiles, stamp: true, text });
  return { code: result.valid ? 0 : 1, stdout: formatSourceIndexReport(result, text), stderr: result.stderr ?? null };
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
  if (!LEDGER_SUBCOMMAND_HELP[sub]) {
    cliFail(`未知 ledger 子命令：${sub}\n\n${LEDGER_HELP.trimEnd()}`);
  }
  if (sub === 'init') return cmdInit(rest, cwd);
  if (sub === 'register') return cmdRegister(rest, cwd);
  if (sub === 'register-batch') return cmdRegisterBatch(rest, cwd, options.stdin);
  if (sub === 'blind-spot') return cmdBlindSpot(rest, cwd);
  if (sub === 'import-analysis') return cmdImportAnalysis(rest, cwd);
  if (sub === 'stamp') return cmdStamp(rest, cwd);
  if (sub === 'validate') return cmdValidate(rest, cwd);
  cliFail(`未知 ledger 子命令：${sub}`);
}
