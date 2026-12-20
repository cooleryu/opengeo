# OpenGEO Skill 提示词组织约定

本目录存放各业务环节的提示词与运行时参数，通过 [agent-files.ts](../src/lib/geo/agent-files.ts) 按当前执行阶段按需单文件加载。

## 组织约定

- **代码决定读取哪个文件**：每一步读取的提示词文件名写在调用代码里（例如 `src/lib/geo/market-question-planner.ts`、`question-planner.ts`、`answer-audit.ts`、`planner.ts`、`project-optimization.ts`），`readAgentText()` 只读取当前步骤需要的单个文件。新增、拆分或改名提示词文件时，要同步修改对应的读取代码。
- **Frontmatter 是可选元数据**：部分提示词顶部带 `--- ... ---` YAML 块，各目录 `SKILL.md` 使用 `name`、`description`、`metadata`。没有 frontmatter 的文件同样可以加载；有的话，`readAgentText()` 会在送入模型前自动剥离，不占 Token。运行时不根据这些标签选择文件。
- **参数就近保存**：各目录内的 `parameters.json` 保存 `temperature`、`maxTokens` 等运行时参数，由对应程序读取并校验。
