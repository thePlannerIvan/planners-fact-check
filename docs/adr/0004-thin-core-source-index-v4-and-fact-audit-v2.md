---
status: accepted
references: ./0001-unified-source-index-and-isolated-four-gate-audit.md, ./0002-lineage-provenance-and-weakest-link-inheritance.md, ./0003-in-process-esm-seam-and-self-contained-primitives.md
---

# Thin Core 证据底座升级：`source-index/4.0.0`、`fact-audit/2.0.0`、极简数字预扫与文本层抽取收口

随着分析箱、提案、逐页与画布多轮联调，证据底座逐渐被局部消费方业务、历史兼容垫片与自然语言启发式拖重：`source-index` 顶层堆叠了 `evidence_role` / `analysis_unit` / `counts` / `conflicts` / `acquisition` / `anchors` 等被动元数据并在内核硬编码分析箱的 `repaired_from` 三角色校验与 `metrics-ledger` 分子分母公式；运行时保留了约 680 行 `2.0.0`/`2.1.0` 映射垫片；预扫塞进了从未被门禁消费的强度词/引号/窗口启发式与高误报的 `CJK_NUM` 中文数词正则，同时 `NUMBER_RE` 漏写负向回顾致使 `B2B`/`5G`/`Q3`/`COVID-19` 漏为孤儿，且 `=== PAGE n ===` 页码污染了合法数字池；`fact-audit/1.1.0` 将无害孤儿数字硬塞进带错误 `kind` 的 `suspects[]` 并迫使 Agent 手抄三处 SHA-256、盲区全文与心算 `recomputed`；而二进制`核查底稿（audit_companion）`抽取却散落在 `planners-bypage` 外部。

因此按 **Thin Core, Rich Data** 与 **Agent-First Ergonomics** 确立六项不可逆架构裁决（协调分析箱、逐页与画布同步升级）：

1. **`source-index/4.0.0` 薄内核、开放 `meta` 与通用`关联产物（Attached Artifact）`完整性**：顶层仅保留通用证据台账不变式（`source_id`、`origin`、`provenance`、`coverage`、`audit_layer` 与开放扩展 `meta`），将所有消费方被动元数据收拢进 `meta`。移除内核中 `repaired_from` 三角色硬编码与 `/repaired_from:/` 鸭子类型探测，代之以单一薄内核不变量：凡来源条目在 `audit_layer.artifacts[]` 声明 `{ path, sha256, non_empty?, role? }`，底座统一校验文件实存、相对路径边界、可选非空约束与 SHA-256 指纹；三角色修复溯源业务语义回归定性/定量分析箱自持。同步从预扫移除 `metrics-ledger` 分子/分母特判与 37 项硬编码 `TECHNICAL_KEYS`（改为通用技术键命名后缀规则，由分析箱显式物化标量值）；以公开的条目移除与声明式替换契约取代未文档化的 `--replace-ids` 私有后门；清扫共享原语中的跨领域污染（`cli-args` 移除 `--scope` 业务分支，`schema-validate` 迁出与本底座无关的 HTML 扫描死代码）。
2. **彻底退役 `source-index/2.0.0` 与 `2.1.0` 运行时兼容**：运行期校验、预扫与 JSON Schema 仅接受 `source-index/4.0.0`，恢复严格 Schema 强约束并清零历史映射垫片；偶发历史台账由 Agent 迁移升级。
3. **精简`预扫结果（Pre-scan Result）`为精准阿拉伯数字差分与对称归一**：彻底删除 `candidates[]`、`STRONG`、`QUOTED`、`PLANNED`/`DERIVED` 窗口、`class_hint` 与 `CJK_NUM` 中文数词正则，将纯中文数词、成语、强度词、引号与语义漂移交回`独立核查上下文（Independent Audit Context）`逐段回源；修复 `NUMBER_RE` 负向回顾漏支与字母数字边界，阻断 `B2B`/`5G`/`Q3`/`P07`/`COVID-19` 假孤儿；将比例与量级/舍入归一对称覆盖全部可读来源（含普通文本与 `audit_companion`，不再仅限 `verified_analysis`），并在建池时屏蔽 `=== PAGE n ===` / `=== DOCUMENT ===` 锚标记行。
4. **`fact-audit/2.0.0` 双轨分离、`audit init` 脚手架与确定性复算器修整**：将核查报告拆分为 `findings[]`（真实事实错误、语义漂移、证据缺失与人工拍板保留边界）和 `orphan_notes[]`（非错误`孤儿数字（Orphan Number）`轻量归类：`derived` / `planned` / `non_factual`，消除强套错误 `kind` 悖论）；移除冗余 `blind_spots[]` 抄录，由 `gate` 直接校验哈希锚定的 `source-index.json`；新增 `audit init` 自动填入三处 SHA-256 并按显式 `surface_id` 预置全部孤儿槽位（取消脆弱模糊匹配）；衍生复算器保留零 `eval` 与禁自定义 `tolerance`，不再强迫 Agent 复述 `recomputed`/`agrees`，修复 `< 10` 整数舍入容差误杀、统一 `op`/`formula` 百分尺并新增幂运算 `^` 支持复合年增率复算。
5. **`核查底稿（audit_companion）`文本层抽取收归本底座**：将二进制文档文本层抽取（`pdftotext -layout`、`pandoc`、`soffice` 回退、并发受限与哈希缓存复用）从 `planners-bypage` 迁移至本底座 `ledger extract`（保持零 `npm` 依赖、按需探测系统工具），明确其定位为文本层加速层；无文本层扫描件与图片图表数字由 Agent 多模态阅读补录为手工 `audit_companion` 或登记为`未读盲区（Blind Spot）`。
6. **精简 `ledger register` 命令行界面与单一规范 JSON 输入**：将高频单条登记收窄至精简平铺参数，复杂结构与批量原子登记统一经 `--json` / `--json-stdin` 接收唯一规范字段命名的对象或数组，退役四方言批量归一化器与冗余子命令入口。

