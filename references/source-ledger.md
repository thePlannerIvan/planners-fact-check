# 来源台账规程（Branch A：`source-index/4.0.0`）

适用于负责建账、登记来源、抽取`核查底稿（audit_companion）`、导入`可继承的分析结果（verified_analysis）`与补齐`未读盲区（Blind Spot）`的上游代理（`planners-quali-box`、`planners-quanti-box`、`planners-proposal`、`planners-bypage`）。字段契约以唯一真源 [contracts/source-index.schema.json](../contracts/source-index.schema.json) 为准，完整参数以 `node "<F>/scripts/fact-check.mjs" ledger <subcommand> --help` 为准。

## 核心纪律

1. **薄内核顶层与开放 `meta`**：始终通过 `fact-check.mjs ledger`（或同盘 Node 进程内 `scripts/api.mjs`）以文件锁与原子写盘维护 `source-index.json`（严格单版本 `source-index/4.0.0`）。单条来源顶层仅保留通用证据不变量 `{ source_id, origin, provenance, coverage, audit_layer, meta }`；所有消费方被动业务元数据（`role`、`kind`、`notes`、`url`、`evidence_role`、`analysis_unit`、`counts`、`anchors`、`conflicts`、`acquisition` 等）一律收入开放扩展对象 `meta`。文件级 `source_id` 须满足 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` 且不含 `..`（与定性记录级 `record_id` 严格区分）。
2. **血统式三值`来源等级（Provenance）`与哈希分离**：
   - `origin.sha256`（流式计算）仅证明本地原件未变动；可引用上限由 `provenance` 严格三值枚举决定：
     - `source`：用户或调研直接提供的原始输入资料（表格、财报、行研、新闻原文、访谈/评论导出），可作最终结论依据；
     - `verified_derived`：经分析箱确定性门禁核验并显式挂链回上游可读来源的加工产物（仅配对 `audit_layer.mode: "verified_analysis"`）；
     - `unverified_summary`：无原件支撑的摘要或二手笔记，仅作检索线索、严禁充当结论证据。
   - 全部非 `unread`/`excluded` 条目必须显式声明合法 `provenance`。
3. **严格分离 `read_scope` 与 `gap_scope`**：
   - `--read-scope` 写入 `coverage.read_scope`，仅记录实际完成核读或纳入分析的区间。
   - `--gap-scope` 写入 `blind_spots[].gap_scope`，仅记录因局部读取、抽样或介质限制未能核验的缺口区间。
   - `partial` 与 `sampled` 覆盖状态必须同时具备 `coverage.read_scope` 与独立的 `blind_spots[]` 条目。
4. **`unread` 与 `excluded` 跳过读盘**：
   - 两者均跳过磁盘读取、`origin.sha256: null`、跳过派生层绑定，并须提供 `reason` 与 `impact_if_incomplete`（平铺参数为 `--reason` 与 `--impact`），如实透传缺口风险。
5. **通用`关联产物（Attached Artifact）`完整性（`audit_layer.artifacts[]`）**：
   - 任意非跳过条目均可在 `audit_layer.artifacts[]` 声明关联文件列表 `{ path, sha256, non_empty?, role? }`（`mode: "verified_analysis"` 必填非空；上游分析箱将清洗/佐证产物及 `non_empty: true` 日志记入此表，并自持各自的业务角色与溯源规则）。
   - 底座对所有声明的 `artifacts[]` 统一核验四项不变量：
     1. **相对路径边界**：拒绝绝对路径、NUL 字节与逃逸允许根目录的路径穿越（同台账分别限定在台账所在目录或 `source_root` 内；跨项目 `verified_analysis` 额外认可 `dirname(upstream_source_index)`）；
     2. **普通文件实存性**：`--strict-files` / `gate` 及 `mode: "verified_analysis"` 下缺失或指向目录报硬错（`artifact_missing`），其余模式离线校验报警告；
     3. **可选非空约束**：声明 `non_empty: true` 时文件须包含至少一个非空白字符（`artifact_empty`）；
     4. **流式 SHA-256 指纹**：须为 64 位小写十六进制且与磁盘文件一致（`artifact_hash_mismatch`）；经 `ledger register` 写入时省略 `sha256` 会自动按磁盘文件计算填充。
6. **过时条目清理与原子替换**：
   - 独立移除条目使用 `ledger remove <source-index.json> --id <source_id>... [--stamp] [--strict-files]`（同步清理其专属盲区）。
   - 在规范 JSON 登记中附带 `replaces: ["<old_id>", ...]` 可在同一文件锁事务内原子移除旧条目并写入新条目；若目标仍被剩余 `verified_analysis` 引用则拒绝移除。

## 二进制文档文本层抽取（`ledger extract`）与多模态边界

遇到 PDF 或 Office 二进制来源时，优先调用底座内置抽取器生成页码/文档锚定的`核查底稿（audit_companion）`（零外部 `npm` 依赖，仅在存在待抽取文档时按需惰性探测 OS 工具）：

- `.pdf` → `pdftotext -layout`（输出锚标记 `=== PAGE n ===`）
- `.docx` / `.odt` / `.rtf` → 优先 `pandoc -t plain`（输出锚标记 `=== DOCUMENT ===`），缺失或空输出时回退 `soffice --headless --convert-to pdf` + `pdftotext -layout`
- `.doc` / `.ppt` / `.pptx` → `soffice --headless --convert-to pdf` + `pdftotext -layout`

抽取以受控并发（默认 4）执行，并基于 `origin.sha256`、`derived_from_sha256` 与磁盘底稿哈希自动复用未变动缓存（传 `--force` 强制重抽）；底稿经路径隔离原子写盘至 `audit-sources/<source_id>.txt`，同步加锁更新台账并完整保留 `meta`、`artifacts[]`、`verified_analysis` 与 `blind_spots[]`（自动跳过 `unread`/`excluded` 与 `verified_analysis`）。

> **文本层边界与多模态核读**：`ledger extract` 定位为**文本层加速层**。面对无文本层的扫描件或纯图 PDF 时，命令会以 `empty_text_layer` 明确报错；此外，嵌入在图文 PDF、PPT 或图片图表中的纯视觉数值无法经文本层抽取获得。此类材料须由 Agent 多模态逐页核读原件，将核读内容手工整理为带页码锚标的 `audit_companion` 后经 `ledger register --json-stdin` 登记，或按实况将该页/文件登记为`未读盲区（Blind Spot）`。

## 最小命令流

```bash
# 1. 初始化来源台账
node "<F>/scripts/fact-check.mjs" ledger init work/source-index.json --source-root ../raw

