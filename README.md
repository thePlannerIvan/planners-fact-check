# Planners Fact Check

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-2563eb)](LICENSE)
[![Contract](https://img.shields.io/badge/contract-fact--audit%2F1.1.0-0f766e)](contracts/fact-audit.schema.json)
[![Source Index](https://img.shields.io/badge/source--index-2.1.0-0369a1)](contracts/source-index.schema.json)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org)

**统一管理来源台账（`source-index/2.1.0`），并在干净的独立上下文里用“冷眼旁观者”核查写好的稿子、PPT 或报告：数字算错了吗？原话断章取义了吗？引用了二手摘要冒充一手事实吗？**

> 作者：阿祖不看 TVC（小红书同名）· [demyth.info](https://demyth.info) · [Lawyif@163.com](mailto:Lawyif@163.com)

---

## 一句话看懂：它帮你做什么

文章、PPT 或研究报告交付前，最隐蔽、代价最大的错往往是**来源界限不清与事实漂移**：

- 还没读或只抽样读了几页的资料，下游当成了“全量已核”；或者把别人总结的二次摘要（`summary`）静默当成一手依据；
- 正文里出现了原始资料根本没提过的数字（手误、无来源或临时编造），人工扫读漏过去了；
- 同比增长、占比、差值明明分子分母对不上，模型却自称“已复算一致”。

**Planners Fact Check** 在公共系统层合并了来源台账与事实核查：一边提供唯一的来源写入 CLI 守住入库可信度，一边用“**四条轻确定性护栏 + 独立核查子代理上下文**”守住交付门禁（`--gate`）：

```text
原始资料
  → 1. source-index.mjs 统一入账（严禁缺省/洗白 provenance，unread 跳过读盘，盲区独立成册）
  → 2. enumerate-surface.mjs --source-index 预扫指纹 + 抓出未在来源出现的孤儿数字
  → 3. 独立子代理（不带作者推理）回读来源原文，摊开 derived 分子分母与孤儿数字归类
  → 4. validate-fact-audit.mjs --gate 硬门禁（校验指纹/孤儿交待/脚本复算/拦死未修错与 summary 证据）
```

**所属生态位（公共底座）**：为 [Planners Quali Box](https://github.com/thePlannerIvan/planners-quali-box)、[Planners Quanti Box](https://github.com/thePlannerIvan/planners-quanti-box)、[Planners Proposal](https://github.com/thePlannerIvan/planners-proposal)、[Planners Bypage](https://github.com/thePlannerIvan/planners-bypage)、[Planners PPT Hell](https://github.com/thePlannerIvan/planners-ppt-hell) 与 `video-manager` 提供唯一来源台账与事实核查底座；**也支持你随时单独调用**。

---

## 它查什么、不查什么（与别的工具边界）

| 你想检查什么 | 该不该用我 | 核心做法 |
| --- | --- | --- |
| 登记来源文件、可信度等级（`primary/secondary/press/summary`）与未读盲区 | **用我 (`source-index.mjs`)** | 唯一 CLI 写入、自动计算 SHA-256（`unread` 跳过）、盖章锚定 `index_sha256` |
| 数字、引用、时间、主体、分母、限定条件有没有写错/算错 | **用我 (`planners-fact-check`)** | 预扫绑定 + 孤儿数字强制交待 + 脚本算式复算 + 独立子代理整段回源 |
| 错别字、标点、病句、语感 | 改用 [`editor`](https://github.com/thePlannerIvan/editor) | `editor` 管语言校对与红绿修订页；`fact-check` 专攻**手稿相对于给定原始资料**是否漂移 |
| 判断“这套商业策略逻辑到底高不高明” | **不适用** | 我只管“来源与事实忠实”，不管“观点好不好” |

### 它怎么保证不自欺欺人？

1. **防造假靠独立上下文**：核查必须由不携带写作推理的独立子代理上下文执行，不让作者自查自批。
2. **入库不洗白**：`source-index.mjs register` 对非 `unread` 来源强制要求明确传入 `provenance`，绝不默认填入 `primary`；引用 `summary` 作证据在 `--gate` 直接报错。
3. **不漏孤儿数字、不信口头算式**：所有在来源全文未出现过的数字必须逐条交待；所有 `derived` 数值由脚本内置安全解析器复算验真。
4. **真交付拦截**：`--gate` 遇到未修正的 `confirmed`、未处理的 `no_source`、缺失 `index_sha256` 或 `surface_sha256` 时直接返回非零退出码阻断交付。

---

## 快速开始与安装

```bash
npx skills add https://github.com/thePlannerIvan/planners-fact-check --skill planners-fact-check
```

- **环境要求**：Node.js 20+，零第三方包。**不依赖 DSH**，可在任何运行时使用。

---

<details>
<summary>开发者说明：命令行用法、目录结构与回归测试（普通用户可忽略）</summary>

### 最小 CLI 工作流

```bash
# 1. 初始化并登记来源台账
node scripts/source-index.mjs init work/source-index.json --source-root ../raw
node scripts/source-index.mjs register work/source-index.json \
  --id src-report --path report.md --kind document --role "主调研报告" --provenance primary --stamp

# 2. 枚举核对地图并捕获孤儿数字
node scripts/enumerate-surface.mjs deliverable.md --source-index work/source-index.json --out work/surface.json

# 3. 独立上下文核查写 work/fact-audit.json (fact-audit/1.1.0)

# 4. 交付门禁检查
node scripts/validate-fact-audit.mjs work/fact-audit.json --gate --surface work/surface.json
```

### 自检与目录结构

```bash
node evals/run.mjs
```

```text
planners-fact-check/
├── SKILL.md
├── GOTCHAS.md
├── contracts/
│   ├── source-index.schema.json        # 来源台账契约（source-index/2.1.0）
│   └── fact-audit.schema.json          # 事实核查契约（fact-audit/1.1.0）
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
│   ├── source-index.mjs                # 来源台账契约与坏样例回归
│   ├── source-index-cli.mjs            # 来源台账写入 CLI TDD 回归
│   └── guardrails.mjs                  # 四条轻护栏 TDD 回归
└── references/
    └── architecture.md                 # 模块表、调用缝与护栏设计
```

</details>

---

## 品牌边界、开源协议与商业合作

- **许可协议**：以 [AGPL-3.0-only](LICENSE) 发布，可商业使用，修改版或通过网络提供的服务须公开对应源码。
- **署名边界**：核查与台账产物默认不写入任何作者品牌字段；开源署名见 [NOTICE](NOTICE)，名称使用边界见 [TRADEMARK.md](TRADEMARK.md)。
- **商业支持**：私有部署、企业审计流定制或闭源授权，请联系 `Lawyif@163.com` 或访问 [demyth.info](https://demyth.info)，详见 [COMMERCIAL.md](COMMERCIAL.md)。
