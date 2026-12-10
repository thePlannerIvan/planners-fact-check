---
name: planners-fact-check
description: 管理来源台账（Source Index）并执行独立上下文事实核查与交付门禁。用于登记来源等级与未读盲区、导入可继承的分析结果，或核查成稿数字、引用与算式。
---

# Planners Fact Check

> 来源：阿祖不看 TVC · [demyth.info](https://demyth.info) · `Lawyif@163.com`。保留 Skill 的来源识别；最终客户交付物的署名按项目约定处理。

术语见 [GLOSSARY.md](GLOSSARY.md)。本模块是全产线统一的证据与事实核查底座，通过统一 CLI（`scripts/fact-check.mjs`）分别服务上游维护`来源台账（Source Index）`与独立核查员执行回源审计及交付`门禁（Gate）`。

## 目标与判据（OKR）

- **目标（Objective）**：用权威`来源台账（Source Index）`锁定材料可信等级、阅读边界与`可继承的分析结果（verified_analysis）`承接关系，并在`独立核查上下文（Independent Audit Context）`下拦截事实漂移、`孤儿数字（Orphan Number）`、算式失真与来源越界。
- **可观察判据（Key Results）**：
  - `来源台账（Source Index）`（`source-index/3.0.0`，只读兼容 `2.1.0`）明确区分文件级`来源标识（source_id）`、血统式三值`来源等级（Provenance）`（`source` / `verified_derived` / `unverified_summary`）、`已读范围（read_scope）`与`未读缺口（gap_scope）`，经确定性校验并完成指纹盖章。
  - `可继承的分析结果（verified_analysis）`显式衔接上游可读来源，按最差兜底守住血统上限（混入 `unverified_summary` 绝不洗白，严禁包含 `unread`/`excluded`）且跨多层递归保留全部上游`未读盲区（Blind Spot）`。
  - `事实核查报告（Fact Audit）`由不携带作者推理或预期答案的独立核查上下文产出：检出真实事实错误时如实退回作者返修，定稿放行前全部孤儿数字、衍生算式、整段语义口径与未读盲区均闭合过审。

## 工具（Tools）

`<F>` 为本 Skill 根目录；唯一主入口为 `node "<F>/scripts/fact-check.mjs"`，完整子命令与参数以 `--help` 为权威：

| 命令 | 用途与输入 | 调用时机（Seam） | 结果消费 |
|---|---|---|---|
| `node "<F>/scripts/fact-check.mjs" ledger <subcommand> <source-index.json>` | 建账、单条/批量登记、记录盲区、导入分析箱 `verified_analysis`、盖章与校验台账 | 分支 A：上游采集、分析箱交付或维护来源台账时 | 确认退出码 `0` 与有效 `index_sha256`；按 `errors` 补齐缺失项 |
| `node "<F>/scripts/fact-check.mjs" surface <成品> --source-index <source-index.json> --out <surface.json>` | 扫描成品数字、中文成数、原话与强度词，比对合法可读来源与 `verified_analysis` 生成`预扫结果（Pre-scan Result）` | 分支 B：独立核查开始前或改稿续检时 | 将 `surface.json` 与指纹写入 `fact-audit.json`，逐条交待全部`孤儿数字（Orphan Number）` |
| `node "<F>/scripts/fact-check.mjs" audit <fact-audit.json> [--surface <surface.json>]` | 草稿态核查校验：校验 `fact-audit/1.1.0` 结构、连带校验来源台账与复算 `derived` 算式（允许输出待修项） | 分支 B：首轮/返修轮产出核查报告或复核定稿前 | 退出码 `0` 确认报告格式与算式合规；将 `confirmed` / `no_source` 交回作者返修 |
| `node "<F>/scripts/fact-check.mjs" gate <fact-audit.json> [--surface <surface.json>]` | 交付`门禁（Gate）`：连带校验来源台账、指纹绑定、孤儿数字全交待、算式复算与零未解错误 | 分支 B：作者修稿完成、终审放行前 | 退出码 `0` 方可放行；按 `errors` 逐项返修直至清零 |

## 执行路线（Playbook）

### 入口分流与中途重入（Mid-stream resumption）

- **仅维护来源台账（上游分析箱、提案或逐页代理）** → 走下方分支 A 并先读 [来源台账规程](references/source-ledger.md)。
- **执行独立事实核查与交付门禁（独立核查子代理）** → 走下方分支 B 并先读 [独立核查与门禁规程](references/fact-audit.md)。
- **改稿后中途续检** → 优先复用原独立核查子代理（对照上次成品指纹与读取范围）；若原代理不可恢复或参与过写作，新建独立核查子代理并移交既有 `fact-audit.json`，重走分支 B。

### 分支 A：来源台账登记与 `verified_analysis` 交接

1. **建账与登记**：按 [来源台账规程](references/source-ledger.md) 通过 `fact-check.mjs ledger` 登记全部来源，显式分离已读范围与未读缺口；二进制材料优先抽取可读的`核查底稿（audit_companion）`。
2. **导入分析结果并盖章校验**：承接 `planners-quali-box` / `planners-quanti-box` 成果时调用 `ledger import-analysis`，随后运行 `fact-check.mjs ledger validate <source-index.json> --strict-files --stamp`。
   - **完成判据**：`ledger validate --strict-files --stamp` 退出码为 `0`（`valid: true`）且生成规范 `index_sha256`。

### 分支 B：独立上下文事实核查与交付门禁

1. **隔离派单与可读核验**：父流程仅向独立核查子代理移交四项输入（本 Skill 路径、成品绝对路径、`source-index.json` 绝对路径、`fact-audit.json` 输出路径），不传递作者推理或预期答案；核查员先校验台账并读全所有可读来源原文。
   - **完成判据**：`ledger validate` 通过，全部非 `unread`/`excluded` 来源原文（或对应伴生底稿 / `verified_analysis` 产物）已核读，未读盲区已核对完整。
2. **生成预扫结果并整段逐句语义回源**：运行 `fact-check.mjs surface <成品> --source-index <source-index.json> --out <surface.json>` 获取 `unmatched_in_sources[]`；随后**对成品每一段含事实主张的正文逐句回读对应来源原文**，专项排查预扫无法发现的语义漂移（省略分母或限定条件、主体/时间/单位错配、夸大样本或受访者数量、选择性引用而隐去反例）。
   - **完成判据**：`surface.json` 已基于当前成品与最新盖章台账生成；全部 `unmatched_in_sources[]` 均有明确归类，且成品每一段含事实主张的正文均已完成逐句回源核对，所有语义扭曲与口径遗漏均已登记为一等 `suspects[]` 条目（即使表面数字在来源中字面匹配）。
3. **编写核查报告并按双终态收口**：按 [独立核查与门禁规程](references/fact-audit.md) 与 [contracts/fact-audit.schema.json](contracts/fact-audit.schema.json) 写出 `fact-audit.json`（完整抄录台账盲区、交待全部孤儿数字、为 `derived` 摊开 `check` 算式），按本次实查结果进入对应终态：
   - **完成判据 · 终态 1（首轮/返修轮检出事实问题，交回作者返修）**：存在真实 `confirmed` 或 `no_source` 项时，如实落盘 `fact-audit.json` 与改稿指引（严禁为过门禁而降级掩盖错误），运行 `fact-check.mjs audit <fact-audit.json>` 返回退出码 `0`，交回作者修稿后重入续检。
   - **完成判据 · 终态 2（复核清零，终审放行）**：作者完成修稿（或真人明确裁定 `accepted_with_caveat` 并写明边界）且重跑最新 `surface` 复核后，运行 `fact-check.mjs audit <fact-audit.json>` 与 `fact-check.mjs gate <fact-audit.json>` 均返回退出码 `0`（零 `pending`/`confirmed`/`no_source`，孤儿数字、衍生算式与未读盲区全部闭合）。

## 按需调用

| 当前分支 / 场景 | 参考资料 |
|---|---|
| 建账、登记来源等级、分离已读与缺口、导入 `verified_analysis` 与盲区补全 | 读 [references/source-ledger.md](references/source-ledger.md) |
| 独立核查派单、预扫边界、整段语义回源、编写 `fact-audit.json` 与 `audit`/`gate` 细则 | 读 [references/fact-audit.md](references/fact-audit.md) |
| 术语边界与禁用同义词 | 查 [GLOSSARY.md](GLOSSARY.md) |

## 模块维护（仅修改本 Skill 时）

- 模块职责、外部接缝与工程不变量见 [references/architecture.md](references/architecture.md)。
- 修改本模块脚本或契约后，运行全量回归：`node evals/run.mjs`。
