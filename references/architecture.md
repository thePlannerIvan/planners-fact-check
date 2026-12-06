# 架构：module、缝、四条轻护栏

给**改它的人**读。

## 目的与全景

```text
来源材料 ──source-index.mjs (init/register/blind-spot/stamp)──> source-index.json (2.1.0)
                                                                     │
成品 ──> enumerate-surface.mjs --source-index ──> surface.json       │
            (surface_sha256 + unmatched_in_sources)                  │
                                  │                                  ↓
                                  └──> 独立核查子代理（干净上下文）──> fact-audit.json (1.1.0)
                                                                          │
                                                                          ↓
                                                       validate-fact-audit.mjs --gate
```

本模块把原 `planners-source-index` 与 `planners-fact-check` 合为 `00-system/planners-fact-check` 单一深模块：统一管理「来源登记与覆盖盲区」和「事实核查与四条轻确定性护栏」。

**防造假独立性原则**：独立性来自运行时启动不带作者推理、预期答案或暗示的独立子代理上下文，而非把来源台账与核查器拆在两个不同目录。

## 模块表

| module | 它是什么 | 拥有什么（唯一主人） | 接口 | 不做什么 |
|---|---|---|---|---|
| `SKILL.md` | 触发面与工作流 | 台账写入规范、独立核查派单/续检纪律、四条护栏执行顺序 | 模型入口 | 不复述 Schema 字段清单 |
| `contracts/source-index.schema.json` | 来源台账契约**权威** | `source-index/2.1.0`（兼容 `2.0.0`）字段、枚举、`provenance` 与盲区约束 | 被校验器与写入 CLI 读取 | 不解释业务分析方法 |
| `contracts/fact-audit.schema.json` | 事实核查契约**权威** | `fact-audit/1.1.0`（兼容 `1.0.0` 过渡）字段、`surface` 绑定、`check` 算式与裁定枚举 | 被校验器读；被上游引用 | 不解释怎么写文案 |
| `scripts/lib/schema-validate.mjs` | 共享 Schema 校验核 | 唯一的 `validateSchema()` 实现（`const`/`enum`/`integer`/`minimum`/`additionalProperties`） | 被两大校验器共用 | 不做跨文件语义逻辑 |
| `scripts/lib/json-hash.mjs` | 规范化哈希助手 | `canonical()`、`sha256`、`computeIndexSha256()` | 被 CLI / 枚举器 / 校验器共用 | 无状态工具 |
| `scripts/lib/derived-calc.mjs` | 安全算式复算器 | 零 `eval` 递归下降解析器、`ratio|pct|growth|diff|sum|product` 复算与容差比较 | 被 `validate-fact-audit` 调用 | 不执行任意 JS 语句 |
| `scripts/source-index.mjs` | 唯一台账写入 CLI | `init` / `register` / `blind-spot` / `stamp` / `validate`；禁写非法 `provenance`、`unread` 跳读盘 | CLI 入口 | 不做正文事实核查 |
| `scripts/validate-source-index.mjs` | 来源台账校验器 | Schema 校验 + 原文件/派生层哈希、覆盖闸门、盲区交叉、`provenance`、`index_sha256` | CLI + `validateSourceIndexDoc()` | 不静默修改原文件 |
| `scripts/enumerate-surface.mjs` | 预扫枚举器（护栏 1+2） | 提取数字（含 ±24 窗口 `CJK_NUM`）/原话/强度词、生成 `surface_sha256`、`--source-index` 抓 `unmatched_in_sources` | CLI `<成品> [--source-index] [--out] [--text]` | 不做语义裁定 |
| `scripts/validate-fact-audit.mjs` | 核查校验与交付门（护栏 1–4） | 绑定成品/预扫/台账哈希、孤儿数字强制交待、衍生算式复算、`--gate` 硬拦 `confirmed`/`no_source`/`summary` | CLI `<audit.json> [--gate] [--surface] [--strict] [--text]` | 不替代独立语义回源 |
| `evals/run.mjs` | 回归总入口 | 串联 `fact-check` 基线、`evals/source-index.mjs`（24 项来源回归）、`evals/source-index-cli.mjs` 与 `evals/guardrails.mjs` | `node evals/run.mjs` | 不代替人工抽查语义漂移 |
| `GOTCHAS.md` | 候选经验 | 现象／原因／行为修正／证据／状态 | 人读 | 不存过程日志 |

## 缝与消费边界

| 缝 | 谁交给谁 | 内容 |
|---|---|---|
| 来源写入接口 | `quali` / `quanti` / `proposal` / `bypage` / `video-manager` → 本模块 | 调用 `scripts/source-index.mjs` 写入并 `--stamp` `source-index/2.1.0` |
| 核查输入 | 调用方 → 独立核查子代理 | 仅提供：本 Skill 路径、成品绝对路径、`source-index.json` 绝对路径、输出路径 |
| 核查输出 | 独立核查子代理 → 调用方 / `planners-board` | 通过 `--gate` 的 `fact-audit.json`（`fact-audit/1.1.0`，过渡期兼容 `1.0.0`） |
| 与 claim 审计边界 | `planners-quali-box` `claim-ledger` ↔ 本模块 | claim 审计问“解释是否成立”；事实核查问“展示出的数字/引文/口径是否属实” |
| 与审阅内核边界 | 本模块 ↔ `planners-review-core` | 本模块只管台账、核查产物与 `--gate` 放行；页面呈现与批注流转归审阅面 |

## 四条轻确定性护栏的定位（与语义复核分工）

1. **护栏 1（预扫绑定）**：防止核查跳过 `enumerate-surface` 或用旧版清单冒充当前稿。
2. **护栏 2（孤儿数字强制交待）**：用千分位归一词法比对抓出在所有可读来源全文里零次出现的数字，强迫核查员在 `suspects[]` 显式写明是 `derived`/`planned`/`non_factual` 还是 `confirmed`，消灭漏看；不复活千行跨文件重正则对齐引擎，避免高误报。
3. **护栏 3（脚本复算 `derived`）**：只信安全递归下降解析器与确定性公式结果，不轻信模型口头自称 `agrees: true`。
4. **护栏 4（真 `--gate` 与来源上限）**：把 `--gate` 从“只告警”变为真交付阻断——缺失 `index_sha256`、不存在的 `evidence.source_id`、把 `provenance: "summary"` 当证据、或残留 `confirmed` / `no_source` 均返回非零退出码。

**枚举器永远指不到的东西**（删分母、丢失限定条件、选择性引用）仍由独立上下文核查员整段回读来源原文兜底。

## 兼容过渡说明

`fact-audit/1.0.0` 仍可在未带 `--strict` 时作过渡兼容（输出 `legacy_fact_audit_contract` 警告，保留 `1.0.0` 校验行为），供 `planners-bypage` 等上游在迁移票（#11）完成前平稳运行；新核查一律产出 `fact-audit/1.1.0`。

## 退役与合并记录

- 吸收原 `00-system/planners-source-index` 契约、校验器与全部 24 条回归至本模块（原独立目录待上游迁移完成后统一归档）。
- 消除原 `validate-source-index.mjs` 与 `validate-fact-audit.mjs` 两份重复的 `validateNode()` 实现，收敛为单一 `scripts/lib/schema-validate.mjs`。
