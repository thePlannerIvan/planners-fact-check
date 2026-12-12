# 架构：模块边界、外部接缝与工程不变量

> 面向维护与扩展 `planners-fact-check` 的开发者。术语边界见 [GLOSSARY.md](../GLOSSARY.md)。

## 一、全景数据流

```text
原始材料 / 修复溯源产物 / 分析箱产物
  ── fact-check.mjs ledger | scripts/api.mjs runLedger
     (init/register/register-batch/blind-spot/import-analysis/stamp/validate)
  ──> source-index.json (source-index/3.0.0，血统式三值 provenance、read_scope/gap_scope、修复溯源产物摘要与递归 verified_analysis；只读兼容 2.1.0)
                                                                      │
成品 ──> fact-check.mjs surface --source-index ──> surface.json       │
           (预扫结果：raw-byte artifact.sha256 + canonical surface_sha256
            + 跨台账递归血统过滤 + unmatched_in_sources[signed number + compound cjk-number])
                                  │                                   ↓
                                  └──> 独立核查上下文 ──> fact-audit.json (fact-audit/1.1.0)
                                                                           │
                                                                           ↓
                                                 fact-check.mjs audit / gate
                                                 (联合校验 source-index.json、修复溯源产物摘要与四重确定性门禁)
```

## 二、模块职责与内部结构

| 模块 | 职责定位 | 核心归属 | 明确职责范围 |
|---|---|---|---|
| `SKILL.md` / `GLOSSARY.md` | 入口路由与领域词表 | OKR、统一 CLI 表、双分支路由与核心术语契约 | 不堆砌子分支细节或 Schema 字段缓存 |
| `references/source-ledger.md` | 台账分支规程 | `ledger` 命令流、`provenance` 分级、`read_scope`/`gap_scope`、`修复溯源（Repaired Lineage）`与 `verified_analysis` 导入规程 | 上游写台账按需加载，不夹杂核查细则 |
| `references/fact-audit.md` | 核查分支规程 | 独立上下文派单、预扫范围、`fact-audit/1.1.0` 编写与 `gate` 放行判据 | 独立核查子代理按需加载，不解释写作方法 |
| `contracts/source-index.schema.json` | 来源台账契约 | `source-index/3.0.0` 结构定义（血统式三值 `provenance`、安全 `source_id`、`read_scope`/`gap_scope`、`acquisition`、`修复溯源（Repaired Lineage）`与 `verified_analysis`；只读兼容 `2.1.0`/`2.0.0`） | 不解释具体分析方法 |
| `contracts/fact-audit.schema.json` | 事实核查报告契约 | `fact-audit/1.1.0` 字段、`surface` 绑定、必填 `reported`/`recomputed` 的 `check` 算式（无 `tolerance` 后门）与裁定枚举 | 不解释文案润色 |
| `scripts/fact-check.mjs` | 唯一主入口 CLI | 路由 `ledger` / `surface` / `audit` / `gate` 与统一退出码处理 | 不承载业务逻辑 |
| `scripts/api.mjs` | 进程内薄 ESM 编程接口 | 暴露 `FACT_CHECK_API_VERSION`、`runFactCheck`、`runLedger`、`runSurface`、`runAudit`、`runGate`，与 CLI 子进程 100% 语义等价，复用进程内缓存 Schema 与正则 | 不修改 `process.cwd()`，不偏离 CLI 参数与退出码契约 |
| `scripts/lib/cli-args.mjs` | 严格参数解析器 | 显式选项表、未知参数拒收与 `--help` 帮助输出 | 不静默吞参或放行未知选项 |
| `scripts/lib/source-index-core.mjs` | 来源台账核心 | 台账全量校验、`ledger` 全子命令、`修复溯源（Repaired Lineage）`产物原子登记/保留/严格摘要核验、最差兜底血统上限、禁入 `unread`/`excluded` 与跨多层递归盲区继承 | 不做正文核查 |
| `scripts/lib/surface-core.mjs` | 预扫与孤儿数字核心 | UTF-16 精准噪声屏蔽、带负号与三位千分位扫描、跨台账递归 `verified_analysis` 血统核验与结构化数值池、中文复合数字/成数解析及输出自动建目录 | 不做语义裁定 |
| `scripts/lib/audit-core.mjs` | 核查与交付门禁核心 | 联合校验来源台账（`gate` 启用严格文件与修复溯源摘要核验）、重算规范 `surface_sha256`、原始字节哈希核验、孤儿数字交待、拦截 `unverified_summary`/`unread`/`excluded` 证据与交付`门禁（Gate）` | 不替代人工整段回源 |
| `scripts/lib/derived-calc.mjs` | 安全算式复算器 | 零 `eval` 四则表达式解析与六算子有界精度/相对误差上限复算 | 不执行任意代码 |
| `scripts/lib/json-hash.mjs` / `atomic-io.mjs` / `schema-validate.mjs` | 共享基础库 | 规范化 JSON、流式 SHA-256、8KB 二进制探针、临时目录原子重命名锁与非阻塞异步退避写盘、JSON Schema 校验核 | 无业务语义，零外部 npm 依赖 |
| `evals/run.mjs` | 唯一回归总入口 | 串联台账契约、CLI 并发锁、门禁校验、`verified_analysis`、`hardening.test.mjs`、`api-parity.test.mjs`（ESM/CLI 等价）与 `property.test.mjs`（随机性质测试）全量回归 | 不替代人工语义抽查 |

