# Planners Fact Check

跨产线统一的证据管理与独立事实核查底座：维护`来源台账（Source Index）`与`核查底稿（audit_companion）`，承接`可继承的分析结果（verified_analysis）`，并在独立核查上下文下生成`预扫结果（Pre-scan Result）`、`事实核查报告（Fact Audit）`并执行交付`门禁（Gate）`。

## Language

**来源台账（Source Index）**:
记录当次分析或成稿所依赖全部材料路径、`来源等级（Provenance）`、`已读范围（read_scope）`、`未读缺口（gap_scope）`与`可继承的分析结果（verified_analysis）`交接关系的唯一权威证据清单。
_Avoid_: 资料目录、引用清单、核查底稿、数据表

**核查底稿（audit_companion）**:
从 PDF 或 Office 原件抽取生成的纯文本伴生稿，供预扫与独立事实核查按页码或位置精确回源比对。
_Avoid_: 来源台账、事实核查报告、账本、原件替代品

**预扫结果（Pre-scan Result）**:
对待核成稿与来源全文执行确定性扫描后产出的结构化待核清单，汇总待核数字、`孤儿数字（Orphan Number）`与算式线索供独立复核消费。
_Avoid_: 审阅面、视觉造型语法、事实核查报告

**事实核查报告（Fact Audit）**:
独立核查上下文完成逐条回源比对后落盘的结构化核查记录，作为交付`门禁（Gate）`的直接校验输入。
_Avoid_: 来源台账、核查底稿、预扫结果、账本

**来源标识（source_id）**:
`来源台账（Source Index）`中分配给单个原始文件、数据集或`可继承的分析结果（verified_analysis）`包的全局唯一文件级标识，限定跨工具安全字符集，与定性语料记录级标识严格分离。
_Avoid_: `record_id`、`evidence_id`、行号、文件路径

**来源等级（Provenance）**:
表征材料证据血统与可引用上限的三值受控枚举（`source-index/3.0.0`），限定为 `source`（用户或调研直接提供的原始输入资料）、`verified_derived`（经分析箱确定性门禁核验并显式挂链回上游原始 `source_id` 的加工产物，仅配对 `audit_layer.mode: "verified_analysis"`）与 `unverified_summary`（无原件支撑的摘要或笔记，仅作检索线索、严禁作为结论证据）。旧版 `source-index/2.1.0` 四级枚举（`primary`/`secondary`/`press`/`summary`）仅作只读兼容并映射提示。
_Avoid_: 用文件哈希替代可信度、`computation_trace`、`primary`、`secondary`、`press`、`summary`、`derived`、`unverified`

**已读范围（read_scope）**:
单个来源在本次工作中实际完成核读或纳入分析的明确区间（如页码、工作表、抽样比例或时间段），仅记录已覆盖部分。
_Avoid_: `gap_scope`、未读盲区、笼统的 `scope`

**未读缺口（gap_scope）**:
因局部读取、抽样、排除、未读或介质限制而未能核验的明确盲区区间，与`已读范围（read_scope）`严格分离并在后续核查中完整保留。
_Avoid_: `read_scope`、已读范围、笼统的 `scope`

**未读盲区（Blind Spot）**:
因材料未读、局部覆盖、排除或介质无法读取而可能导致结论失真的正式缺口记录，明确记载缺口范围、原因与潜在影响并跨阶段完整透传。
_Avoid_: 口头免责、普通局限备注

**可继承的分析结果（verified_analysis）**:
`来源台账（Source Index）`中的结构化交接条目，表征由定性或定量分析箱经确定性校验产出的分析结果与证据集合；它显式绑定上游原始 `source_id`，按最差兜底签发 `verified_derived` 或 `unverified_summary`（绝不混源洗白，严禁包含 `unread`/`excluded` 上游）并跨多层递归继承全部`未读盲区（Blind Spot）`，供下游提案与逐页核查无缝接力。
_Avoid_: 无原件摘要（`unverified_summary`）、普通二手报告、孤立中间稿

**孤儿数字（Orphan Number）**:
成品文本中出现、但在已登记合法可读来源（排除 `unverified_summary`、`unread`、`excluded`）与`可继承的分析结果（verified_analysis）`中一次都未出现过的数值表达（含带正负号的阿拉伯数字与中文复合数字/成数）；它不是自动判错标记，而是要求核查员在交付前逐条给出算式或归类的强制待交待项。
_Avoid_: 自动判错数字

**独立核查上下文（Independent Audit Context）**:
与写作或分析过程完全隔离的独立复核语境；核查方不携带作者推理过程、预期答案或「应该没问题」的暗示，仅凭待核成品与权威`来源台账（Source Index）`完成回源审计。
_Avoid_: 作者自检、带意图复核、仅靠目录切分防造假

**门禁（Gate）**:
成品进入下一阶段或最终交付前执行的确定性阻断检查，校验`来源台账（Source Index）`合法性、`预扫结果（Pre-scan Result）`绑定、`孤儿数字（Orphan Number）`交待、衍生算式一致性与未解错误状态，未通过即停止放行。
_Avoid_: 守卫、建议检查、软警告
