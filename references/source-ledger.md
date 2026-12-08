# 来源台账规程（Branch A：`source-index/2.1.0`）

适用于负责建账、登记来源、导入`可继承的分析结果（verified_analysis）`与补齐`未读盲区（Blind Spot）`的上游代理（`planners-quali-box`、`planners-quanti-box`、`planners-proposal`、`planners-bypage`）。字段契约以唯一真源 [contracts/source-index.schema.json](../contracts/source-index.schema.json) 为准，完整命令参数以 `node "<F>/scripts/fact-check.mjs" ledger <subcommand> --help` 为准。

## 核心纪律

1. **统一 CLI 写盘**：始终通过 `fact-check.mjs ledger` 维护 `source-index.json`，保持原子写盘与跨进程文件锁，确保文件级 `source_id` 符合安全字符集 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`（不含冒号、斜杠与 `..`，与定性语料记录级 `record_id` 严格区分）。
2. **四级`来源等级（Provenance）`与哈希分离**：
   - `origin.sha256`（流式计算）只证明本地文件未变动；可引用上限由 `provenance` 决定。
   - `primary`（一手原文 / 原始数据）与 `secondary`（二手分析）可作为结论依据；`press` 须在成稿中标明媒体转述；**`summary`（二次摘要）仅作检索线索，严禁作为结论证据**。
   - 非 `unread`/`excluded` 来源必须显式传入 `--provenance` 与 `--role`，系统绝不静默默认 `primary`。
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

## 最小命令流

```bash
# 1. 初始化来源台账
node "<F>/scripts/fact-check.mjs" ledger init work/source-index.json --source-root ../raw

# 2. 登记完整一手来源并盖章
node "<F>/scripts/fact-check.mjs" ledger register work/source-index.json \
  --id src-survey --path survey.md --kind document --role "消费者一手调研" \
  --provenance primary --stamp

# 3. 登记局部读取来源（显式区分已读范围与未读缺口）
node "<F>/scripts/fact-check.mjs" ledger register work/source-index.json \
  --id src-report --path report.pdf --kind document --role "行业年报" \
  --provenance secondary --mode audit_companion --audit-path audit/report.txt \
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
  - `provenance` 自动继承且永远受限于上游来源最高非摘要等级；若上游全为 `summary`，该条目仍锁定为 `summary`（不可提级，且会被下游 `surface` 与 `gate` 排除）。
  - 上游台账中的全部相关 `blind_spots[]` 自动并入下游台账；若下游删改或丢弃任一上游盲区，校验即报 `verified_analysis_blind_spot_missing`。
  - 所有 `analysis_artifacts` 均固定流式 SHA-256，内容改动即触发 `verified_analysis_artifact_hash_mismatch`。

## 校验与盖章完成判据

运行校验并确认退出码为 `0`、`valid: true`：

```bash
node "<F>/scripts/fact-check.mjs" ledger validate work/source-index.json --strict-files --stamp
```
