---
name: planners-fact-check
description: 管理来源台账（Source Index）并执行独立上下文事实核查与交付门禁。用于登记来源等级与未读盲区、导入可继承的分析结果，或核查成稿数字、引用与算式。
---

# Planners Fact Check

> 来源：阿祖不看 TVC · [demyth.info](https://demyth.info) · `Lawyif@163.com`。保留 Skill 的来源识别；最终客户交付物的署名按项目约定处理。

术语见 [GLOSSARY.md](GLOSSARY.md)。本模块是全产线统一的证据与事实核查底座，通过统一 CLI（`scripts/fact-check.mjs`）分别服务上游维护`来源台账（Source Index）`与独立核查员执行回源审计及交付`门禁（Gate）`。

## 目标与判据（OKR）

- **目标（Objective）**：用权威`来源台账（Source Index）`锁定材料等级、读取边界与`可继承的分析结果（verified_analysis）`承接关系，并在`独立核查上下文（Independent Audit Context）`下拦截事实漂移、`孤儿数字（Orphan Number）`、算式失真与来源越界。
- **可观察判据（Key Results）**：
  - `source-index.json`（`source-index/2.1.0`）：使用安全文件级 `source_id`，显式登记四级 `provenance`（`primary` / `secondary` / `press` / `summary`），严格分离 `coverage.read_scope` 与 `blind_spots[].gap_scope`，运行 `fact-check.mjs ledger validate --strict-files` 返回退出码 `0` 且具备规范 `index_sha256`。
  - `可继承的分析结果（verified_analysis）`交接：显式挂载分析箱结构化产物与上游 `derived_from_sources`，继承后的 `provenance` 不超过上游可信上限，全部上游 `blind_spots[]` 完整保留。
  - `事实核查报告（Fact Audit）`（`fact-audit.json`，遵循 `fact-audit/1.1.0`）：由不携带作者推理或预期答案的独立核查上下文产出，绑定标准原始字节 `artifact.sha256`、`预扫结果（Pre-scan Result）` `surface.sha256` 与 `source_index.index_sha256`，运行 `fact-check.mjs gate` 返回退出码 `0`。

## 工具（Tools）

`<F>` 为本 Skill 根目录；唯一主入口为 `node "<F>/scripts/fact-check.mjs"`，所有子命令参数以 `--help` 为权威：

| 命令 | 用途与输入 | 调用时机（Seam） | 结果消费 |
|---|---|---|---|
| `node "<F>/scripts/fact-check.mjs" ledger <init\|register\|register-batch\|blind-spot\|import-analysis\|stamp\|validate>` | 建账、单条/批量原子登记、记录`未读盲区（Blind Spot）`、导入分析箱 `verified_analysis` 清单、盖章与校验 `source-index/2.1.0` | 上游采集、分析箱交付、补齐来源台账或导入分析结果时 | 确认退出码 `0` 与规范 `index_sha256`；按 `errors` 补齐盲区或来源等级 |
| `node "<F>/scripts/fact-check.mjs" surface <成品> --source-index <source-index.json> --out <surface.json>` | 生成`预扫结果（Pre-scan Result）`：扫描成品数字、中文成数/数字、原话与强度词，排除 `summary`/`unread`/`excluded`，比对合法来源与 `verified_analysis` 产出 `surface_sha256` 与 `unmatched_in_sources[]` | 独立核查开始前或成品改稿续检时 | 将 `surface.json` 路径与 `surface_sha256` 写入 `fact-audit.json`，逐条交待全部`孤儿数字（Orphan Number）` |
| `node "<F>/scripts/fact-check.mjs" audit <fact-audit.json> [--surface <surface.json>]` | 草稿态核查校验：校验 `fact-audit/1.1.0` 结构、连带校验`来源台账（Source Index）`、复算 `derived` 算式（允许输出 `confirmed` 供作者返修） | 核查员产出初版核查结论或返修定位阶段 | 把 `confirmed` 与 `no_source` 交回作者修稿后再续检 |
| `node "<F>/scripts/fact-check.mjs" gate <fact-audit.json> [--surface <surface.json>]` | 交付`门禁（Gate）`：连带校验来源台账合法性，强制预扫指纹绑定、孤儿数字（含中文成数）全交待、`derived` 算式脚本复算与零未解错误 | 定稿交接下游或交付入库前 | 退出码 `0` 方可放行；`accepted_with_caveat` 须由真人裁定并写明边界 |

## 执行路线（Playbook）

### 入口分流与中途重入（Mid-stream resumption）

- **仅维护来源台账（上游分析箱、提案或逐页代理）** → 走下方分支 A 并加载 [来源台账规程](references/source-ledger.md)。
- **执行独立事实核查与交付门禁（独立核查子代理）** → 走下方分支 B 并加载 [独立核查与门禁规程](references/fact-audit.md)。
- **改稿后中途续检** → 优先复用原独立核查子代理（核对上次成品哈希与读取范围）；若原代理不可恢复或参与过写作，新建独立核查子代理并移交既有 `fact-audit.json`，重走分支 B。

### 分支 A：来源台账登记与 `verified_analysis` 交接

1. **建账与登记**：调用 `fact-check.mjs ledger init` 与 `register` / `register-batch` 登记全部来源，显式填写 `provenance`、`role`、`--read-scope` 与独立的 `--gap-scope`；二进制材料先提取可读的`核查底稿（audit_companion）`，`unread` 与 `excluded` 跳过读盘并填写 `--reason` 与 `--impact`。
2. **导入可继承的分析结果并盖章**：承接 `planners-quali-box` / `planners-quanti-box` 成果时调用 `ledger import-analysis`，自动继承上游 `provenance` 上限与全部 `blind_spots[]`。
   - **完成判据**：`fact-check.mjs ledger validate <source-index.json> --strict-files --stamp` 退出码为 `0` 且生成有效 `index_sha256`。

### 分支 B：独立上下文事实核查与交付门禁

1. **隔离派单与可读核验**：父流程仅向独立核查子代理移交四项（本 Skill 路径、成品绝对路径、`source-index.json` 绝对路径、`fact-audit.json` 输出路径），不传递作者推理或预期答案；核查员先校验台账并读全可读来源原文。
2. **生成预扫结果并整段回源**：运行 `fact-check.mjs surface <成品> --source-index <source-index.json> --out <surface.json>` 获取 `surface_sha256` 与 `unmatched_in_sources[]`（含中文成数），再整段回读来源原文排查预扫覆盖不到的口径遗漏与语义扭曲。
3. **编写事实核查报告并过交付门禁**：按 [独立核查与门禁规程](references/fact-audit.md) 写出 `fact-audit.json`（`fact-audit/1.1.0`），先用 `audit` 定位待修项交作者返修，定稿后运行 `fact-check.mjs gate`。
   - **完成判据**：`fact-check.mjs gate <fact-audit.json>` 退出码为 `0`（零 `pending`/`confirmed`/`no_source`，全部孤儿数字与衍生算式均已验真，全部未读盲区已完整抄录）。

## 按需调用

| 当前分支 / 场景 | 参考资料 / 动作 |
|---|---|
| 建账、登记来源等级、`--read-scope`/`--gap-scope`、导入 `verified_analysis` 与盲区补全 | 读 [references/source-ledger.md](references/source-ledger.md) |
| 独立核查派单、解读`预扫结果（Pre-scan Result）`、整段回源、编写 `fact-audit.json` 与过 `gate` 门禁 | 读 [references/fact-audit.md](references/fact-audit.md) |
| 术语边界与禁用同义词 | 查 [GLOSSARY.md](GLOSSARY.md) |
| 模块职责、外部接口边界与工程不变量 | 读 [references/architecture.md](references/architecture.md) |
| 修改本模块后跑全量回归 | 执行 `node evals/run.mjs` |
