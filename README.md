# Planners Fact Check

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-2563eb)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org)

**写完报告、提案或文章准备交付前，用干净的独立上下文当“冷眼质检员”逐条回查原始资料：有没有漏记未读盲区？有没有把二手摘要当一手实锤？有没有算错百分比、写偏时间或编出资料里不存在的数字？**

> 作者：阿祖不看 TVC（小红书同名）· [demyth.info](https://demyth.info) · [Lawyif@163.com](mailto:Lawyif@163.com)

---

<p align="center">
  <a href="https://demyth.info/skills/#planners-fact-check" title="在 Planner's Desk 展厅查看完整说明与安装">
    <img src="https://demyth.info/skills/media/planners-fact-check-preview-v1.webp" alt="Planners Fact Check 产品交互演示：独立核查，专抓数字漂移" width="100%" />
  </a>
</p>

<p align="center">
  <em>独立核查，专抓数字漂移：对照一手来源台账 · 只报可疑项 · <a href="https://demyth.info/skills/#planners-fact-check">在 Planner's Desk 展厅查看完整说明与安装 ↗</a></em>
</p>

## 一句话看懂：它帮你做什么

让写稿的同一个 AI 自己“顺手检查一下数字对不对”，几乎一定会放水——因为它会用自己刚才编出来的推理逻辑去附和自己。

**Planners Fact Check** 用“权威来源台账 + 独立核查上下文 + 确定性复算门禁”把关最后一道交付门槛：

```text
你的原始资料 / 可继承的分析结果（verified_analysis） + 写好的成品稿件（报告 / PPT 文案 / 长文）
  → 1. 登记来源台账：分离已读范围与未读缺口，标清来源等级，承接分析箱 verified_analysis 并继承未读盲区
  → 2. 生成预扫结果：排除二次摘要与格式噪声，把原始资料里搜不到的中英文“孤儿数字”统统揪出来
  → 3. 独立核查员回源对质：不带作者脑补推理，逐条摊开分子分母与原话语境核对，产出事实核查报告
  → 4. 交付门禁拦错：连带校验来源台账与修复溯源产物，发现未修确认错误、无来源数字或引用二次摘要立即阻断放行
```

- **不自欺欺人**：核查必须在干净独立的上下文完成，不让写稿时的预设结论污染判断。
- **不信口头算式**：所有同比、占比、差值等推算数值均交由内置无 `eval` 算式解析器复算验真。

---

## 什么时候选我 vs 选别的 Skill

| 你的当下需求 | 用哪个 Skill | 分工 |
| --- | --- | --- |
| 写好了报告/提案/PPT 文案，对照原始资料查数字、引用、时间、口径是否写偏或算错 | **本 Skill (`planners-fact-check`)** | 专注来源台账、孤儿数字排查、算式复算与独立回源核查 |
| 要检查文章错别字、标点、病句，并把修改建议标到编辑器里逐条点选 | [`editor`](https://github.com/thePlannerIvan/editor) | `editor` 负责中文三层校对与行内修订；事实核查以原始材料对照为准 |
| 还没写稿，手里有一批原始数据或访谈评论想先做分析 | [`planners-quanti-box`](https://github.com/thePlannerIvan/planners-quanti-box) / [`planners-quali-box`](https://github.com/thePlannerIvan/planners-quali-box) | 分别负责定量与定性分析，交付后以 `verified_analysis` 接入本底座供下游承接 |
| 要把商业提案逐页展开并完成审阅后交给画图工作台 | [`planners-bypage`](https://github.com/thePlannerIvan/planners-bypage) | 逐页展开正文，并在交接前调用本工具做独立全面事实审计 |

---

## 30 秒上手与安装

### 方式一：通用 Agent 平台（Claude Code / Codex / Antigravity / Cursor，零插件即用）

**安装提示词（直接发给你的 Agent）**：

```text
请帮我安装 planners-fact-check Skill：使用 npx skills add 安装 https://github.com/thePlannerIvan/planners-fact-check。
```

或自己手动在终端运行（需 Node.js 20+，零第三方包依赖）：

```bash
npx skills add https://github.com/thePlannerIvan/planners-fact-check --skill planners-fact-check -y
```

### 方式二：DSH（DeepSeek Harness 桌面端）用户

如果你使用 DeepSeek Harness（DSH），可以通过一键安装器 [Planners Form](https://github.com/thePlannerIvan/planners-form) 在设置页勾选安装（或在安装 `planners-proposal` / `planners-bypage` / `planners-quali-box` / `planners-quanti-box` / `planners-board` 时一并装好）；本 Skill 纯在对话与终端运行，不依赖侧栏插件，非 DSH 环境功能完全一致。

### 装完怎么对 AI 开口？（直接复制）

```text
用 $planners-fact-check 对照 raw/ 目录里的原始研报，核查一下 deliverable.md 里的全部数字、占比、时间线和引用出处，列出算错、无来源或断章取义的地方。
```

---

<details>
<summary>开发者说明：统一 CLI、契约细节、目录结构与测试（普通用户可忽略）</summary>

### 契约与最小统一 CLI 工作流

- 来源台账契约：`contracts/source-index.schema.json`（`source-index/3.0.0`，血统式三值 `source` / `verified_derived` / `unverified_summary`，只读兼容 `2.1.0` / `2.0.0`）
- 事实核查报告契约：`contracts/fact-audit.schema.json`（`fact-audit/1.1.0`）

```bash
# 1. 初始化并登记来源台账（所有子命令均支持 --help）
node scripts/fact-check.mjs ledger init work/source-index.json --source-root ../raw
node scripts/fact-check.mjs ledger register work/source-index.json \
  --id src-report --path report.md --kind document --role "主调研报告" --provenance source --stamp

# 可选：导入分析箱产出的可继承的分析结果（verified_analysis，按最差兜底签发 verified_derived / unverified_summary 并递归继承全部盲区）
node scripts/fact-check.mjs ledger import-analysis work/source-index.json \
  --from-analysis ../analysis-run --stamp --strict-files

# 2. 生成预扫结果（surface.json），捕获未在合法来源出现的孤儿数字（含负号与中文复合数字/成数）
node scripts/fact-check.mjs surface deliverable.md --source-index work/source-index.json --out work/surface.json

# 3. 由独立核查上下文产出事实核查报告 work/fact-audit.json（fact-audit/1.1.0）
node scripts/fact-check.mjs audit work/fact-audit.json --surface work/surface.json

# 4. 交付门禁（连带校验来源台账与修复溯源产物、重算预扫规范哈希、孤儿数字交待、无放水 derived 算式复算与零未解错误）
node scripts/fact-check.mjs gate work/fact-audit.json --surface work/surface.json
```

同盘协同模块（如 `planners-quali-box` / `planners-quanti-box`）也可直接通过进程内薄 ESM 接口 `scripts/api.mjs` 调用（`runFactCheck` / `runLedger` / `runSurface` / `runAudit` / `runGate`），行为、退出码与输出同 CLI 子进程 100% 等价，消除重复冷启动开销。

### 目录结构

```text
planners-fact-check/
├── SKILL.md                            # 入口与双分支路由
├── GLOSSARY.md                         # 领域词表
├── contracts/
│   ├── source-index.schema.json        # source-index/3.0.0 契约（只读兼容 2.1.0 / 2.0.0）
│   └── fact-audit.schema.json          # fact-audit/1.1.0 契约
├── docs/
│   └── adr/                            # 自包含架构决策记录（0001..0003）
├── references/
│   ├── source-ledger.md                # 分支 A：来源台账与修复溯源规程
│   ├── fact-audit.md                   # 分支 B：独立核查与交付门禁规程
│   └── architecture.md                 # 模块职责、外部接缝与工程不变量
├── scripts/
│   ├── fact-check.mjs                  # 唯一主入口 CLI（ledger / surface / audit / gate）
│   ├── api.mjs                         # 进程内薄 ESM 编程接口（与 CLI 100% 语义同构）
│   └── lib/
│       ├── cli-args.mjs                # 严格参数解析器（显式布尔表 + 未知参数拒收）
│       ├── source-index-core.mjs       # 来源台账、修复溯源、盲区与 verified_analysis 核心
│       ├── surface-core.mjs            # 预扫结果、噪声屏蔽与跨台账结构化数值池核心
│       ├── audit-core.mjs              # 核查校验与交付门禁核心
│       ├── derived-calc.mjs            # 无 eval 衍生算式复算器
│       ├── json-hash.mjs               # 规范化 JSON、流式 SHA-256 与 8KB 二进制探针
│       ├── atomic-io.mjs               # 同盘文件锁与原子写盘
│       └── schema-validate.mjs         # 共享 JSON Schema 校验核
└── evals/
    ├── run.mjs                         # 唯一回归总入口
    ├── source-index.mjs                # 来源台账契约回归
    ├── source-index-cli.mjs            # 来源台账 CLI 与并发锁回归
    ├── guardrails.mjs                  # 门禁校验回归
    ├── v3-unified-cli.mjs              # 统一 CLI 与 verified_analysis 回归
    ├── hardening.test.mjs              # 信任根加固、修复溯源与 source-index/3.0.0 专项回归
    ├── api-parity.test.mjs             # 进程内 ESM 接口与 CLI 子进程等价性回归
    ├── property.test.mjs               # 随机载荷性质测试套件
    └── prop-engine.mjs                 # 零依赖确定性随机种子与最小反例收缩引擎
```

### 回归测试

```bash
node evals/run.mjs
```

</details>

---

## 品牌边界、开源协议与商业合作

- **许可协议**：以 [AGPL-3.0-only](LICENSE) 发布，可商业使用，修改版或通过网络提供的服务须公开对应源码。
- **署名边界**：核查与台账产物默认不写入任何作者品牌字段；开源署名见 [NOTICE](NOTICE)，名称使用边界见 [TRADEMARK.md](TRADEMARK.md)。
- **商业支持**：私有部署、企业审计流定制或闭源授权，请联系 `Lawyif@163.com` 或访问 [demyth.info](https://demyth.info)，详见 [COMMERCIAL.md](COMMERCIAL.md)。

## 相关项目

- [Planners Quali Box](https://github.com/thePlannerIvan/planners-quali-box) —— 访谈、评论与文本语料的定性研究
- [Planners Quanti Box](https://github.com/thePlannerIvan/planners-quanti-box) —— 结构化表格与经营数据的定量决策分析
- [Planners Proposal](https://github.com/thePlannerIvan/planners-proposal) —— 商业提案策略共创与提案主线（Storyline）领域协议
- [Planners Bypage](https://github.com/thePlannerIvan/planners-bypage) —— 逐页 PPT 正文展开、内容示意图与事实核查门禁
- [Planners Board](https://github.com/thePlannerIvan/planners-board) —— SVG / PPTX 制作与看图返修工作台

## English Summary

Planners Fact Check pairs a unified Source Index manager (`source-index/3.0.0`, lineage provenance `source`/`verified_derived`/`unverified_summary` with `2.1.0` read-compat and recursive `verified_analysis` handoffs) with an isolated-context fact auditor and delivery gate (`fact-audit/1.1.0`). Before final delivery, it inventories provenance and blind spots, produces a tamper-verified Pre-scan Result flagging signed Arabic and compound CJK orphan numbers absent from verified sources, deterministically recomputes derived math under bounded rounding rules, and blocks unverified claims, skipped sources, or unverified summaries.
