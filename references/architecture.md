# 架构：模块边界、外部接缝与工程不变量

> 面向维护与扩展 `planners-fact-check` 的开发者。术语边界见 [GLOSSARY.md](../GLOSSARY.md)，架构演进决策见 [ADR-0001](../docs/adr/0001-unified-source-index-and-isolated-four-gate-audit.md) 至 [ADR-0004](../docs/adr/0004-thin-core-source-index-v4-and-fact-audit-v2.md)。

## 一、全景数据流

```text
原始材料 / 关联产物 / 分析箱产物
  ── fact-check.mjs ledger | scripts/api.mjs runLedger
     (init / register / remove / blind-spot / extract / import-analysis / validate)
  ──> source-index.json (source-index/4.0.0：薄内核 + 开放 meta + 通用 audit_layer.artifacts[] + 递归 verified_analysis)
                                                                       │
成品 ──> fact-check.mjs surface --source-index ──> surface.json        │
           (fact-surface/2.0.0：raw-byte artifact.sha256 + canonical surface_sha256
            + 对称量级/舍入归一阿拉伯数字差分 + 伴生锚标行屏蔽)         │
                                  │                                    ↓
                                  └──> fact-check.mjs audit init ──> 独立核查上下文 ──> fact-audit.json (fact-audit/2.0.0)
                                       (三方哈希绑定 + 全量 surface_id 槽位)           (findings[] + orphan_notes[])
                                                                                                │
                                                                                                ↓
                                                                              fact-check.mjs audit / gate
                                                                              (连带校验 source-index/4.0.0 与四重确定性门禁)
```

## 二、模块职责与内部结构

| 模块 | 职责定位 | 核心归属 | 明确职责范围 |
|---|---|---|---|
| `SKILL.md` / `GLOSSARY.md` | 入口路由与领域词表 | 精简 OKR、统一 CLI 表、双分支路由与核心术语契约 | 不堆砌 `--help` 参数目录或子分支细则 |
| `references/source-ledger.md` | 台账分支规程 | `source-index/4.0.0`、`meta`、通用 `audit_layer.artifacts[]`、`ledger extract` 文本层与多模态边界、`ledger remove`/`replaces[]` 与 `verified_analysis` | 上游维护台账按需加载 |
| `references/fact-audit.md` | 核查分支规程 | 独立上下文派单、`fact-surface/2.0.0` 边界、`audit init`、`fact-audit/2.0.0` 双轨填报、衍生复算与 `gate` 判据 | 独立核查子代理按需加载 |
| `contracts/source-index.schema.json` | 来源台账契约 | 严格单版本 `source-index/4.0.0`（薄内核顶层、`meta`、三值 `provenance`、`read_scope`/`gap_scope`、通用 `audit_layer.artifacts[]` 与 `verified_analysis`） | 零消费方业务字段硬编码 |
| `contracts/fact-audit.schema.json` | 事实核查报告契约 | 严格单版本 `fact-audit/2.0.0`（`findings[]` 与 `orphan_notes[]` 双轨分离、三方指纹绑定、零 `tolerance` 算式声明） | 零冗余盲区抄录 |
| `scripts/fact-check.mjs` | 唯一主入口 CLI | 路由 `ledger` / `surface` / `audit` / `gate` 与统一退出码处理 | 不承载业务逻辑 |
| `scripts/api.mjs` | 进程内薄 ESM 编程接口 | 暴露 `FACT_CHECK_API_VERSION`、`runFactCheck`、`runLedger`、`runSurface`、`runAudit`、`runGate`，与 CLI 子进程 100% 语义等价 | 不修改 `process.cwd()`，不偏离 CLI 契约 |
| `scripts/lib/cli-args.mjs` | 纯严格参数解析器 | 显式布尔/多值选项表、调用方声明式 `deprecatedFlags`、未知参数拒收与 `--help` 路由 | 零业务域硬编码 |
| `scripts/lib/source-index-core.mjs` | 来源台账薄内核 | `source-index/4.0.0` 全量校验、精简 7 子命令（含规范 `--json`/`--json-stdin`、`remove`、`replaces[]`）、通用 `audit_layer.artifacts[]` 路径/实存/非空/指纹核验、最差兜底血统上限与跨多层盲区递归继承 | 零分析箱专属业务规则 |
| `scripts/lib/extract-core.mjs` | 二进制文本层抽取模块 | 按需惰性探测 `pdftotext`/`pandoc`/`soffice`（零 `npm` 依赖）、受控并发、哈希缓存复用、路径隔离写盘至 `audit-sources/` 与空文本层报错指引 | 仅做文本层加速，扫描件与图表交多模态核读 |
| `scripts/lib/surface-core.mjs` | 极简阿拉伯数字预扫核心 | `fact-surface/2.0.0`、UTF-16 精准 Markdown 噪声屏蔽、防字母数字泄漏边界、伴生锚标行屏蔽、通用技术键后缀过滤与全来源对称量级/舍入归一 | 零自然语言启发式与语义裁定 |
| `scripts/lib/audit-core.mjs` | 核查脚手架与门禁核心 | `audit init` 三方哈希校验与脚手架生成、`fact-audit/2.0.0` 校验、连带执行 `source-index/4.0.0` 全量校验、显式 `surface_id` 1:1 对账与交付`门禁（Gate）` | 不替代人工整段语义回源 |
| `scripts/lib/derived-calc.mjs` | 安全算式确定性复算器 | 零 `eval` 递归下降解析（支持四则、括号、百分号与右结合幂运算 `^`）、统一无量纲百分尺、真半 ULP 舍入 + 前导位下限校验与零自定义 `tolerance` | 不执行任意代码 |
| `scripts/lib/json-hash.mjs` / `atomic-io.mjs` / `schema-validate.mjs` | 共享基础原语 | 规范 JSON、流式 SHA-256、8KB 二进制探针、同盘非阻塞文件锁与原子写盘、纯 JSON Schema 校验核 | 无业务语义，零外部 npm 依赖 |
| `evals/run.mjs` | 唯一回归总入口 | 串联台账契约、CLI 并发锁、门禁、统一 CLI、`extract.test.mjs`、`hardening.test.mjs`（含文档卫生门禁）、`api-parity.test.mjs` 与 `property.test.mjs` | 不替代人工语义抽查 |

