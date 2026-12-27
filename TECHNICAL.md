# Fact Check 技术说明

[返回使用指南](README.md)

## 契约与最小统一 CLI 工作流

- 来源台账契约：`contracts/source-index.schema.json`（`source-index/4.0.0`：薄内核顶层 + 开放 `meta` + 血统式三值 `source` / `verified_derived` / `unverified_summary` + 通用 `audit_layer.artifacts[]`）
- 预扫结果契约：`fact-surface/2.0.0`（精确阿拉伯数字差分与全来源对称量级/舍入归一）
- 事实核查报告契约：`contracts/fact-audit.schema.json`（`fact-audit/2.0.0`：`findings[]` 与 `orphan_notes[]` 双轨分离，显式 `surface_id` 对账）

```bash
# 1. 初始化并登记来源台账（所有子命令均支持 --help；复杂结构/批量登记用 --json / --json-stdin）
node scripts/fact-check.mjs ledger init work/source-index.json --source-root ../raw
node scripts/fact-check.mjs ledger register work/source-index.json \
  --id src-report --path report.md --provenance source --stamp

# 可选：为 PDF / Office 二进制来源按需抽取文本层核查底稿（扫描件与图片图表需多模态阅读补录或记为盲区）
node scripts/fact-check.mjs ledger extract work/source-index.json --stamp

# 可选：导入分析箱产出的可继承的分析结果（verified_analysis，最差兜底继承 provenance 上限并递归继承全部盲区）
node scripts/fact-check.mjs ledger import-analysis work/source-index.json \
  --from-analysis ../analysis-run --stamp --strict-files

# 2. 生成极简数字预扫结果（fact-surface/2.0.0）
node scripts/fact-check.mjs surface deliverable.md \
  --source-index work/source-index.json --out work/surface.json

# 3. 生成绑定三方指纹与全部 surface_id 孤儿槽位的 fact-audit/2.0.0 脚手架
node scripts/fact-check.mjs audit init deliverable.md \
  --source-index work/source-index.json --surface work/surface.json \
  --out work/fact-audit.json --checker independent-auditor

# 4. 独立核查员完成逐段回源与填报后，运行草稿校验或交付门禁
node scripts/fact-check.mjs audit work/fact-audit.json --surface work/surface.json
node scripts/fact-check.mjs gate work/fact-audit.json --surface work/surface.json
```

同盘协同模块（如 `planners-quali-box` / `planners-quanti-box`）可直接通过进程内薄 ESM 接口 `scripts/api.mjs` 调用（`runFactCheck` / `runLedger` / `runSurface` / `runAudit` / `runGate`），行为、退出码与输出同 CLI 子进程 100% 等价，消除重复冷启动开销。

## 目录结构

```text
planners-fact-check/
├── SKILL.md                            # 入口与双分支路由
├── GLOSSARY.md                         # 领域词表
├── contracts/
│   ├── source-index.schema.json        # source-index/4.0.0 薄内核契约
│   └── fact-audit.schema.json          # fact-audit/2.0.0 双轨核查契约
├── docs/
│   └── adr/                            # 自包含架构决策记录（0001..0004）
├── references/
│   ├── source-ledger.md                # 分支 A：来源台账、文本层抽取与关联产物规程
│   ├── fact-audit.md                   # 分支 B：独立核查、脚手架与交付门禁规程
│   └── architecture.md                 # 模块职责、外部接缝与工程不变量
├── scripts/
│   ├── fact-check.mjs                  # 唯一主入口 CLI（ledger / surface / audit / gate）
│   ├── api.mjs                         # 进程内薄 ESM 编程接口（与 CLI 100% 语义同构）
│   └── lib/
│       ├── cli-args.mjs                # 纯严格参数解析器（声明式弃用提示 + 未知参数拒收）
│       ├── source-index-core.mjs       # source-index/4.0.0 薄内核、通用关联产物与 verified_analysis 核心
│       ├── extract-core.mjs            # PDF / Office 文本层核查底稿按需抽取核心（零 npm 依赖）
│       ├── surface-core.mjs            # fact-surface/2.0.0 极简阿拉伯数字预扫与对称归一核心
│       ├── audit-core.mjs              # audit init 脚手架、fact-audit/2.0.0 校验与交付门禁核心
│       ├── derived-calc.mjs            # 零 eval 衍生算式复算器（含 ^ 幂运算与半 ULP 校验）
│       ├── json-hash.mjs               # 规范化 JSON、流式 SHA-256 与 8KB 二进制探针
│       ├── atomic-io.mjs               # 同盘文件锁与原子写盘
│       └── schema-validate.mjs         # 纯共享 JSON Schema 校验核
└── evals/
    ├── run.mjs                         # 唯一回归总入口
    ├── source-index.mjs                # 来源台账契约回归
    ├── source-index-cli.mjs            # 来源台账 CLI 与并发锁回归
    ├── guardrails.mjs                  # 门禁校验回归
    ├── v3-unified-cli.mjs              # 统一 CLI 与 verified_analysis 回归
    ├── extract.test.mjs                # 二进制文本层抽取、缓存与边界专项回归
    ├── hardening.test.mjs              # 信任根加固、双轨核查与文档卫生专项回归
    ├── api-parity.test.mjs             # 进程内 ESM 接口与 CLI 子进程等价性回归
    ├── property.test.mjs               # 随机载荷性质测试套件
    └── prop-engine.mjs                 # 零依赖确定性随机种子与最小反例收缩引擎
```

## 回归测试

```bash
node evals/run.mjs
```

## 兼容入口

已有逐页撰写流程可继续使用 [Bypage](https://github.com/thePlannerIvan/planners-bypage)。

## English Summary

Planners Fact Check pairs a thin-core Source Index manager (`source-index/4.0.0`, lineage provenance `source`/`verified_derived`/`unverified_summary`, open `meta`, generic `audit_layer.artifacts[]` integrity, zero-npm `ledger extract` text-layer extraction, and recursive `verified_analysis` handoffs) with an isolated-context fact auditor and delivery gate (`fact-surface/2.0.0` + `fact-audit/2.0.0`). Before final delivery, it inventories provenance and blind spots, runs a precision Arabic-number pre-scan with symmetric scale and rounding normalization, scaffolds hash-bound reports via `audit init` separating genuine `findings[]` from harmless `orphan_notes[]` with strict `surface_id` reconciliation, deterministically recomputes derived math (including `^` exponentiation) without `eval`, and blocks unresolved errors or invalid source citations.