## Considered Options

- **继续在 `planners-fact-check` 内维护 `source-index/2.0.0`–`3.0.0` 多版本垫片与 `repaired_from` / `metrics-ledger` 特判（否决）**：任何新增分析箱或局部字段都要修改公共底座 Schema 与校验代码，持续违反机制与策略分离，并让数百行历史分支削弱 Schema 强约束。
- **在确定性预扫中持续修补中文数词、成语白名单与强度词启发式（否决）**：规则对自然语言成语与语境极度脆弱（如「一成不变」「千万不要」），产生大量噪音；`独立核查上下文（Independent Audit Context）`天然擅长段落级语义与中文数词审阅，代码应只守 100% 确定性的阿拉伯数字差分。
- **维持 `fact-audit/1.1.0` 单一 `suspects[]` 数组并继续要求抄录 `blind_spots[]` 与手填 `recomputed`（否决）**：强迫无害孤儿套用错误 `kind`、重复抄写已由哈希绑定的盲区并要求大模型心算复述结果，徒增机械报错而不提升核查可靠性。
- **将 `prepare-audit-sources` 继续留在 `planners-bypage` 外部（否决）**：`核查底稿（audit_companion）`是 `source-index` 与 `surface` 的原生前置层，留在下游技能迫使 `planners-bypage` 复制台账校验逻辑，且让提案或独立核查流程无法直接复用。

## Consequences

- `planners-fact-check` 回归纯粹的薄内核证据与事实核查底座：零消费方业务硬编码、零历史版本垫片、零 NLP 误报噪音，同时为 Agent 提供脚手架、干净双轨报告与一体化文本层抽取。
- 本次为跨产线协调破坏性升级：需同步更新 `_shared/primitives`、`planners-quali-box` 与 `planners-quanti-box`（输出并消费 `source-index/4.0.0`、显式物化指标标量、`artifacts[]` 与公开替换契约）、`planners-board` 入库校验（适配 `fact-audit/2.0.0`）及 `planners-bypage`（退役独立抽取脚本并改调 `ledger extract`）。
