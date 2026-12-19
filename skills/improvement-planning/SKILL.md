---
name: improvement-planning
description: 为 OpenGEO 的改进与跟踪生成搜索诊断、具体改进方案，并通过独立审核和修订形成可供用户审阅的候选。
metadata:
  internal: true
---

# 改进方案

所属功能：改进与跟踪。

这组文件承接本轮保存的搜索证据、原始需求、目标材料和历史策略。它负责提出改进方案并独立审核，不执行搜索、发布或实施。审核通过只表示方案值得尝试，真实效果仍需实施后按相同条件跟测。

## 提示词文件

运行时只读取当前步骤需要的文件，本说明文件不会整体发送给模型。

### 单题改进方案（`src/lib/geo/planner.ts`）

- [common.md](common.md)：各阶段共用的真实性、来源和材料信任边界。
- [diagnose.md](diagnose.md)：搜索诊断，区分观测、原因假设与未知。
- [propose.md](propose.md)：根据诊断提出具体改进方案。
- [review.md](review.md)：独立审核完整诊断与候选稿，不接收写作者会话或上一轮评分。
- [repair.md](repair.md)：依据上一轮审核逐项修订，保留原目标与替换范围。
- [proposal-requirements.md](proposal-requirements.md)：方案生成与修订共用的候选稿要求。

每个阶段读取 `common.md` 和该阶段提示；生成与修订另读 `proposal-requirements.md`。

### 项目整体优化（`src/lib/geo/project-optimization.ts`）

[project-propose.md](project-propose.md) 生成整批方案，[project-review.md](project-review.md) 独立审核，[project-repair.md](project-repair.md) 根据上轮候选与意见修订。每次只读取当前阶段文件；独立审核仅看原始材料和当前候选，不接收历史分数。候选先保存再审核，审核与修订历史保存在原任务中。

### 交付稿策略、撰写与审核（`src/lib/geo/optimization/agents.ts`）

- 主编策略官：按项目场景读取 [open-source-repo/strategist.md](open-source-repo/strategist.md) 或 [website-product/strategist.md](website-product/strategist.md)。
- 主笔：每次先读 [common-writer.md](common-writer.md)，再叠加一份场景文体文件，由 `resolveWriterArchetypeFile()` 按交付类型和目标路径选择：
  - [open-source-repo/readme.md](open-source-repo/readme.md)：开源仓库场景中更新 README。
  - `quickstart.md`（[open-source-repo](open-source-repo/quickstart.md) / [website-product](website-product/quickstart.md)）：目标路径含 `getting-started`、`quickstart`、`start`、`how-it-works` 或 `docs/guide`，且不在 `/blog/` 下。
  - [website-product/landing-page.md](website-product/landing-page.md)：网站产品场景中更新已有页面。
  - `public-article.md`（[open-source-repo](open-source-repo/public-article.md) / [website-product](website-product/public-article.md)）：其余交付稿，按对外公开文章处理。
- 独立审核：读取 [common-reviewer.md](common-reviewer.md)。

场景由 `resolveProjectScenario()` 自动判断：仓库类项目用 `open-source-repo`，其他已建档项目用 `website-product`。

### 页面分块体检与局部改稿（`src/lib/geo/optimization/page-audit.ts`）

- [page-audit-mapper.md](page-audit-mapper.md)：把单个平台的一小批实测回答压缩成结构化信号。
- [page-audit-reducer.md](page-audit-reducer.md)：把各分片信号去重合并成一份跨平台信号表。
- [page-section-auditor.md](page-section-auditor.md)：对照信号表逐块检查当前页面，挑出最值得改的几处，并通过可选的 `questionIds` 关联受影响的买家问题 ID（上线记录 `PageAuditShippedRecord` 会保留这些 `questionIds` 或回退读取 `page_diff` 卡片的 `evidence.questionIds`，用于后续原题重测的 `Before -> After` 归因对比）。
- [section-surgical-patcher.md](section-surgical-patcher.md)：只针对用户选中的一条诊断和对应区块写最小改动。

## 参数

[parameters.json](parameters.json) 按调用方分组：

- `strategist`、`writer`、`reviewer`：交付稿策略官、主笔与独立审核的 `temperature` 和 `maxTurns`，`writer` 另有 `maxTokens`；由 `optimization/agents.ts` 读取，中文对照稿复用 `writer` 参数。
- `diagnose`、`propose`、`review`、`repair`：单题改进方案各阶段的 `temperature` 与 `maxTokens`；`defaultMaxQualityRounds` 是默认质量循环次数。任务已有的 `maxQualityRounds` 优先于文件默认值；质量循环的既有硬上限仍由代码约束。预览采用默认轮数，用户编辑后的复检仍只审核一次，继续修订仍使用该次操作明确传入的追加轮数。
- `projectOptimization`：项目整体优化使用，`focus`、`deep` 用于首次生成和修订，`review` 用于独立审核，`defaultMaxRounds` 默认为 2。任务冻结的 `maxRounds` 优先，程序只允许 1 到 2 轮。缺证据、没有实质修订或达到轮数上限时明确停止；仅审核通过的方案进入待用户审阅，尚未实施、发布或跟测。

页面分块体检各步骤的 `temperature` 与轮数目前写在 `page-audit.ts` 中，不读取本文件。

模型与推理配置继续使用 OpenGEO 现有设置。输出结构、证据与原文核对、质量门槛和停止条件由代码校验，不因本组文件调整而改变。
