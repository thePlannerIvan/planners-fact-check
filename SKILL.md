---
name: planners-fact-check
description: 统一管理来源台账（source-index/2.1.0 写入与校验）并在独立上下文下核查事实漂移、算错与主体时间单位错配。供 `planners-quali-box`、`planners-quanti-box`、`planners-proposal`、`planners-bypage`、`planners-board` 与 `video-manager` 调用（`bypage` 审阅前、`proposal` 主线阶段、`planners-board` 改稿后，及独立核对任意手稿与来源）。
---

# Planners Fact Check

> 由阿祖不看 TVC 创建与维护。个人网站 https://demyth.info，联系邮箱 `Lawyif@163.com`。来源信息不默认写入客户交付物。

公共系统层（`00-system/planners-fact-check`）唯一证据与事实核查底座：统一承担**来源台账写入/更新/校验**（`source-index/2.1.0`，吸收原 `planners-source-index`）与**独立上下文事实核查 + 四条轻确定性护栏**（`fact-audit/1.1.0`，过渡兼容 `1.0.0`）。

## 独立性边界（防造假机制）

**防造假独立性依靠运行时另起不携带作者推理或暗示的独立核查子代理上下文，而非磁盘目录切分。** 写作或分析代理可以调用 `scripts/source-index.mjs` 登记来源台账，但不得兼任自己产出的事实核查员。

调用事实核查时，父流程仅提供四项：本 Skill 路径、当前成品绝对路径、权威 `source-index.json` 绝对路径、`fact-audit.json` 输出路径。**不给预期答案、作者意图或“这里应该没问题”的暗示。**

同项目续检优先复用原核查子代理（记录其 ID、已核成品版本及读取范围）；原代理不可恢复或参与过写作时，新建独立核查员并移交既有 `fact-audit.json`。复用代理不等于复用结论：成品、来源索引或盲区变化时必须回读受影响段落，新哈希由读取新成品生成，严禁改哈希代替续检。

---

## 一、统一来源台账 CLI（`source-index/2.1.0`）

各上游（`quali-box` / `quanti-box` / `proposal` / `bypage` / `video-manager`）统一通过唯一命令行接口维护 `source-index.json`，禁止各自手拼 JSON（`quanti-box` 的 Quick 档只做描述与单表比较、不出结论级判断时允许不落盘，升级至 Standard/Deep 时必须补交）：

```bash
# 1. 初始化台账骨架
node scripts/source-index.mjs init <source-index.json> --source-root <dir>

# 2. 登记来源（非 unread 必须显式给 --provenance 与 --role，绝不静默设为 primary）
node scripts/source-index.mjs register <source-index.json> \
  --id <source_id> --path <相对source_root路径> --kind <document|workbook|corpus|image|media|other> \
  --role "<材料用途>" --provenance <primary|secondary|press|summary> \
  [--mode <source_file|audit_companion|normalized_table|normalized_corpus>] \
  [--audit-path <相对索引目录路径>] [--audit-method <str>] [--anchor-marks <str>] \
  [--snapshot-sha256 <hex>] [--coverage <full|partial|sampled|excluded|unread>] \
  [--scope "<已读范围>"] [--reason "<缺口/未读原因>"] [--impact "<会让哪些判断不成立>"] \
  [--counts '{"pages":10}'] [--stamp]

# 3. 单独补录盲区并盖章
node scripts/source-index.mjs blind-spot <source-index.json> [--source-id <id>] \
  --scope "<缺口范围>" --reason "<原因>" --impact "<对结论的影响>" --stamp

# 4. 盖章或校验
node scripts/source-index.mjs stamp <source-index.json> [--strict-files]
node scripts/source-index.mjs validate <source-index.json> [--text] [--strict-files] [--stamp]
```

台账刚性约束：
- **来源等级（`provenance`）与哈希分离**：`origin.sha256` 只证明文件未变，`provenance` 决定能否被结论引用。`primary`（一手原文）/ `secondary`（二手分析）可作结论证据；`press` 须标明媒体转述；**`summary` 仅作线索，禁止作为结论依据**。
- **`unread` 跳过读盘**：`coverage=unread` 时跳过文件读取与哈希计算（`origin.sha256: null`），必须写 `--reason` 与 `--impact`。
- **盲区双登记**：`partial` 与 `sampled` 必须在 `blind_spots[]` 拥有对应 `{source_id, scope, reason, impact}`。二进制材料须主动寻找/安装提取工具生成可读 `audit_companion`；真试过仍不行再登记盲区并写明试过什么。

