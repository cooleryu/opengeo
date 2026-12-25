# 设置

[总目录](../../OPENGEO-CONTRACTS.md) · [共享协议](../shared.md)

公开版说明更新：2026-10-31。描述当前代码协议；新增或变更接口时同步维护本页。

侧栏“设置”直接打开 `/?view=settings`，沿用 OpenGEO 页面布局。旧 `/research` 地址直接跳转到该页。

## OpenGEO 设置接口

配置应用级共用，所有项目读取同一连接；本批观测数量仍按当前项目计算。设置页仅维护分析与改稿 AI 模型连接（`model`）；ChatGPT 网页回答、Google 网页搜索与 AI 概览通过应用内或本地真实浏览器采集，并展示当前批次已保存记录与查看入口，不依赖搜索 API。

| 接口 | 请求与结果 |
| --- | --- |
| GET `/api/geo/settings` | 返回 `model`，含服务商（`gemini\|deepseek\|openai\|custom`）、地址、模型、`configured`、`keyConfigured`、配置来源；不返回 Key。只读取，不调用供应商。 |
| PUT `/api/geo/settings` | `{section:'model', values:{provider?,baseURL?,model?,apiKey?}}`；按模型分区校验允许字段，返回同一公开对象。空或省略 Key 保留原值；换模型服务商/地址必须显式提供对应 Key。保存不发网络请求。 |
| POST `/api/geo/settings/test` | `{section:'model',acknowledgeCost:true}`，只测试已保存的有效模型配置；用户确认后发送一次小请求，可能计费。成功 `{ok:true,message,testedAt}`；失败返回安全的 `error`，不写业务观测。 |

设置保存至 `DATA_DIR/data/geo-settings.json`（未设置 DATA_DIR 则使用应用目录），文件权限 `0600`，原子替换；原 `.env` 不改。字段优先取已保存值，否则继续读取原环境配置；未被修改的连接保留。密钥文件已排除版本控制和容器构建上下文。

拟题、分析、改稿和审核通过 `loadGeoModel()` 在新操作开始时读取设置。已有跟测继续使用冻结的协议与条件，避免修改可比条件。保存或读取到配置不等于连接已验证。

测试有 45 秒总时限，不自动重试；错误不回显 Key 或供应商完整响应。修改为直连需有效配置，不能静默清空原连接。

源码：[设置页](../../../../src/components/geo/ConnectionSettingsPanel.tsx)、[设置路由](../../../../src/app/api/geo/settings/route.ts)、[配置读取与保存](../../../../src/lib/geo/connection-settings.ts)、[连接测试](../../../../src/lib/geo/connection-test.ts)。

## ChatGPT 订阅分析（已移除）

旧版设置页曾提供 ChatGPT 订阅登录，用订阅额度做回答审核等分析。该入口已从界面移除，`/api/geo/chatgpt` 接口与相关服务端代码也已删除；所有分析统一使用上方保存的 API 分析模型。曾登录过的安装可能在 `DATA_DIR/data/chatgpt-private/` 留有旧授权文件，OpenGEO 不再读取；可先在 OpenAI 账户中撤销授权，再删除该目录。

## 原环境配置与兼容边界

没有界面保存值时，OpenGEO 模型仍读取 `OPENGEO_LLM_MODEL`、`OPENGEO_LLM_API_KEY` 与 `OPENGEO_LLM_BASE_URL`。
模型调用统一经 Vercel AI SDK（`src/lib/models/ai-sdk.ts`），服务商列表在 `src/lib/models/providers.ts`：DeepSeek、OpenAI、Anthropic、Google Gemini、OpenRouter 与其他 OpenAI 兼容接口；模型名称直接填写服务商提供的名称，不维护模型清单。
模型密钥未保存时可从环境变量回退：DeepSeek=`DEEPSEEK_API_KEY`（模型 `deepseek-flash`，地址 `https://api.deepseek.com`）；OpenAI=`OPENAI_API_KEY`；Anthropic=`ANTHROPIC_API_KEY`；Gemini=`GEMINI_API_KEY`；OpenRouter=`OPENROUTER_API_KEY`；只填 `DEEPSEEK_API_KEY` 或 `GEMINI_API_KEY` 即可直接使用，两者同时存在时优先 Gemini，其余服务商需先在设置页选择；自定义 OpenAI 兼容端点使用 `OPENGEO_LLM_MODEL`、`OPENGEO_LLM_API_KEY`、`OPENGEO_LLM_BASE_URL`。
GeoState 中的 `settings.collectionProviders`、`liveSearchConfigured` 不再返回搜索 API 密钥状态。
新设置写入执行同源检查，但本次没有实现远程多用户鉴权，不能推断已具备多用户隔离。