# 2. 平铺参数登记高频单文件（完整来源）
node "<F>/scripts/fact-check.mjs" ledger register work/source-index.json \
  --id src-survey --path survey.md --provenance source --stamp

# 3. 平铺参数登记局部覆盖来源（分离已读范围与未读缺口）
node "<F>/scripts/fact-check.mjs" ledger register work/source-index.json \
  --id src-report --path report.pdf --provenance source \
  --coverage partial --read-scope "第 1-5 页执行摘要" \
  --gap-scope "第 6-30 页区域分拆附录" --reason "扫描页未核读" \
  --impact "分区域对比结论无法核验" --stamp

# 4. 按需抽取 PDF / Office 文本层核查底稿并重新盖章
node "<F>/scripts/fact-check.mjs" ledger extract work/source-index.json --stamp

# 5. 规范 JSON 登记复杂结构（单对象或数组，支持 meta / audit_layer.artifacts[] / blind_spot / replaces）
node "<F>/scripts/fact-check.mjs" ledger register work/source-index.json --json-stdin --stamp --strict-files <<'JSON'
{
  "source_id": "src-cleaned-panel",
  "origin": { "path": "panel.csv" },
  "provenance": "source",
  "coverage": { "status": "full" },
  "audit_layer": {
    "mode": "normalized_table",
    "path": "work/panel-clean.csv",
    "artifacts": [
      { "path": "work/panel-clean.csv", "role": "working_file" },
      { "path": "work/clean.log", "non_empty": true, "role": "log" }
    ]
  },
  "meta": { "kind": "dataset", "role": "经营面板主表", "url": "https://example.org/panel" },
  "replaces": ["src-panel-v0"]
}
JSON

# 6. 独立移除过时条目或补录全局/单源盲区
node "<F>/scripts/fact-check.mjs" ledger remove work/source-index.json --id src-obsolete --stamp
node "<F>/scripts/fact-check.mjs" ledger blind-spot work/source-index.json \
  --source-id src-report --gap-scope "Q4 补录表缺失" \
  --reason "甲方尚未提供" --impact "全年汇总口径不完整" --stamp
```

## `可继承的分析结果（verified_analysis）`交接

当 `planners-quali-box` 或 `planners-quanti-box` 完成研究并通过自身确定性校验后，以 `audit_layer.mode: "verified_analysis"` 交接给下游（提案主线、逐页文案与独立核查）：

- **分析箱侧**：写出 `verified-analysis.json` 清单，声明 `source_id`、`report_path`、`source_index`、`derived_from_sources`（全部上游可读 `source_id`）及 `artifacts[]`（在结构化分析产物中将比率/占比等衍生标量显式物化为数值）。
- **下游导入**：运行一条命令并入下游项目的 `source-index.json`：

```bash
node "<F>/scripts/fact-check.mjs" ledger import-analysis <Project>/.planners/source-index.json \
  --from-analysis <analysis-run-dir> --stamp --strict-files
```

- **继承与校验规则**：
  - `provenance` 按**最差兜底（weakest-link）**自动计算：上游全部为可读 `source`/`verified_derived` 时签发 `verified_derived`（始终不声明原始 `source`）；只要上游混入任一 `unverified_summary`，降级锁定为 `unverified_summary` 并被下游 `surface` 与 `gate` 排除。
  - 严禁将 `unread` 或 `excluded` 来源列入 `derived_from_sources`（触发 `verified_analysis_skipped_upstream` 硬错）。
  - 跨多层 `upstream_source_index` 链路递归合并（带环路检测）全部上游 `blind_spots[]`；下游遗漏任一上游盲区触发 `verified_analysis_blind_spot_missing`。
  - 所有 `audit_layer.artifacts[]` 固定流式 SHA-256，内容改动触发 `artifact_hash_mismatch`。

## 校验与盖章完成判据

运行校验并确认退出码为 `0`、`valid: true`：

```bash
node "<F>/scripts/fact-check.mjs" ledger validate work/source-index.json --strict-files --stamp
```