## 三、外部消费接缝

| 协作链路 | 调用方向 | 契约内容 |
|---|---|---|
| 来源建账、关联产物与原子替换 | `planners-quali-box` / `planners-quanti-box` / `planners-proposal` / `planners-bypage` → 本模块 | 同盘优先经进程内 `scripts/api.mjs`（或回退 `scripts/fact-check.mjs ledger` CLI）以 `ledger register --json-stdin` 原子维护 `source-index/4.0.0`：消费方元数据入 `meta`，待验文件与非空日志声明于 `audit_layer.artifacts[]`，过时条目用 `replaces[]` 或 `ledger remove` 清理 |
| 二进制核查底稿抽取 | `planners-bypage` / `planners-proposal` / 独立核查 → 本模块 | 调用 `ledger extract` 生成页码/文档锚定的 `audit_companion`；无文本层扫描件与图片图表由多模态核读补录或记为盲区 |
| `可继承的分析结果（verified_analysis）`交接 | `planners-quali-box` / `planners-quanti-box` → `planners-proposal` / `planners-bypage`（经本模块） | 分析箱在验证产物中显式物化指标标量，下游经 `ledger import-analysis` 挂载 `verified_analysis`，按最差兜底继承血统上限并递归继承全部 `blind_spots[]` |
| 独立核查派单与脚手架 | 上游父流程 → 独立核查子代理 | 仅移交 Skill 路径、成品路径、`source-index.json` 路径与 `fact-audit.json` 输出路径；核查员经 `surface` + `audit init` 启动双轨审计 |
| 交付`门禁（Gate）`与下游入库 | `planners-bypage` / `planners-board` / 人工核稿 → 本模块 | 消费 `fact-audit/2.0.0`（检查 `findings[]` 零阻断项）并以 `fact-check.mjs gate`（或 `runGate`）退出码 `0` 为放行条件；文档指纹全库统一为标准原始字节 SHA-256 |
| 与审阅底座职责划分 | 本模块 ↔ `planners-review-core` | 本模块负责来源台账、事实核查与交付门禁；`审阅面（Review Surface）`与`网页批注（Artifact Annotation）`归`审阅接缝（Review Seam）` |

## 四、关键工程不变量

1. **机制与策略分离（Thin Core, Rich Data）**：内核仅守通用台账与证据不变量（`source-index/4.0.0` 顶层字段、通用 `audit_layer.artifacts[]` 路径/实存/非空/指纹核验、通用技术键后缀过滤），消费方元数据入 `meta`，分析箱修复溯源等业务语义由各消费方自持。
2. **严格单版本与联合门禁**：来源台账仅接受 `source-index/4.0.0`，预扫产出 `fact-surface/2.0.0`，核查与门禁仅接受 `fact-audit/2.0.0` 并直接对哈希锚定的 `source-index.json` 执行全量校验（含盲区与关联产物）。
3. **大文件安全、文本层边界与零外部依赖**：全链路使用流式 SHA-256 与 8KB 二进制头部探针，`unread`/`excluded` 跳过读盘；`ledger extract` 按需惰性探测 OS 工具且严守纯文本层边界；全部脚本运行于纯 Node.js 20+ ESM，零第三方 npm 依赖。
