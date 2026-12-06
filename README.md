# Planners Fact Check

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-2563eb)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org)

**写完报告、提案或文章准备交付前，用干净的独立上下文当“冷眼质检员”逐条回查原始资料：有没有漏记未读盲区？有没有把二手摘要当一手实锤？有没有算错百分比、写偏时间或编出资料里不存在的数字？**

> 作者：阿祖不看 TVC（小红书同名）· [demyth.info](https://demyth.info) · [Lawyif@163.com](mailto:Lawyif@163.com)

---

## 一句话看懂：它帮你做什么

让写稿的同一个 AI 自己“顺手检查一下数字对不对”，几乎一定会放水——因为它会用自己刚才编出来的推理逻辑去附和自己。

**Planners Fact Check** 用“独立核查视角 + 确定性计算复核 + 资料台账护栏”把关最后一道交付门槛：

```text
你的原始资料 + 写好的成品稿件（报告 / PPT 文案 / 长文）
  → 1. 登记资料台账：标清每份资料的可信度等级与未读盲区，绝不把二手摘要洗白成一手事实
  → 2. 扫描待核对数字与声明：把所有在原始资料里搜不到的“孤儿数字”统统揪出来
  → 3. 独立核查员回源对质：不带作者脑补推理，逐条摊开分子分母与原话语境核对
  → 4. 交付门禁拦错：有未修确认错误、无来源数字或拿二手摘要当依据时，直接阻断放行
```

- **不自欺欺人**：核查必须在干净独立的上下文完成，不让写稿时的预设结论污染判断。
- **不信口头算式**：所有同比、占比、差值等推算数值均交由内置安全算式解析器复算验真。

---

## 什么时候选我 vs 选别的 Skill

| 你的当下需求 | 用哪个 Skill | 分工 |
| --- | --- | --- |
| 写好了报告/提案/PPT 文案，对照原始资料查数字、引用、时间、口径是否写偏或算错 | **本 Skill (`planners-fact-check`)** | 专注来源登记、孤儿数字排查、算式复算与独立回源核查 |
| 要检查文章错别字、标点、病句，并把修改建议标到编辑器里逐条点选 | [`editor`](https://github.com/thePlannerIvan/editor) | `editor` 负责中文三层校对与行内修订；事实核查以原始材料对照为准 |
| 还没写稿，手里有一批原始数据或访谈评论想先做分析 | [`planners-quanti-box`](https://github.com/thePlannerIvan/planners-quanti-box) / [`planners-quali-box`](https://github.com/thePlannerIvan/planners-quali-box) | 分别负责定量与定性分析，内部也会自动调用本工具建来源台账 |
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
<summary>开发者说明：CLI、契约细节、目录结构与测试（普通用户可忽略）</summary>

### 契约与最小 CLI 工作流

- 来源台账契约：`contracts/source-index.schema.json`（`source-index/2.1.0`）
- 事实核查契约：`contracts/fact-audit.schema.json`（`fact-audit/1.1.0`）

```bash
# 1. 初始化并登记来源台账（非 unread 来源须明确声明 provenance：primary / secondary / press / summary）
node scripts/source-index.mjs init work/source-index.json --source-root ../raw
node scripts/source-index.mjs register work/source-index.json \
  --id src-report --path report.md --kind document --role "主调研报告" --provenance primary --stamp

# 2. 枚举核对地图并捕获未在来源全文出现的孤儿数字
node scripts/enumerate-surface.mjs deliverable.md --source-index work/source-index.json --out work/surface.json

# 3. 由独立上下文核查后产出 work/fact-audit.json

# 4. 交付门禁检查（校验指纹、孤儿数字交待、derived 算式复算、拦截未修 confirmed/no_source/summary 证据）
node scripts/validate-fact-audit.mjs work/fact-audit.json --gate --surface work/surface.json
```

### 目录结构

```text
planners-fact-check/
├── SKILL.md
├── GOTCHAS.md
├── contracts/
│   ├── source-index.schema.json        # source-index/2.1.0 契约
│   └── fact-audit.schema.json          # fact-audit/1.1.0 契约
├── scripts/
│   ├── lib/
│   │   ├── schema-validate.mjs         # 共享 JSON Schema 校验核
│   │   ├── json-hash.mjs               # 规范化 JSON 与 SHA-256 工具
│   │   └── derived-calc.mjs            # 无 eval 衍生算式复算器
│   ├── source-index.mjs                # 唯一来源台账写入/更新/盖章/校验 CLI
│   ├── validate-source-index.mjs       # 来源台账校验器
│   ├── enumerate-surface.mjs           # 枚举事实候选面 + 孤儿数字检测
│   └── validate-fact-audit.mjs         # 核查校验器 + --gate 交付门
├── evals/
│   ├── run.mjs                         # 总回归入口
│   ├── source-index.mjs                # 台账契约回归
│   ├── source-index-cli.mjs            # 台账 CLI 回归
│   └── guardrails.mjs                  # 四条轻护栏回归
└── references/
    └── architecture.md                 # 模块表、调用缝与护栏设计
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
- [Planners Proposal](https://github.com/thePlannerIvan/planners-proposal) —— 商业提案策略共创与 Storyline 工作台
- [Planners Bypage](https://github.com/thePlannerIvan/planners-bypage) —— 逐页 PPT 文案、配图与核查工作台
- [Planners Board](https://github.com/thePlannerIvan/planners-board) —— SVG / PPTX 制作与看图返修工作台

## English Summary

Planners Fact Check pairs a canonical source-ledger manager with an isolated-context fact auditor. Before final delivery, it inventories source provenance and blind spots, flags orphan numbers absent from raw sources, deterministically recomputes derived math, and enforces a strict `--gate` check against unverified claims or secondary summaries.
