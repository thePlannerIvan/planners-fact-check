# 独立事实核查与交付门禁规程（Branch B：`fact-audit/1.1.0`）

适用于在干净独立上下文中执行回源审计与交付`门禁（Gate）`的核查子代理。完整命令参数以 `node "<F>/scripts/fact-check.mjs" <surface|audit|gate> --help` 为准。

## 独立核查上下文边界

- **隔离原则**：核查员在`独立核查上下文（Independent Audit Context）`中运行，不参与写作或分析过程；父流程仅提供四项输入：本 Skill 路径、待核成品绝对路径、权威 `source-index.json` 绝对路径、`fact-audit.json` 输出路径。
- **续检复用**：同项目返修续检优先复用原核查子代理（对照上次成品指纹与读取范围）；若原代理不可恢复或参与过写作，新建独立核查子代理并移交既有 `fact-audit.json`。每次成品、来源台账或盲区变化后均须重新运行 `surface`、回读受影响段落与来源原文，并用新读取的成品字节重新计算哈希。

## 四步核查与交付门禁流程

### 步骤 1：核验来源台账与可读来源

1. 运行 `node "<F>/scripts/fact-check.mjs" ledger validate <source-index.json>` 确认台账有效，并阅读全部非 `unread`/`excluded` 来源原文（或对应的`核查底稿（audit_companion）`、`normalized_table`、`normalized_corpus` 与 `verified_analysis` 结构化产物）。
2. 若遇到尚未提取的二进制来源（如 PDF / Office），先寻找或安装提取工具（如 `pdftotext`、`pypdf`、`pandoc`）生成可读的`核查底稿（audit_companion）`并记录工具名后更新台账；仅在确已尝试后仍无法提取时，在台账与本次核查的 `blind_spots[]` 如实写明尝试过的工具、缺口范围与影响。
3. 将 `source-index.json` 中的全部 `blind_spots[]` 原样抄入 `fact-audit.json` 的 `blind_spots[]`（保留 `source_id`、`gap_scope`、`reason`、`impact`）。

### 步骤 2：生成`预扫结果（Pre-scan Result）`与检测`孤儿数字（Orphan Number）`

```bash
node "<F>/scripts/fact-check.mjs" surface <成品> \
  --source-index <source-index.json> --out <工作目录>/surface.json
```

预扫产出关键字段：
- `artifact.sha256`：成品的标准原始字节 SHA-256（与全库下游工具口径一致）。
- `surface_sha256`：当前预扫快照指纹，用于将核查结论绑定到当前成品版本。
- `unmatched_in_sources[]`：在合法可读来源与`可继承的分析结果（verified_analysis）`结构化产物中均未出现过的带符号阿拉伯数字（保留前置负号拦截 `+15%` 写反 `-15%`，按标准三位千分位分组不粘连 `2024,2025`）与中文复合数字/成数（如 `八成`、`一成半`、`三亿五千万`、`一万五千`、`百分之八十`、`三倍`）。
  - 合法数字池自动排除 `provenance: "unverified_summary"`（含 2.1.0 只读兼容 `summary`）、`unread`、`excluded` 来源（对跨项目 `verified_analysis` 递归核验上游台账真实血统与未读/排除状态），跳过 JSONL 中的哈希与技术 ID，按 UTF-16 精确偏移屏蔽 Markdown 多行代码块、行内代码、ATX 标题序号与图片/链接目标路径（兼容 Emoji 代理对）。
  - 对 `verified_analysis` 来源自动消费 `analysis-results.json`、`metrics-ledger.json`、`evidence-index.json` 并做小数/百分数、千分位/万亿及 1–2 位舍入等价归一。
  - 四位数事实年份（如 `2024`）默认归类为 `quoted` 须照来源核实，不排除为 `non_factual`。

**预扫能力边界与整段逐句语义核查要求**：预扫仅做字面与数值比对，无法发现「成品省略分母或限定条件」「主体/时间/单位错配」「把一位受访者夸大成多位」「选择性引用而隐去反例」等语义漂移。核查员必须**对成品每一段含事实主张的正文逐句回读对应来源原文**，将所有口径遗漏与语义扭曲登记为一等 `suspects[]` 条目（即使该句中的数字在来源中字面匹配）；不得仅核查 `unmatched_in_sources[]` 即结束本步。

### 步骤 3：编写`事实核查报告（Fact Audit）`（`fact-audit.json`）

