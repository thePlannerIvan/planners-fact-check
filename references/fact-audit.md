# 独立事实核查与交付门禁规程（Branch B：`fact-audit/2.0.0`）

适用于在干净独立上下文中执行回源审计与交付`门禁（Gate）`的核查子代理。字段契约以 [contracts/fact-audit.schema.json](../contracts/fact-audit.schema.json) 为准，完整命令参数以 `node "<F>/scripts/fact-check.mjs" <surface|audit|gate> --help` 为准。

## 独立核查上下文边界

- **隔离原则**：核查员在`独立核查上下文（Independent Audit Context）`中运行，与写作或分析过程彻底隔离；父流程仅提供四项绝对路径：本 Skill 路径、待核成品路径、权威 `source-index.json` 路径、`fact-audit.json` 输出路径。
- **续检复用**：同项目返修续检优先复用原独立核查子代理（对照上次成品指纹与读取范围）；原代理不可恢复或参与过写作时，新建独立核查子代理并移交既有 `fact-audit.json`。每次成品或来源台账变更后，均须重跑 `surface`、刷新脚手架指纹并回读受影响段落与原件。

## 四步核查与交付门禁流程

### 步骤 1：核验来源台账与可读来源

1. 运行 `node "<F>/scripts/fact-check.mjs" ledger validate <source-index.json>` 确认台账有效，并核读全部非 `unread`/`excluded` 来源（原件、`核查底稿（audit_companion）`、`normalized_table`、`normalized_corpus` 与 `verified_analysis` 结构化产物）。
2. 若遇到尚未提取的 PDF/Office 二进制来源，运行 `ledger extract <source-index.json> --stamp` 抽取文本层；面对无文本层的扫描件、纯图 PDF 或图片图表中的数字，须执行多模态逐页核读并手工补录为 `audit_companion`，或按实况在台账中登记`未读盲区（Blind Spot）`。
3. 确认台账内 `blind_spots[]` 已完整涵盖全部局部/抽样/未读/排除缺口；`fact-audit/2.0.0` 通过 `source_index.index_sha256` 直接锚定台账，`gate` 直接校验台账盲区完备性，无需在核查报告中重复抄录。

### 步骤 2：生成极简数字`预扫结果（Pre-scan Result）`（`fact-surface/2.0.0`）

```bash
node "<F>/scripts/fact-check.mjs" surface <成品> \
  --source-index <source-index.json> --out <工作目录>/surface.json
```

预扫核心输出：
- `artifact.sha256`：成品的标准原始字节 SHA-256（与全库下游工具口径一致）。
- `surface_sha256`：当前预扫快照规范指纹，用于锁定核查结论对应的成品与台账版本。
- `counts`（`numbers_scanned` / `unmatched_in_sources`）与 `unmatched_in_sources[]`（`{ id, surface, line, unit, context }`）：仅包含在合法可读来源与 `verified_analysis` 经对称归一后仍未出现过的阿拉伯`孤儿数字（Orphan Number）`（省略 `--source-index` 时输出 `numbers[]` 供快速自检）。

