# Planners Fact Check

跨产线统一的证据管理与独立事实核查底座：维护`来源台账（Source Index）`、`修复溯源（Repaired Lineage）`与`核查底稿（audit_companion）`，承接`可继承的分析结果（verified_analysis）`，并在`独立核查上下文（Independent Audit Context）`下生成`预扫结果（Pre-scan Result）`、`事实核查报告（Fact Audit）`与交付`门禁（Gate）`。

## Language

**来源台账（Source Index）**:
记录当次分析或成稿所依赖全部材料的路径、`来源等级（Provenance）`、`已读范围（read_scope）`、`未读缺口（gap_scope）`、`修复溯源（Repaired Lineage）`与`可继承的分析结果（verified_analysis）`交接关系的唯一权威证据清单。
_Avoid_: 资料目录、来源索引、源索引、引用清单、核查底稿、数据表、账本

**核查底稿（audit_companion）**:
从 PDF 或 Office 原件抽取生成的纯文本伴生稿，供预扫与独立事实核查按页码或位置精确回源比对。
_Avoid_: 来源台账、事实核查报告、审计底账、账本、原件替代品

**预扫结果（Pre-scan Result）**:
对待核成稿与合法可读来源全文执行确定性扫描后产出的结构化待核清单，汇总待核数字、`孤儿数字（Orphan Number）`与算式线索供独立复核消费。
_Avoid_: 审阅面、视觉造型语法、事实核查报告

**事实核查报告（Fact Audit）**:
`独立核查上下文（Independent Audit Context）`完成逐条回源比对后落盘的结构化核查记录，作为交付`门禁（Gate）`的直接校验输入。
_Avoid_: 来源台账、核查底稿、预扫结果、账本

**来源标识（source_id）**:
`来源台账（Source Index）`中分配给单个原始文件、数据集或`可继承的分析结果（verified_analysis）`包的全局唯一文件级标识，与记录级标识严格分离。
_Avoid_: `record_id`、`evidence_id`、行号、文件路径

**来源等级（Provenance）**:
表征材料证据血统与可引用上限的三值受控分类——`source`（用户或调研直接提供的原始输入资料）、`verified_derived`（经分析箱确定性`门禁（Gate）`核验并显式挂链回上游原始来源的加工结果）与 `unverified_summary`（无原件支撑的压缩摘要或笔记，仅作检索线索、绝不充当结论证据）。
_Avoid_: 用文件哈希替代可信度、`computation_trace`、`primary`、`secondary`、`press`、`summary`、`derived`、`unverified`

**修复溯源（Repaired Lineage）**:
对存在编码破损、表头重复、错列或脏行拼接的原始文件执行可复现清洗后，在`来源台账（Source Index）`中保持未改动原件为原始血统真源，并以旁路修复日志与清洗脚本摘要闭环挂链可还原加工关系的血统登记机制，不另设第四级`来源等级（Provenance）`。
_Avoid_: 把清洗中间稿当作原始输入、将脏原件标为排除、手工原地改原件、绕过台账接口私改产物记录

**已读范围（read_scope）**:
单个来源在本次工作中实际完成核读或纳入分析的明确区间，仅记录已覆盖部分。
_Avoid_: `gap_scope`、未读盲区、笼统的 `scope`

**未读缺口（gap_scope）**:
因局部读取、抽样、排除、未读或介质限制而未能核验的明确盲区区间，与`已读范围（read_scope）`严格分离并在后续核查中完整保留。
_Avoid_: `read_scope`、已读范围、笼统的 `scope`

**未读盲区（Blind Spot）**:
因材料未读、局部覆盖、排除或介质无法读取而可能导致结论失真的正式缺口记录，明确记载缺口范围、原因与潜在影响并跨阶段完整透传。
_Avoid_: 口头免责、普通局限备注

**可继承的分析结果（verified_analysis）**:
`来源台账（Source Index）`中的结构化交接条目，表征由定性或定量分析箱经确定性`门禁（Gate）`核验产出的分析结果与证据集合；它显式绑定可读上游原始来源，按最差上游血统兜底定级（绝不混源洗白或吸纳未读/排除来源）并跨多层递归继承全部`未读盲区（Blind Spot）`，供下游提案与逐页核查无缝接力。
_Avoid_: 无原件摘要（`unverified_summary`）、旧四级枚举（`primary`/`secondary`/`press`/`summary`）、普通二手报告、孤立中间稿

**孤儿数字（Orphan Number）**:
成品文本中出现、但在已登记合法可读来源与`可继承的分析结果（verified_analysis）`中一次都未出现过的数值表达；它不是自动判错标记，而是要求核查员在交付前逐条给出算式或归类的强制待交待项。
_Avoid_: 自动判错数字

**独立核查上下文（Independent Audit Context）**:
与写作或分析过程完全隔离的独立复核语境；核查方不携带作者推理过程、预期答案或自我辩护暗示，仅凭待核成品与权威`来源台账（Source Index）`完成回源审计。
_Avoid_: 作者自检、带意图复核、仅靠目录切分防造假

**门禁（Gate）**:
成品进入下一阶段或最终交付前执行的确定性阻断检查，校验`来源台账（Source Index）`与`修复溯源（Repaired Lineage）`产物合法性、`预扫结果（Pre-scan Result）`内容指纹绑定、`孤儿数字（Orphan Number）`交待、衍生算式精度一致性及零未解错误状态，未通过即停止放行。
_Avoid_: 守卫、闸门、护栏、防线、围栏、建议检查、软警告
