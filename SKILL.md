---
name: planners-fact-check
description: 管理来源台账（Source Index）并执行独立上下文事实核查与交付门禁。用于登记来源等级与未读盲区、抽取二进制核查底稿、导入可继承的分析结果，或核查成稿数字、引用与算式。
---

# Planners Fact Check

> 来源：阿祖不看 TVC · [demyth.info](https://demyth.info) · `Lawyif@163.com`。保留 Skill 的来源识别；最终客户交付物的署名按项目约定处理。

术语见 [GLOSSARY.md](GLOSSARY.md)。本模块是全产线薄内核证据与事实核查底座，经统一 CLI（`scripts/fact-check.mjs`；同盘 Node 进程内调用见 `scripts/api.mjs`）承接上游`来源台账（Source Index）`维护与独立回源审计。

## 目标与判据（OKR）

- **目标（Objective）**：用薄内核`来源台账（Source Index）`锚定来源血统、阅读边界、`关联产物（Attached Artifact）`完整性与`可继承的分析结果（verified_analysis）`承接关系，并在`独立核查上下文（Independent Audit Context）`下拦阻事实漂移、`孤儿数字（Orphan Number）`、算式失真与越界引用。
- **可观察判据（Key Results）**：
  - `来源台账（Source Index）`仅约束通用证据不变量并预留开放扩展元信息，严格区分三值`来源等级（Provenance）`、`已读范围（read_scope）`与`未读缺口（gap_scope）`，对全部`关联产物（Attached Artifact）`执行统一路径边界、实存性与指纹校验并盖章。
  - `可继承的分析结果（verified_analysis）`显式衔接可读上游来源，按最差兜底锁定血统上限并跨多层递归透传全部`未读盲区（Blind Spot）`。
  - `事实核查报告（Fact Audit）`在`独立核查上下文（Independent Audit Context）`下产出，将真实偏差的`核查发现（Finding）`与无害`孤儿数字（Orphan Number）`的`孤儿交待（Orphan Accounting）`清晰分离：发现真实错误时如实退回返修，交付`门禁（Gate）`放行前全部`孤儿数字（Orphan Number）`、衍生算式、整段语义与台账`未读盲区（Blind Spot）`均闭合过审。

## 工具（Tools）

`<F>` 为本 Skill 根目录；完整子命令与参数以 `node "<F>/scripts/fact-check.mjs" <cmd> --help` 为准：

| 命令 | 用途与输入 | 调用时机（Seam） | 结果消费 |
|---|---|---|---|
| `node "<F>/scripts/fact-check.mjs" ledger <init\|register\|remove\|blind-spot\|extract\|import-analysis\|validate>` | 建账、单条平铺或 `--json`/`--json-stdin` 规范原子登记、移除条目、记盲区、按需抽取文本层`核查底稿（audit_companion）`、导入 `verified_analysis` 与校验盖章 | 分支 A：上游建账、抽取底稿、导入分析或维护台账 | 确认退出码 `0` 与有效 `index_sha256`；按 `errors` 补齐缺项 |
| `node "<F>/scripts/fact-check.mjs" surface <成品> --source-index <index> --out <surface.json>` | 精确阿拉伯数字预扫与对称量级/舍入归一，产出 `fact-surface/2.0.0` 与规范 `surface_sha256` | 分支 B：独立核查开检或改稿续检前 | 将 `surface.json` 交给 `audit init`，逐条处理 `unmatched_in_sources[]` |
| `node "<F>/scripts/fact-check.mjs" audit init <成品> --source-index <index> --surface <surface> --out <audit>` | 核验三方哈希一致并生成 `fact-audit/2.0.0` 脚手架（自动填齐三处 SHA-256 与全量 `surface_id` 孤儿槽位） | 分支 B：首轮或续检开写核查报告前 | 直接在生成的 `fact-audit.json` 上分类 `orphan_notes[]` 并追加 `findings[]` |
| `node "<F>/scripts/fact-check.mjs" <audit\|gate> <fact-audit.json>` | `audit` 校验草稿格式与算式（允许输出待修 `findings[]`）；`gate` 连带校验 `source-index/4.0.0`、显式 `surface_id` 1:1 对账、零 `eval` 复算与零未解发现 | 分支 B：退回返修前跑 `audit`；终审放行前跑 `gate` | `audit` 退出码 `0` 交回作者修稿；`gate` 退出码 `0` 方可放行 |

## 执行路线（Playbook）

### 入口分流与续检

- **维护来源台账、抽取底稿或导入分析结果** → 读 [references/source-ledger.md](references/source-ledger.md) 并走分支 A。
- **执行独立事实核查与交付门禁** → 读 [references/fact-audit.md](references/fact-audit.md) 并走分支 B。
- **改稿后中途续检** → 优先复用原独立核查子代理并对照新旧指纹；原代理不可恢复时新建独立核查子代理并移交既有 `fact-audit.json`，重走分支 B。

### 分支 A：来源台账维护、底稿抽取与分析交接

1. **建账、登记与文本层抽取**：用 `ledger init` 与 `ledger register`（高频单文件用平铺参数，含 `audit_layer`/`artifacts[]`/`meta`/`replaces[]` 或批量原子写入用 `--json`/`--json-stdin`）登记全部来源；过时条目用 `ledger remove` 或 `replaces[]` 清理。PDF/Office 二进制原件先运行 `ledger extract` 抽取文本层`核查底稿（audit_companion）`；扫描件、纯图 PDF 与图片图表数字经多模态逐页核读后手工补录为 `audit_companion` 或登记为`未读盲区（Blind Spot）`。
2. **导入分析与盖章校验**：承接分析箱成果时调用 `ledger import-analysis`，随后运行 `ledger validate <source-index.json> --strict-files --stamp`。
   - **完成判据**：`ledger validate --strict-files --stamp` 退出码 `0`（`valid: true`）且写出规范 `index_sha256`。

### 分支 B：独立上下文事实核查与交付门禁

1. **隔离派单与全源核读**：父流程仅向独立核查子代理提供四项绝对路径（本 Skill 目录、待核成品、`source-index.json`、`fact-audit.json` 输出路径）；核查员先验证台账并核读全部可读来源（原件、`audit_companion`、规范表/语料与 `verified_analysis` 产物）。
   - **完成判据**：`ledger validate` 退出码 `0`，全部非 `unread`/`excluded` 来源已核读且台账盲区已核清。
2. **预扫、脚手架初始化与整段语义回源**：运行 `surface` 产出 `surface.json`，再运行 `audit init` 生成绑定三方指纹与全量 `surface_id` 槽位的 `fact-audit.json`；随后**对成品每一段含事实主张的正文逐句回读对应来源原文**（覆盖纯中文数词、原话引述、限定条件、主体/时间/单位与样本口径），将一切真实事实偏差与语义扭曲记入 `findings[]`，将无害孤儿归入 `orphan_notes[]`（`derived` 填 `check` 算式，`planned`/`non_factual` 填 `note`）。
   - **完成判据**：全部 `unmatched_in_sources[]` 已按显式 `surface_id` 1:1 归入 `orphan_notes[]` 或 `findings[]`，且成品每一段含事实主张的正文均已完成逐句回源核对。
3. **双终态校验收口**：
   - **终态 1（检出事实问题，交回作者返修）**：如实保留 `confirmed`/`no_source` 与修改指引，运行 `audit <fact-audit.json>` 返回退出码 `0` 后交回作者修稿并重入续检。
   - **终态 2（返修清零，终审放行）**：作者修稿完毕（或真人裁定 `accepted_with_caveat` 附 `decided_by: "human"` 与理由）并重跑 `surface` 复核后，运行 `audit` 与 `gate` 均返回退出码 `0`。

## 按需参考与维护

- 来源台账规范、规范 JSON 注册、文本层抽取与 `verified_analysis` 导入 → [references/source-ledger.md](references/source-ledger.md)
- 独立核查派单、预扫边界、`fact-audit/2.0.0` 填报与复算门禁 → [references/fact-audit.md](references/fact-audit.md)
- 术语定义与禁用别名 → [GLOSSARY.md](GLOSSARY.md)；架构接缝与全量回归（`node evals/run.mjs`）→ [references/architecture.md](references/architecture.md)
- **可选网页批注**　普通阅读无需安装。仅在用户要求批注 HTML 时，在 `planners-annotate` 目录运行 `node scripts/annotate.mjs --entry <产物.html> --json`，按该 Skill 指引打开副本。缺失时提示 `npx skills add thePlannerIvan/planners-annotate` 和 `npx skills add thePlannerIvan/planners-review-core`。批注只作复核线索。回到原证据独立核查，保留来源、核查底稿和审批记录，不凭批注改写事实或放行。