精确比对与防噪规则：
- **阿拉伯数字精确边界**：捕获带符号负数（`-12%`、`−3.5`）、CJK 紧邻数字（`样本120人`、`1.2万`）、千分位数字（`1,200.5`）、并列年份（`2024,2025`）、区间端点（`2020-2025`）与标准量级后缀（`%`/`％`、`千`/`万`/`亿`、独立 `k`/`K`/`w`/`W`）；自动跳过字母数字标识（如 `B2B`、`5G`、`Q3`、`P07`、`v2`、`GPT-4`、`COVID-19`、`ISO-9001`）与四位数以外的纯结构噪声。
- **UTF-16 精准结构屏蔽与锚标清洗**：按 UTF-16 安全偏移屏蔽 Markdown YAML frontmatter、多行代码块、行内代码、HTML 注释、链接/图片路径、自动链接、ATX 标题序号与列表序号（兼容 Emoji 代理对）；扫描文本来源与 `audit_companion` 建池时自动屏蔽独立锚标记行 `=== PAGE n ===` 与 `=== DOCUMENT ===`，防止页码遮掩虚构小数字。
- **对称归一与通用技术键过滤**：合法数字池自动排除 `unverified_summary`、`unread`、`excluded` 来源（跨项目 `verified_analysis` 递归验证上游真实血统），遍历结构化 JSON 时按通用技术键后缀（`*_id`、`*_ids`、`*_sha256`、`*_hash`、`*_md5`、`*_sha1`、`*_checksum`、`*_digest`、`*_at`、`*_version`、`*_path`、`*_file`）与最小通用键集过滤并直接读取物化标量。对**全部合法可读来源**（普通文本、`audit_companion`、规范表/语料与 `verified_analysis`）对称执行量级、百分数与有界舍入等价归一（如 `0.654 ↔ 65%` / `65.4%`、`12000 ↔ 1.2万`、`1.5亿 ↔ 150,000,000`），同时严格区分正负号（`+12%` 与 `-12%` 永不匹配）并拦阻整数漂移（`120` 与 `121` 不匹配）。

**整段逐句语义回源要求**：预扫专注确定性阿拉伯数字差分；纯中文数词与成数（如「八成」「三倍」）、原话引述、强度副词、省略分母或限定条件、主体/时间/单位错配、夸大样本规模、选择性引用隐去反例，必须通过**对成品每一段含事实主张的正文逐句回读对应来源原文**完成核对，并将全部真实语义漂移与口径遗漏登记为 `findings[]` 一等条目（即使句中数字在来源中字面匹配）。

### 步骤 3：初始化脚手架并填写`事实核查报告（Fact Audit）`（`fact-audit/2.0.0`）

1. **运行 `audit init` 生成绑定指纹的脚手架**：

```bash
node "<F>/scripts/fact-check.mjs" audit init <成品> \
  --source-index <source-index.json> \
  --surface <工作目录>/surface.json \
  --out <工作目录>/fact-audit.json \
  --checker <独立核查子代理标识>
```

`audit init` 先核验三方文件存在、`surface_sha256` 未篡改、`artifact.sha256` 与 `source_index.index_sha256` 一致，随后原子写入相对路径、三处精确 SHA-256、`findings: []` 以及按 `surface.unmatched_in_sources[]` 逐条预置的 `orphan_notes[]` 槽位（初始 `category: null`，填报完成前不会误过校验）。

2. **按双轨分离结构完成填报**：所有 `unmatched_in_sources[]` 条目必须以显式 `surface_id` 在 `orphan_notes[]` ∪ `findings[]` 中**严格 1:1 对账**（缺漏、重复、未知 `surface_id` 或字面不一致均直接阻断）：
   - **`orphan_notes[]`（`孤儿交待（Orphan Accounting）`——非错误孤儿轻量归类）**：
     - `category: "derived"`：提供 `check` 结构化算式由脚本自动复算验真；可选附合法 `evidence` 与 `note`。
     - `category: "planned"`：方案规划设定值，必填非空 `note` 说明来源或假设依据。
     - `category: "non_factual"`：非事实序号或示意值，必填非空 `note` 说明非事实归因。
   - **`findings[]`（`核查发现（Finding）`——真实事实偏差与人工保留边界）**：干净成稿保持 `[]`；检出真实事实偏差、语义扭曲或将孤儿升级为错误（附对应 `surface_id`）时追加条目，填写 `kind`（`drifting` | `miscalc` | `mismatch` | `unsourced` | `weakened` | `strengthened`）、`finding`、`evidence`（可选）与 `verdict`（`pending` | `confirmed` | `accepted_with_caveat` | `no_source`）：
     - `confirmed` 必填非空 `note` 给出明确修改动作；
     - `accepted_with_caveat` 须经真人明确拍板，填写 `decided_by: "human"` 与非空 `note` 说明接受边界理由；
     - 凡引用 `evidence.source_id`，必须指向台账内已登记且非 `unread`/`excluded`/`unverified_summary` 的合法可读来源。