---

## 二、独立事实核查流程与四条轻确定性护栏

### 1. 准备可读来源

核查员按 `source-index.json` 的 `source_root` 与 `audit_layer.path` 定位并读取原文。缺读或遇到未提取的二进制文件时先尝试抽取能力再补齐台账与盲区，原文件是权威依据，派生副本是读取层。

### 2. 预扫枚举与孤儿数字检测（护栏 1 + 护栏 2）

先跑预扫生成带指纹的核对地图并检测孤儿数字，再整段回读来源原文寻找枚举器指不到的语义漂移（删分母、丢限定条件、把「一位」写成「多位」、选择性引用等）：

```bash
node scripts/enumerate-surface.mjs <成品> --source-index <source-index.json> --out <工作目录>/surface.json
```

脚本产出：
- **`surface_sha256` 与 `artifact.sha256`（护栏 1）**：将核查结论绑定到当前预扫快照与成品版本；
- **`unmatched_in_sources[]`（护栏 2）**：将成品全部数字（千分位逗号归一）与 `source-index` 中可读来源全文（`audit_companion` / `normalized_table` / `normalized_corpus` / 文本 `source_file`）比对，列出零次出现的孤儿数字；`unread` 与二进制来源会标明于 `skipped_sources`；
- 中文数字与成数（`CJK_NUM`）与阿拉伯数字同样仅看 `±24` 字符邻近窗口判定 `class_hint`。

### 3. 编写 `fact-audit.json`（`fact-audit/1.1.0`）

按 `contracts/fact-audit.schema.json` 输出 `fact-audit/1.1.0`（过渡期仍兼容旧 `1.0.0` 直至调用方全量迁完）：

- **绑定三元组**：`artifact`（当前成品路径与 `sha256`）、`surface`（`path` / `sha256` / `unmatched_count`）、`source_index`（`path` 与非空 `index_sha256`）；同时记录 `checker`、`checked_at` 与从来源索引抄过来的全部 `blind_spots[]`。
- **逐条交待全部孤儿数字（护栏 2）**：`unmatched_in_sources[]` 中每一项必须在 `suspects[]` 有对应条目（关联 `surface_id` 或同行同字面数字），并明确归类：`derived`（配齐 `check`）、`planned`（附设定说明）、`non_factual`（附非事实理由）、`quoted`（需合法非 `summary` `evidence` 与说明）、`confirmed` 或人类裁定的 `accepted_with_caveat`。
- **衍生算式结构化摊开（护栏 3）**：任何 `class === "derived"` 必须填写 `check`（`op`: `ratio|pct|growth|diff|sum|product` 或安全四则表达式 `formula`，加 `numerator`/`denominator`/`values`、`reported`、`recomputed`、`agrees`、`tolerance`）。

### 4. 交付门禁与返修（护栏 3 + 护栏 4）

```bash
node scripts/validate-fact-audit.mjs <fact-audit.json> --gate [--surface <surface.json>]
```

`fact-audit/1.1.0` 在 `--gate` 下执行四条硬阻断（任一失败即非零退出码）：
1. **预扫绑定**：缺失 `surface.sha256`、与磁盘 `surface.json` 不符或 `surface.artifact.sha256` 与成品不符；
2. **孤儿数字漏交待**：`unmatched_in_sources[]` 有任一条未在 `suspects[]` 明确归类说明；
3. **衍生算式脚本复算**：`derived` 缺 `check`（`derived_without_check`）、`formula`/`op` 复算结果与 `recomputed` 不符（`derived_recompute_mismatch`）、或 `reported`/`agrees`/裁定自相矛盾（`derived_mismatch`）；
4. **真实交付阻断与来源上限**：`source_index.index_sha256` 缺失、引用不存在的 `evidence.source_id`（`unknown_evidence_source`）、引用 `provenance: "summary"` 材料作证据（`summary_cited_as_evidence`），或存在任何未解决的 `pending`、`confirmed`（`confirmed_unresolved`）与 `no_source`（`no_source_unresolved`）。仅当用户真人给出明确理由并记录 `verdict: "accepted_with_caveat"` + `decided_by: "human"` + 非空 `note` 时方可放行。

日常不恢复千行跨文件重正则匹配引擎。维护接口与回归测试见 `references/architecture.md`，唯一回归入口为 `node evals/run.mjs`。
