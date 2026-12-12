# 来源台账规程（Branch A：`source-index/3.0.0`）

适用于负责建账、登记来源、导入`可继承的分析结果（verified_analysis）`与补齐`未读盲区（Blind Spot）`的上游代理（`planners-quali-box`、`planners-quanti-box`、`planners-proposal`、`planners-bypage`）。字段契约以唯一真源 [contracts/source-index.schema.json](../contracts/source-index.schema.json) 为准，完整命令参数以 `node "<F>/scripts/fact-check.mjs" ledger <subcommand> --help` 为准。

## 核心纪律

1. **统一 CLI 写盘**：始终通过 `fact-check.mjs ledger` 维护 `source-index.json`，保持原子写盘与跨进程文件锁，确保文件级 `source_id` 符合安全字符集 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`（不含冒号、斜杠与 `..`，与定性语料记录级 `record_id` 严格区分）。
2. **血统式三值`来源等级（Provenance）`与哈希分离**：
   - `origin.sha256`（流式计算）只证明本地文件未变动；可引用上限由 `provenance` 血统枚举决定：
     - `source`：用户或调研直接提供的原始输入资料（表格、财报、行研、新闻原文、访谈/评论导出），可作为最终结论依据；
     - `verified_derived`：仅由分析箱确定性门禁通过后签发、并显式挂链回上游可读原始 `source_id` 的加工产物（**仅允许配对 `audit_layer.mode: "verified_analysis"`**）；
     - **`unverified_summary`：无原件支撑的 AI 摘要或二手笔记，仅作检索线索，严禁充当结论证据**。
   - 非 `unread`/`excluded` 来源必须显式传入 `--provenance` 与 `--role`，系统绝不静默伪造；CLI 写入器仅接受并输出 `source-index/3.0.0` 新枚举，读取旧 `source-index/2.1.0` 台账时自动将 `primary|secondary|press → source`、`summary → unverified_summary` 并输出 `deprecated_provenance_enum` 警告。
3. **严格分离 `--read-scope` 与 `--gap-scope`**：
   - `--read-scope` 写入 `coverage.read_scope`，仅记录实际完成核读或纳入分析的区间。
   - `--gap-scope` 写入 `blind_spots[].gap_scope`，仅记录因局部读取、抽样或介质限制未能核验的缺口区间。
   - `partial` 与 `sampled` 覆盖状态必须同时具备 `coverage.read_scope` 与独立的 `blind_spots[]` 条目；写入器永不把 `--read-scope` 抄成盲区。
4. **`unread` 与 `excluded` 跳过读盘**：
   - 两者均跳过磁盘读取、跳过文件哈希（`origin.sha256: null`）、跳过派生伴生文件绑定校验。
   - 两者均必须显式填写 `--reason` 与 `--impact`（未纳入会让哪些判断不成立），如实传递缺口风险。
5. **二进制来源可读化优先**：
   - 遇到 PDF、Office 等二进制材料时，先寻找或安装抽取工具（如 `pdftotext`、`pypdf`、`pandoc`、`openpyxl`）生成可读的`核查底稿（audit_companion）`，并在记录中写明提取方式以便复现；仅在确已尝试后仍无法提取时登记`未读盲区（Blind Spot）`，并注明尝试过的工具名称。
6. **可选采集元信息透传**：
   - 衔接网络检索或外部采集来源时，可通过 `--url`（写入 `origin.url`）与 `--acquisition` JSON 对象（`accessed_at`、`published_at`、`publisher`、`method`、`license` 等）透传采集上下文。
7. **`修复溯源（Repaired Lineage）`原生登记与校验**：
   - 对存在编码破损、表头重复或脏行拼接的原始文件完成可复现清洗后，保持未改动原件为 `origin`（`provenance: "source"`，严禁标为 `excluded`/`unread` 或原地覆写），在 `--mode normalized_corpus` 或 `--mode normalized_table` 下通过 `--analysis-artifacts`（或 `register-batch` 的 `analysis_artifacts`）原子登记 `repaired_working_file`、`repair_script` 与非空 `repair_log`；后续重跑登记更新角色或备注时自动保留修复产物记录，并在 `ledger validate --strict-files` 与 `gate` 中强制核验磁盘实存与 SHA-256 摘要。

## 最小命令流

```bash
# 1. 初始化来源台账
node "<F>/scripts/fact-check.mjs" ledger init work/source-index.json --source-root ../raw

