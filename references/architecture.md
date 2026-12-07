# 架构：深模块单入口 CLI、接缝与四条硬护栏

给**维护与改造本模块的人**读。术语边界见 [GLOSSARY.md](../GLOSSARY.md)，核心架构裁决见库顶 `docs/adr/0014-verified-analysis-layer-and-retire-fact-audit-1-0.md`。

## 全景数据流

```text
原始材料 / 分析箱产物
  ── fact-check.mjs ledger (init/register/register-batch/blind-spot/import-analysis/stamp/validate)
  ──> source-index.json (source-index/2.1.0, 含 read_scope/gap_scope 与 verified_analysis)
                                                                      │
成品 ──> fact-check.mjs surface --source-index ──> surface.json       │
           (raw-byte artifact.sha256 + surface_sha256                 │
            + unmatched_in_sources[number + cjk-number])              │
                                  │                                   ↓
                                  └──> 独立核查子代理（干净上下文）──> fact-audit.json (fact-audit/1.1.0)
                                                                           │
                                                                           ↓
                                                 fact-check.mjs audit / gate
                                                 (内嵌调用 validateSourceIndexDoc)
```

## 模块表

| module | 职责 | 拥有什么（唯一真源） | 接口 | 不做什么 |
|---|---|---|---|---|
| `SKILL.md` | 精炼入口与双分支路由 | OKR、统一 CLI 表、独立性边界、按角色渐进披露指针 | 模型入口（60–80 行） | 不堆砌子分支细节或 Schema 缓存 |
| `GLOSSARY.md` | 领域词表 | 10 个核心术语定义与禁用别名 | 跨模块术语契约 | 不存实现细节 |
| `references/source-ledger.md` | 台账分支说明 | `ledger` 子命令流、`provenance` 分级、`read_scope`/`gap_scope` 与 `verified_analysis` 导入规程 | 上游写台账按需加载 | 不夹杂独立核查细则 |
| `references/fact-audit.md` | 核查分支说明 | 独立上下文派单、预扫边界、`fact-audit/1.1.0` 编写与 `gate` 判据 | 独立核查子代理按需加载 | 不解释业务写作方法 |
| `contracts/source-index.schema.json` | 来源台账契约权威 | `source-index/2.1.0`（只读兼容 `2.0.0`）、安全 `source_id`、`read_scope`/`gap_scope`、`origin.url`/`acquisition`、`verified_analysis` | 被 `source-index-core` 校验 | 不解释分析方法 |
| `contracts/fact-audit.schema.json` | 事实核查契约权威 | 严格 `fact-audit/1.1.0`（彻底移除 `1.0.0`）字段、`surface` 绑定、`check` 算式与裁定枚举 | 被 `audit-core` 校验 | 不解释文案润色 |
| `scripts/fact-check.mjs` | 唯一主入口 CLI | 路由 `ledger` / `surface` / `audit` / `gate` 与统一退出码处理 | `node scripts/fact-check.mjs <cmd>` | 不承载业务细节 |
| `scripts/lib/cli-args.mjs` | 严格参数解析器 | 显式 `booleans`/`values`/`multiValues` 表、未知参数拒收、`--flag=value`、`--` 与 `--help` | 被所有子命令共享 | 不静默吞参或放行未知选项 |
| `scripts/lib/source-index-core.mjs` | 来源台账深模块 | `validateSourceIndexDoc()`、`validateSourceIndexFile()`、`ledger` 全子命令、`verified_analysis` 上限与盲区继承、`import-analysis` | 供 `fact-check.mjs` 与 `audit-core` 调用 | 不做正文核查 |
| `scripts/lib/surface-core.mjs` | 预扫与孤儿检测深模块 | Markdown 噪声屏蔽、JSONL 技术字段过滤、`verified_analysis` 结构化数值池与尺度/舍入等价归一、中英文孤儿数字检测 | 供 `fact-check.mjs surface` 调用 | 不做语义裁定 |
| `scripts/lib/audit-core.mjs` | 核查校验与硬门禁深模块 | `fact-audit/1.0.0` 硬拒、内嵌 `validateSourceIndexDoc()`、原始字节哈希核验、中英文孤儿交待与四护栏 `gate` | 供 `fact-check.mjs audit/gate` 调用 | 不替代人工回源读全文 |
| `scripts/lib/derived-calc.mjs` | 安全算式复算器 | 零 `eval` 递归下降解析器与六算子容差复算 | 被 `audit-core` 调用 | 不执行任意代码 |
| `scripts/lib/json-hash.mjs` | 哈希与 IO 探针 | `canonical()`、`sha256FileStream()`（`createReadStream`）、8KB 头部 `looksBinaryHeader()`、标准原始字节 `hashArtifactFile()` | 全模块共用 | 不做历史锚点剥离 |
| `scripts/lib/atomic-io.mjs` | 原子写盘与并发锁 | 同盘目录锁（支持同步/异步 `fn`、死进程 PID 抢占与 nonce 防越权释放）与 `fsync` 原子替换 | 被 `source-index-core` 调用 | 不依赖外部锁服务 |
| `scripts/lib/schema-validate.mjs` | 共享 Schema 校验核 | 唯一 JSON Schema 子集校验实现 | 被两大核心共用 | 不含跨文件语义 |
| `evals/run.mjs` | 唯一回归总入口 | 串联核心门禁、`source-index.mjs`、`source-index-cli.mjs`、`guardrails.mjs` 与 `v3-unified-cli.mjs` | `node evals/run.mjs` | 不代替人工语义抽查 |

## 消费接缝边界

| 缝 | 调用方向 | 契约内容 |
|---|---|---|
| 来源建账与更新 | `planners-quali-box` / `planners-quanti-box` / `planners-proposal` / `planners-bypage` → 本模块 | 调用 `fact-check.mjs ledger` 维护并盖章 `source-index/2.1.0` |
| 已验证分析交接 | `planners-quali-box` / `planners-quanti-box` → `planners-proposal` / `planners-bypage`（经本模块） | 经 `ledger import-analysis` 挂载 `verified_analysis`，自动继承上游 `provenance` 上限与全部 `blind_spots[]` |
| 独立核查派单 | 上游父流程 → 独立核查子代理 | 仅提供 Skill 路径、成品路径、`source-index.json` 路径、`fact-audit.json` 输出路径 |
| 交付硬门禁 | `planners-bypage` / `planners-board` / 人工核稿 → 本模块 | `fact-check.mjs gate` 返回退出码 `0` 方可放行；文档指纹全库统一为标准原始字节 SHA-256 |
| 与审阅内核边界 | 本模块 ↔ `planners-review-core` | 本模块只管台账、核查产物与 `gate` 放行；审阅页面与空间批注归审阅接缝 |

## 关键工程不变量

1. **零降级绕过**：`fact-audit/1.0.0` 在 Schema 与运行时均硬拒（`retired_fact_audit_contract`），`gate` 永远全开四条护栏并连带调用 `validateSourceIndexDoc()`。
2. **大文件与二进制安全**：所有文件哈希均通过 `fs.createReadStream` 流式计算；二进制探测仅通过 `fs.openSync` + `fs.readSync` 读取头部 8KB；`unread` 与 `excluded` 彻底跳过磁盘读取。
3. **单一标准字节哈希**：全库纯净 Markdown 与非 Markdown 文件统一使用标准原始字节 SHA-256，与 `planners-board` 入库校验 100% 一致。
4. **零外部 npm 依赖**：全部脚本纯 Node.js ESM（Node 20+）运行。