## 三、外部消费接缝

| 协作链路 | 调用方向 | 契约内容 |
|---|---|---|
| 来源建账、修复溯源与更新 | `planners-quali-box` / `planners-quanti-box` / `planners-proposal` / `planners-bypage` → 本模块 | 同盘优先经进程内 `scripts/api.mjs`（未命中时透明回退 `scripts/fact-check.mjs ledger` CLI）原子维护并盖章 `source-index/3.0.0`，原生登记与保留 `normalized_corpus` / `normalized_table` 下的修复脚本、修复日志与清洗工作文件摘要 |
| `可继承的分析结果（verified_analysis）`交接 | `planners-quali-box` / `planners-quanti-box` → `planners-proposal` / `planners-bypage`（经本模块） | 经 `ledger import-analysis` 挂载 `verified_analysis`，按最差兜底签发 `verified_derived`/`unverified_summary` 并跨多层递归继承全部 `blind_spots[]` |
| 独立核查派单 | 上游父流程 → 独立核查子代理 | 仅提供 Skill 路径、成品路径、`source-index.json` 路径、`fact-audit.json` 输出路径 |
| 交付`门禁（Gate）` | `planners-bypage` / `planners-board` / 人工核稿 → 本模块 | `fact-check.mjs gate`（或 `runGate`）返回退出码 `0` 方可放行，强制核验来源台账及修复溯源产物摘要；文档指纹全库统一为标准原始字节 SHA-256 |
| 与审阅底座职责划分 | 本模块 ↔ `planners-review-core` | 本模块负责来源台账、事实核查与交付门禁；`审阅面（Review Surface）`与`网页批注（Artifact Annotation）`归`审阅接缝（Review Seam）` |

## 四、关键工程不变量

1. **联合门禁校验**：`audit` 与 `gate` 仅接受 `fact-audit/1.1.0` 且内部连带执行来源台账完整校验，`gate` 强制校验指纹绑定、中英文孤儿数字交待、衍生算式复算与零未解错误。
2. **大文件与二进制安全**：所有文件哈希均采用流式读取计算；二进制探测仅读取文件头部 8KB；`unread` 与 `excluded` 彻底跳过磁盘读取。
3. **单一标准字节哈希与零外部依赖**：全库纯净 Markdown 与非 Markdown 文件统一使用标准原始字节 SHA-256，与下游入库校验口径一致；全部脚本以纯 Node.js ESM（Node 20+）运行，无第三方 npm 依赖。