# 2. 登记完整原始来源并盖章
node "<F>/scripts/fact-check.mjs" ledger register work/source-index.json \
  --id src-survey --path survey.md --kind document --role "消费者原始调研" \
  --provenance source --stamp

# 3. 登记局部读取来源（显式区分已读范围与未读缺口）
node "<F>/scripts/fact-check.mjs" ledger register work/source-index.json \
  --id src-report --path report.pdf --kind document --role "行业年报" \
  --provenance source --mode audit_companion --audit-path audit/report.txt \
  --audit-method pdftotext-layout --anchor-marks "=== PAGE n ===" \
  --coverage partial --read-scope "第 1-5 页执行摘要" \
  --gap-scope "第 6-30 页区域分拆附录" --reason "扫描件模糊未提取" \
  --impact "分区域对比结论无法核验" --stamp

# 4. 单独补录全局或单源未读盲区
node "<F>/scripts/fact-check.mjs" ledger blind-spot work/source-index.json \
  --source-id src-report --gap-scope "Q4 补录表缺失" \
  --reason "甲方尚未提供" --impact "全年汇总口径不完整" --stamp

# 5. 批量原子登记（适合分析箱与准备脚本）
node "<F>/scripts/fact-check.mjs" ledger register-batch work/source-index.json \
  --batch-file work/batch.json --stamp --strict-files
```

## `可继承的分析结果（verified_analysis）`交接

当 `planners-quali-box` 或 `planners-quanti-box` 完成研究并通过自身确定性校验后，以 `audit_layer.mode: "verified_analysis"` 交接给下游（提案主线、逐页文案与独立核查）：

- **分析箱侧**：写出 `verified-analysis.json` 清单，声明 `source_id`、`report_path`、`source_index`、`derived_from_sources`（全部上游原始 `source_id`）及 `analysis_artifacts`（`analysis-results.json`、`metrics-ledger.json`、`evidence-index.json` 等）。
- **下游导入**：运行一条命令将分析结果并入下游项目的 `source-index.json`：

```bash
node "<F>/scripts/fact-check.mjs" ledger import-analysis <Project>/.planners/source-index.json \
  --from-analysis <analysis-run-dir> --stamp --strict-files
```

- **继承与校验规则**：
  - `provenance` 按**最差兜底（weakest-link）**自动计算：上游全部为合法可读的 `source`/`verified_derived` 时签发 `verified_derived`（绝不可冒充原始 `source`）；只要上游混入任意 `unverified_summary`，一律降级锁定为 `unverified_summary`（绝不混源洗白，且被下游 `surface` 与 `gate` 排除）。
  - 严禁将 `unread` 或 `excluded` 来源列入 `derived_from_sources`（触发 `verified_analysis_skipped_upstream` 硬错）。
  - 跨多层 `upstream_source_index` 链路递归合并（带环路检测）全部上游 `blind_spots[]`；下游删改或丢弃任一上游盲区，校验即报 `verified_analysis_blind_spot_missing`。
  - 所有 `analysis_artifacts` 均固定流式 SHA-256，内容改动即触发 `verified_analysis_artifact_hash_mismatch`。

## 校验与盖章完成判据

运行校验并确认退出码为 `0`、`valid: true`：

```bash
node "<F>/scripts/fact-check.mjs" ledger validate work/source-index.json --strict-files --stamp
```
