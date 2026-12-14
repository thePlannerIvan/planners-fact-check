# Planners Fact Check

跨产线统一的证据管理与独立事实核查底座：维护薄内核`来源台账（Source Index）`、`关联产物（Attached Artifact）`完整性与`核查底稿（audit_companion）`文本层抽取，承接`可继承的分析结果（verified_analysis）`，并在`独立核查上下文（Independent Audit Context）`下产出`预扫结果（Pre-scan Result）`、`事实核查报告（Fact Audit）`与交付`门禁（Gate）`。

## Language

**来源台账（Source Index）**:
记录当次分析或成稿所依赖全部材料的路径、`来源等级（Provenance）`、`已读范围（read_scope）`、`未读缺口（gap_scope）`、`关联产物（Attached Artifact）`与`可继承的分析结果（verified_analysis）`交接关系的薄内核权威证据清单，并预留开放扩展元信息供上游按需附挂业务属性。
_Avoid_: 资料目录、来源索引、源索引、引用清单、核查底稿、数据表、账本

**核查底稿（audit_companion）**:
由本底座从二进制文档文本层抽取生成（或经人工多模态核读补录）的纯文本伴生稿，专供数字预扫与独立事实核查按页码或位置精确回源比对；无文本层的扫描页与图片图表数字由多模态核读补录或记为`未读盲区（Blind Spot）`。
_Avoid_: 来源台账、事实核查报告、审计底账、账本、原件替代品

**关联产物（Attached Artifact）**:
附挂于单条来源条目之下、由本底座统一执行实存性、路径边界、可选非空约束与内容指纹完整性核验的派生或佐证文件；具体业务角色语义（如上游分析箱的修复溯源三件套）由对应消费方各自拥有与约束，不写入底座内核。
_Avoid_: 底座内置业务特判、绕过指纹校验的旁路附件

**预扫结果（Pre-scan Result）**:
对待核成稿与合法可读来源全文及`可继承的分析结果（verified_analysis）`执行确定性阿拉伯数字比对（含对称量级与舍入归一）后产出的结构化差异清单，仅汇总待交待的`孤儿数字（Orphan Number）`，不执行强度词、引号或中文习惯用语的启发式猜测。
_Avoid_: 审阅面、视觉造型语法、事实核查报告、自然语言全自动判错

**事实核查报告（Fact Audit）**:
`独立核查上下文（Independent Audit Context）`完成逐段回源比对后落盘的结构化核查记录，将真实事实偏差与人工保留边界的`核查发现（Finding）`和无害`孤儿数字（Orphan Number）`的`孤儿交待（Orphan Accounting）`清晰分离，并经内容指纹直接锚定待核成稿、`预扫结果（Pre-scan Result）`与`来源台账（Source Index）`。
_Avoid_: 来源台账、核查底稿、预扫结果、账本、混装错误与无害孤儿的单一疑点表

**核查发现（Finding）**:
`事实核查报告（Fact Audit）`中登记的真实事实偏差、语义漂移、证据缺失或经人工明确确认的保留边界条目，携带明确缺陷类别、回源依据与最终裁定。
_Avoid_: 混入无害孤儿数字、模糊疑点清单

**孤儿交待（Orphan Accounting）**:
`事实核查报告（Fact Audit）`中针对非错误`孤儿数字（Orphan Number）`的轻量归类条目，按衍生计算、规划设定或非事实编号如实说明来历，无需强行套用错误类别。
_Avoid_: 强行归类为错误项、跳过孤儿数字核对

**来源标识（source_id）**:
`来源台账（Source Index）`中分配给单个原始文件、数据集或`可继承的分析结果（verified_analysis）`包的全局唯一文件级标识，与记录级标识严格分离。
_Avoid_: `record_id`、`evidence_id`、行号、文件路径

**来源等级（Provenance）**:
表征材料证据血统与可引用上限的三值受控分类——`source`（用户或调研直接提供的原始输入资料）、`verified_derived`（经分析箱确定性`门禁（Gate）`核验并显式挂链回上游原始来源的加工结果）与 `unverified_summary`（无原件支撑的压缩摘要或笔记，仅作检索线索、绝不充当结论证据）。
_Avoid_: 用文件哈希替代可信度、`computation_trace`、`primary`、`secondary`、`press`、`summary`、`derived`、`unverified`

**已读范围（read_scope）**:
单个来源在本次工作中实际完成核读或纳入分析的明确区间，仅记录已覆盖部分。
_Avoid_: `gap_scope`、未读盲区、笼统的 `scope`

**未读缺口（gap_scope）**:
因局部读取、抽样、排除、未读或介质限制而未能核验的明确盲区区间，与`已读范围（read_scope）`严格分离并在后续核查中完整保留。
_Avoid_: `read_scope`、已读范围、笼统的 `scope`

**未读盲区（Blind Spot）**:
因材料未读、局部覆盖、排除或介质无法读取而可能导致结论失真的正式缺口记录，明确记载缺口范围、原因与潜在影响并在`来源台账（Source Index）`中跨阶段完整透传。
_Avoid_: 口头免责、普通局限备注、下游重复手抄副本

**可继承的分析结果（verified_analysis）**:
`来源台账（Source Index）`中的结构化交接条目，表征由定性或定量分析箱经确定性`门禁（Gate）`核验产出的分析结果与证据集合；它显式绑定可读上游原始来源，按最差上游血统兜底定级（绝不混源洗白或吸纳未读/排除来源）并跨多层递归继承全部`未读盲区（Blind Spot）`，供下游提案与逐页核查无缝接力。
_Avoid_: 无原件摘要（`unverified_summary`）、旧四级枚举（`primary`/`secondary`/`press`/`summary`）、普通二手报告、孤立中间稿

**孤儿数字（Orphan Number）**:
成品文本中出现、但在已登记合法可读来源与`可继承的分析结果（verified_analysis）`中经对称量级与舍入归一后仍未出现过的阿拉伯数值表达；它不是自动判错标记，而是要求核查员在交付前逐条写入`孤儿交待（Orphan Accounting）`或升级为`核查发现（Finding）`的强制待核项。
_Avoid_: 自动判错数字

**独立核查上下文（Independent Audit Context）**:
与写作或分析过程完全隔离的独立复核语境；核查方不携带作者推理过程、预期答案或自我辩护暗示，仅凭待核成品与权威`来源台账（Source Index）`完成逐段语义与数字回源审计。
_Avoid_: 作者自检、带意图复核、仅靠目录切分防造假

**门禁（Gate）**:
成品进入下一阶段或最终交付前执行的确定性阻断检查，联合校验`来源台账（Source Index）`及其`关联产物（Attached Artifact）`完整性、`预扫结果（Pre-scan Result）`内容指纹绑定、全部`孤儿数字（Orphan Number）`显式交待、衍生算式确定性复算、上游盲区完备性及零未解`核查发现（Finding）`，未通过即停止放行。
_Avoid_: 守卫、闸门、护栏、防线、围栏、建议检查、软警告
