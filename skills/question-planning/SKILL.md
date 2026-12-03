---
name: question-planning
description: 为 OpenGEO 问题监测生成候选问题，或对一个已有候选进行双判断复评。仅由明确页面操作发起，不执行搜索或发布。
metadata:
  internal: true
---

# 问题监测：候选出题与审核

对应问题监测中的 AI 出题，调用入口是 `src/lib/geo/market-question-planner.ts` 的 `generateMarketQuestionPlan`。使用设置中保存的 API 分析模型；失败不静默切换。

出题分五层，共 3 次模型调用：L1 建立市场模型（目标人群、简短种子词、痛点动词，优先取资料中出现的真实竞品）；L2 由程序采集需求信号（免费、无需密钥的渠道；配置 DataForSEO 时另有每次不超过 $0.06 的可选查询），不调用模型；L3+L4 去噪、按用户任务聚类，合成简短自然的问法与扩展查询；L5 由程序回填需求信号，再做覆盖诊断与最终选择（最多 8 题）。每层通过校验后保存检查点（`market-model`、`market-signals`、`market-drafts`、`market-review`），中断后重试只补跑缺失的层。

单题 AI 复评入口是 `src/lib/geo/question-planner.ts` 的 `reviewQuestionCandidate(seed, plan, candidateId)`，调用一次审核模型，必要时最多一次定向摘录修正，不重新拟题。审核只收到当前问题和必要项目材料，不收到旧结论、其他题的审核、选中状态或历史搜索结果。只更新该题的审核与双判断；仅排除时取消该题选择，其他题和问法保留。复评后删除已失效的原整组审核结论，不自动重新做整组覆盖审核。版本保存由调用方负责，不自动确认题单或更新当前搜索批次。

单题独立审核的输入是项目身份与定位、已导入材料（含公开状态、原文摘录和截断标记）和当前问题，不接收生成理由、其他审核或选择状态；模型不接收历史命中、排名或引擎结果。

## 文件与调用顺序

出题：

1. [market-model.md](market-model.md)：L1 市场建模。
2. [market-propose.md](market-propose.md)：L3+L4 去噪、聚类与问法合成。
3. [market-review.md](market-review.md)：L5 覆盖诊断与最终选择。

单题复评：

4. [common.md](common.md)：共用的需求推导、双判断与证据要求。
5. [review.md](review.md)：独立审核，逐项返回候选 ID、双判断、结论与推荐优先级。
6. [repair-evidence.md](repair-evidence.md)：仅在原文检查失败时读取，传入失败问题、摘录位置及已提供片段。只替换对应摘录，不删除依据、改题或改判断；修正后重做全部严格校验，再失败就停止。修正遵守原输入预算，不读取先前被截断的正文。

出题与复评共用 [parameters.json](parameters.json)。本说明用于定位文件，不会作为系统提示发送给模型。实际系统提示仅由共用规则与对应阶段提示组合。人工整理的初始题与历史题生成逻辑仍在原代码中。

## 参数口径

- `maxNewCandidates`：每份候选题单允许新增的非手工问题数量（仍为 18）；保存校验使用此值，L3 每次最多起草 14 题且不超过此值。
- `materials.maxTotalCharacters` / `maxCharactersPerAsset`：材料正文合计与单篇的截取限制；沿用 JavaScript 字符串长度口径，不是 UTF-8 字节或 token。
- `maxInputBytes`：系统提示加用户 JSON 的 UTF-8 字节上限，最多 48 KiB。材料正文同时受此预算限制并标明截断；必要元数据已超限时在调用前失败，不静默删除问题或依据。此值不宣称是模型供应商计费 token 或服务端包装长度。
- `planning`：L1 市场建模的温度和输出 token 上限。
- `propose`：L3+L4 问法合成的温度和输出 token 上限。
- `review`：L5 最终选择与单题复评的温度和输出 token 上限。

具体生效值以 [parameters.json](parameters.json) 为准。

新审核在 review 顶层返回 `priority=high/medium/low`，作为整组取舍的参考；`reason` 简述判断依据。`assessment.worthPursuing/currentSupport/evidence/gaps` 分别记录争取价值、当前承接、来源原文与缺口。旧记录可缺少 priority 或 assessment，由程序兼容，缺失不代表已完成对应判断。材料缺口仅作为待核查信息，不再自动排除；身份约束、虚构摘录、来源关联和历史题保护继续由 `question-planner.ts` 校验。模型、接入地址及密钥沿用应用设置，不放在这里。

旧版题单可能带有整组审核结果 `plan.coverageReview`（需求、选择价值、最终推荐与覆盖结论、`status=complete/incomplete` 和 `refinementRounds`）。现在出题不再生成它，读取时仍按原规则校验；单题复评后删除已失效的整组结论。

供应商结构兼容仅允许一种已观测差异：`assessment.evidence` 完全缺失、同一证据数组位于 `assessment.currentSupport.evidence`。供应商收到可表示为 JSON Schema 的严格二选一结构，返回后无损移动该数组，再按标准结构及全部原文、数量、语义约束校验。两处同时有 evidence、两处都缺失或其他未知字段仍失败；结构错误不触发摘录修正，不补证据、不合并、不截断。
