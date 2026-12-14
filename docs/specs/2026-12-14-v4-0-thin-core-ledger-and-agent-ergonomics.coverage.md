# 覆盖表：`2026-12-14-v4-0-thin-core-ledger-and-agent-ergonomics.md`

规格的每一节都要有负责它的票。改动规格时同步更新本表；规格覆盖校验脚本会拿它与规格正文对账，缺一节即报错退出。

| 规格节 | 负责的票 |
|---|---|
| A. `source-index/4.0.0` Thin Core, Open `meta`, Generic `Attached Artifact` Integrity & Legacy Retirement | #01, #02, #06, #07 |
| B. Slim Numeric `surface` Pre-scan & Symmetric Normalization | #04 |
| C. `fact-audit/2.0.0` Clean Separation, `audit init` Scaffolding & Fixed Derived Calculator | #05 |
| D. Relocated `audit_companion` Extraction (`ledger extract`) | #03 |
| E. Slim `ledger` CLI & Canonical JSON Input | #02 |
| F. Cross-Skill Coordination & Hygiene | #01, #06, #07, #08, #09 |
| A. `source-index/4.0.0` Thin Core Schema, Open `meta` & Generic `Attached Artifact` Integrity | #01, #02 |
| B. Slim Pre-scan (`surface`) — Precise Arabic-Number Diff & Symmetric Normalization | #04 |
| D. Relocate `audit_companion` Extraction into `planners-fact-check` (`ledger extract`) | #03 |
| E. Slim `ledger` CLI Surface & Canonical JSON Input | #02 |
| F. Cross-Skill Coordination Boundaries | #01, #06, #07, #08, #09 |
| G. Docs, Prompt & Evals Sync (Applying `writing-for-agents` Discipline) | #09 |

## 不在实现范围

- 模板自带章节（Problem Statement / Solution / User Stories / Implementation Decisions / Testing Decisions / Out of Scope / Further Notes）由各票验收标准与 #09 跨库总验承接，不单独挂票。
- `planners-bypage` 侧退役旧抽取脚本并切换调用 `ledger extract` / `fact-audit/2.0.0` 由 `planners-bypage` v2.0 规格与票组承接；`planners-proposal` 侧文档更新由 `planners-proposal` v2.0 规格与票组承接（本票组负责提供 `ledger extract` 与 `fact-audit/2.0.0` 并协调共享原语、两箱及 `planners-board` 入库适配）。