3. **衍生算式确定性复算（`check`）**：
   - 仅需提供 `{ op, numerator?, denominator?, values?, reported }` 或安全公式 `{ formula, reported }`，由内置零 `eval` 解析器直接求值并与 `reported` 比对，严禁传入自定义 `tolerance`（触发 `derived_tolerance_forbidden`）。
   - `op` 支持 `ratio` | `pct` | `growth` | `diff` | `sum` | `product`；`formula` 支持数字、百分号、四则运算、括号与右结合幂运算 `^`（可直接复算 CAGR `(end / start) ^ (1 / n) - 1` 与复利 `base * (1 + 12%) ^ 3`，拒绝非有限或复数结果）。
   - `op` 与 `formula` 统一至无量纲数学值尺度（`pct`/`growth` 下无 `%` 裸数字按百分点解析）。精确运算（`sum`/`diff`/`product`）使用浮点微容差；非精确运算（`ratio`/`pct`/`growth`/`formula`）联合校验**真半 ULP 舍入**（`|computed - target| <= 0.5 * 10^(-d)`，合法放行如 `74/1000 = 7.4%` 报 `"7%"` 等 `< 10` 整数舍入，仍拒反向舍入 `"8%"`）与**前导位下限**（`|computed| >= 10^(-d)`，阻断 `0.5 → 1`、`0.5% → 1%` 等亚单位失真）。
   - `orphan_notes[]`（`category: "derived"`）算式不符直接报 `derived_mismatch` 硬错；`findings[]`（`kind: "miscalc"`、`verdict: "confirmed"`）校验公式合法性而不因成稿错误值本身阻断草稿 `audit`，便于退回作者修稿。

### 步骤 4：双终态校验、返修与交付`门禁（Gate）`

```bash
# 终态 1（检出事实问题交回作者返修）：校验报告结构与算式合法，允许保留 confirmed / no_source
node "<F>/scripts/fact-check.mjs" audit <fact-audit.json> [--surface <surface.json>]

# 终态 2（返修复核清零终审放行）：audit 与 gate 均须返回退出码 0
node "<F>/scripts/fact-check.mjs" gate <fact-audit.json> [--surface <surface.json>]
```

- **终态 1（发现真实错误，交回作者返修）**：存在真实 `confirmed` 或 `no_source` 项时，如实写清 `finding` 与 `note` 改稿指引，确认 `audit` 返回退出码 `0` 后交回作者修稿；作者改稿后重跑 `surface`、更新脚手架并重入续检。
- **终态 2（终审放行，交付硬门禁）**：`gate` 连带全量校验 `source-index/4.0.0`（含 `audit_layer.artifacts[]` 实存/路径/非空/指纹与跨层盲区完备性）并强制执行四重确定性门禁（见 [ADR-0001](../docs/adr/0001-unified-source-index-and-isolated-four-gate-audit.md) 与 [ADR-0004](../docs/adr/0004-thin-core-source-index-v4-and-fact-audit-v2.md)）：
  1. **三方指纹强绑定**：核验 `artifact.sha256`（原始字节）、重算并核对 `surface.json` 的规范哈希 `surface_sha256`，确认 `surface.artifact.sha256`、`surface.source_index.index_sha256` 与已盖章 `source-index.json`（含盲区与关联产物）完全一致。
  2. **显式 `surface_id` 1:1 对账**：`unmatched_in_sources[]` 中每一条均在 `orphan_notes[]` 或 `findings[]` 中以唯一匹配 `surface_id` 交待完毕，且 `planned`/`non_factual` 附非空说明。
  3. **零 `eval` 确定性复算**：全部衍生算式无自定义 `tolerance`，`orphan_notes[]` 中所有 `derived` 项精确通过半 ULP 与前导位下限验真。
  4. **血统禁入与零未解发现**：拦截引用不存在、`unread`/`excluded` 或 `unverified_summary` 的证据条目；阻断全部 `pending`、`confirmed`（`confirmed_unresolved`）与 `no_source`（`no_source_unresolved`），仅放行真人裁定（`decided_by: "human"` 且附非空 `note`）的 `accepted_with_caveat`。