遵循 [contracts/fact-audit.schema.json](../contracts/fact-audit.schema.json) 输出 `contract_version: "fact-audit/1.1.0"`：

- **绑定三元组**：
  - `artifact`: `{ path, sha256 }`（标准原始字节哈希）；
  - `surface`: `{ path, sha256, unmatched_count }`（绑定本次 `surface.json`）；
  - `source_index`: `{ path, index_sha256, read_at }`（`index_sha256` 为 `source-index.json` 自身的 `index_sha256` 原值，而非某个来源文件哈希）。
- **逐条交待全部孤儿数字**：`unmatched_in_sources[]` 中每一项（含 `cjk-number`）都必须在 `suspects[]` 有明确对应项（推荐填写 `surface_id` 显式关联），并归入四类之一：
  - `derived`：必须摊开 `check` 结构化算式；
  - `planned`：在 `note` 或 `finding` 写清方案设定出处；
  - `non_factual`：在 `note` 或 `finding` 写清非事实理由；
  - `quoted`：判为 `correct` 时必须附合法可读且非 `unverified_summary`（且非 `unread`/`excluded`）的 `evidence`，否则判 `confirmed` 或 `no_source`。
- **衍生算式结构化摊开**：所有 `class === "derived"` 必须填写 `check`：
  - 使用 `op`（`ratio` | `pct` | `growth` | `diff` | `sum` | `product`）配 `numerator`/`denominator`/`values`，或使用安全四则表达式 `formula`；
  - 必须同时填写可解析的 `reported` 与 `recomputed` 以及 `agrees`（严禁填写自定义 `tolerance`）；内置无 `eval` 解析器对精确运算（`sum`/`diff`/`product`）使用浮点微容差，对非精确运算按成稿末位显示精度半个单位与相对误差上限联合判定。

### 步骤 4：双终态校验、返修与交付`门禁（Gate）`

```bash
# 终态 1（检出事实问题交回作者返修）：允许输出 confirmed / no_source，校验报告本身与算式合规
node "<F>/scripts/fact-check.mjs" audit <fact-audit.json> [--surface <surface.json>]

# 终态 2（返修后复核清零终审放行）：audit 与 gate 均须返回退出码 0
node "<F>/scripts/fact-check.mjs" gate <fact-audit.json> [--surface <surface.json>]
```

- **发现真实错误时的收口（终态 1）**：存在 `confirmed` 或 `no_source` 项时，如实写清 `finding` 与 `note` 改稿指引（严禁为了通过 `gate` 将真实错误降级为 `correct` 或擅自标为 `accepted_with_caveat`），通过 `audit`（退出码 `0`）后即交回作者修稿，待改稿后重跑 `surface` 与续检。
- **终审放行时的门禁（终态 2）**：`gate` 连带全量校验来源台账（`source-index/3.0.0`，只读兼容 `2.1.0`，含严格核验`修复溯源（Repaired Lineage）`脚本、日志与清洗工作文件摘要）并强制执行四重确定性门禁（见 [docs/adr/0001](../docs/adr/0001-unified-source-index-and-isolated-four-gate-audit.md)），任一不通过即返回非零退出码：
1. **成品与预扫规范哈希强绑定**：校验 `artifact.sha256`（原始字节）、重算并比对 `surface.json` 的规范内容哈希 `surface_sha256`（拦截手工删空孤儿清单）、核验 `surface.artifact.sha256`、`surface.source_index.index_sha256` 与最新台账一致，且全部台账盲区已完整抄入 `fact-audit.json`。
2. **孤儿数字全交待**：`unmatched_in_sources[]`（含负号数字与中文复合数字/成数）中无遗漏条目，且 `non_factual`/`planned` 有说明、`quoted/correct` 有合法 `evidence`。
3. **衍生算式零放水脚本复算**：`derived` 缺 `check`、缺可解析 `reported`/`recomputed`、夹带非法 `tolerance`、复算值与 `recomputed` 不符、或 `reported`/`agrees`/`verdict` 矛盾均直接阻断。
4. **血统上限、禁入规则与零未解错误**：禁止引用不存在的 `source_id`、`provenance: "unverified_summary"`（含旧 `summary`）以及 `unread`/`excluded` 来源作证据；拦截全部 `pending`、`confirmed`（`confirmed_unresolved`）与 `no_source`（`no_source_unresolved`）。仅当用户真人明确拍板并记录 `verdict: "accepted_with_caveat"`、`decided_by: "human"` 与非空 `note` 时方可放行。
