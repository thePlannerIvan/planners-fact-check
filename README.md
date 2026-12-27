[Planner’s Desk 总览](https://github.com/thePlannerIvan)　/　专项工具

# <img src="assets/planners-desk.svg" width="32" height="32" alt="" /> Fact Check

Fact Check 逐条核对文稿里的数字和说法，把原句、出处和核对结果列在一起。统计口径有出入，或现有材料不足以支持结论的地方，都会单独标出。

[![把成稿中的数字和说法带回原始资料，核对出处和统计口径。](https://demyth.info/skills/media/desk/planners-fact-check.webp)](https://demyth.info/skills/#planners-fact-check)

<details>
<summary>English · First example</summary>

Fact Check compares claims and figures in a draft with their sources. It shows the original wording alongside the evidence and flags mismatched definitions and claims that need more support.

> Use planners-fact-check. Check a draft claiming visits grew 12% year over year against a June report showing 12% month over month. Cite the discrepancy without changing the draft.

</details>

[观看演示](https://demyth.info/skills/#planners-fact-check) · [Planner’s Desk](https://demyth.info/skills/)

## 安装

需要 Node.js 20 以上版本、成稿和原始资料。示例用 Markdown 文件，直接在一个空文件夹里试。在项目目录打开支持 Skills 的 AI 工具，把这段话发给它。

> 请在当前项目依次安装 planners-fact-check，仓库均在 https://github.com/thePlannerIvan 下。完成后检查能否加载各自的 SKILL.md。

也可以在项目目录用终端安装。

```bash
npx skills add https://github.com/thePlannerIvan/planners-fact-check --skill planners-fact-check -y
```

## 试一次

> 请创建两份演示文件。raw/report.md 标题为「六月门店月报」，表头是指标、环比，数据是到店人数、+12%。deliverable.md 写「六月到店人数同比增长 12%。」请用 planners-fact-check 独立核查，先登记来源，再逐句比对，给出原表位置和修改选项，保留成稿。

数字预扫能在原表找到 12%。回看表头会发现原表只支持环比。可以改写成「环比增长 12%」，也可以补去年六月的数据再算同比。核查记录会保留这条差异，等你决定。

如果出现「找不到成品」，请先检查当前目录下是否有 deliverable.md。缺少原表时，请补充来源再核查。

阿祖不看 TVC · [demyth.info](https://demyth.info)

[技术说明](TECHNICAL.md) · [使用规则](SKILL.md)

## 品牌边界、开源协议与商业合作

- **许可协议**：以 [AGPL-3.0-only](LICENSE) 发布，可商业使用，修改版或通过网络提供的服务须公开对应源码。
- **署名边界**：核查与台账产物默认不写入任何作者品牌字段；开源署名见 [NOTICE](NOTICE)，名称使用边界见 [TRADEMARK.md](TRADEMARK.md)。
- **商业支持**：私有部署、企业审计流定制或闭源授权，请联系 `Lawyif@163.com` 或访问 [demyth.info](https://demyth.info)，详见 [COMMERCIAL.md](COMMERCIAL.md)。

## 相关项目

[Quali Box](https://github.com/thePlannerIvan/planners-quali-box) · [Quanti Box](https://github.com/thePlannerIvan/planners-quanti-box) · [Proposal](https://github.com/thePlannerIvan/planners-proposal) · [Board](https://github.com/thePlannerIvan/planners-board)
