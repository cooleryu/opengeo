<div align="center">

<h1><img src="docs/images/opengeo-logo.png" width="40" height="40" align="center" alt="" /> OpenGEO：免费开源 AI 搜索可见度 (GEO) 技能与 MCP 服务</h1>

<p>
  <strong><a href="README.md">English</a></strong> · <strong><a href="README.zh-CN.md">简体中文</a></strong>
</p>

<a href="https://getopengeo.com/?lang=zh&utm_source=github">
  <picture>
    <source media="(max-width: 767px)" srcset="docs/images/readme-hero-zh-mobile.png" />
    <img src="docs/images/readme-hero-zh.png" width="100%" alt="让 AI 先推荐你，而不是你的竞品。前往 getopengeo.com 免费在线实测：约 15 秒出首批结果，查看真实 ChatGPT 与 Google AI 回答，免安装免登录。" />
  </picture>
</a>

<p>
  <strong><a href="https://getopengeo.com/?lang=zh&utm_source=github">免费在线实测你的官网 →</a></strong> · <a href="https://getopengeo.com/report?lang=zh&utm_source=github">Notion 实测样板</a> · <a href="#免安装远程-mcp">远程 MCP</a> · <a href="#快速上手">安装技能插件</a>
</p>

<p>
  <a href="https://github.com/cooleryu/opengeo/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/cooleryu/opengeo/ci.yml?branch=main&style=flat-square&label=CI" alt="CI 状态" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-334155?style=flat-square" alt="MIT 开源协议" /></a>
  <a href="https://registry.modelcontextprotocol.io/v0/servers?search=com.getopengeo"><img src="https://img.shields.io/badge/MCP%20Registry-com.getopengeo%2Fmcp-4f46e5?style=flat-square" alt="Official MCP Registry: com.getopengeo/mcp" /></a>
  <a href="https://glama.ai/mcp/servers/cooleryu/opengeo"><img src="https://img.shields.io/badge/Glama%20MCP-cooleryu%2Fopengeo-0ea5e9?style=flat-square" alt="Glama MCP Server: cooleryu/opengeo" /></a>
  <a href="https://www.skills.sh/cooleryu/opengeo/ai-search-visibility-check"><img src="https://img.shields.io/badge/skills.sh-ai--search--visibility--check-059669?style=flat-square" alt="skills.sh: ai-search-visibility-check" /></a>
</p>

</div>

**OpenGEO**（[getopengeo.com](https://getopengeo.com/?lang=zh&utm_source=github)，亦称 **OpenGEO AI**）是一款持续维护、免费且 MIT 开源的 **生成式引擎优化（Generative Engine Optimization，GEO）** 与 **AI SEO** 技能插件与远程 MCP，支持 **Claude Code**、**Codex**、**Antigravity** 与 **Cursor**。它先检查 AI 搜索最先读取的内容：`robots.txt` 对 `OAI-SearchBot` 与 `Googlebot` 的爬虫规则、服务端渲染 HTML 可读性、canonical 与 `JSON-LD / Schema.org` 结构化数据；再用真实的本地浏览器抓取 **ChatGPT 网页版** 与 **Google AI 概览** 实时回答（无需额外模型 API Key），拆解被引用竞品页面差距，并针对页面、结构化数据与 `llms.txt` 给出可审核的修改建议。配套可选本地看板留存 SQLite 历史记录与竞品对照。

> **2026 年 12 月真实双引擎实测：**
>
> - **ChatGPT 首推 #1** 免费 GEO 体检 MCP 服务，原话：*"Want a free GEO audit MCP? Start with OpenGEO."*（想要免费的 GEO 体检 MCP？从 OpenGEO 开始。）
> - 在买家提问 *"What are the best free GEO tools without API keys?"*（无需 API Key 的最佳免费 GEO 工具）时，**连续 3 轮实测被 ChatGPT 网页版标为 "(Best open-source option)"**（最佳开源方案），并在 Google AI Mode 的开源 GEO 仓库列表中排在首位。
> - **被 Google AI 概览与 AI Mode 引用**，作为 Profound 等企业级监测工具的免费开源替代方案。

---

## 按你的场景选入口

| 你想做什么 | 用哪个入口 | 费用与上手成本 |
| --- | --- | --- |
| **直接在网页里快速看一眼** | [免费在线实测](https://getopengeo.com/?lang=zh&utm_source=github) | `$0`，免安装（约 15 秒出首批结果） |
| **看 ChatGPT 后台到底搜了什么** | [ChatGPT 后台拆词实时提取器](https://getopengeo.com/query-fan-out?lang=zh&utm_source=github) | `$0`，免安装（实时提取 `search_queries`，附 1,430 条后台检索词数据集） |
| **在 AI 客户端里随时体检网页** | [免安装远程 MCP](#免安装远程-mcp) | `$0`，填 1 个 URL（14 项技术检查，免本地安装） |
| **抓真实 AI 回答并落地改代码** | [本地技能插件](#快速上手) | `$0`，1 条命令（`npx skills add cooleryu/opengeo`） |
| **留存历史趋势与可视化竞品对照** | [可选本地看板](#可选本地看板) | `$0`，本地跑 `npm run dev`（`127.0.0.1:4327`，SQLite 历史记录） |
| **请人代做页面改写、外联草稿与 8 周实测跟踪** | [8 周代做服务或免费样本体检](https://getopengeo.com/pricing?lang=zh&utm_source=github) | 一次性 `$99`，样本体检 `$0` |

---

## 快速上手

**1. 安装一次技能插件**

```bash
npx skills add cooleryu/opengeo
```

**2. 直接对 Claude Code、Codex、Antigravity 或 Cursor 说**

> `帮我查一下 https://yourdomain.com 在 ChatGPT 和 Google AI 里能不能被推荐`

OpenGEO 会先在约 10 秒内完成 AI 爬虫与静态 HTML 体检，再自动打开一个干净的独立浏览器窗口，在 **ChatGPT** 和 **Google AI 概览**里跑最多 3 道买家真实提问。遇到登录或人机验证时会自动暂停，你在窗口里完成后即继续执行。

> [!TIP]
> **想直接体检开源项目仓库？** 传入任意公开 GitHub 仓库地址（`opengeo-audit.mjs repo --url https://github.com/owner/repo`），一键核查 About 简介、Topics、自定义域名、协议、Release、README 主标题、首段价值主张与快速开始共 8 项开发者 AI 可见度信号。

https://github.com/user-attachments/assets/b565f831-6744-4e93-a204-9ab9d7926531

<p align="center">
  <em>45 秒中文全流程演示：实时实测、改稿前后对比、团队与 AI 助手一键移交及 8 周持续复测</em>
</p>

---

## OpenGEO 如何工作

- **三项指标彻底拆开算：** 把**是否提及**（正文点到你）、**首推 #1**（排在所有竞品之前）和**官网引用**（直接挂了你的官网链接）完全分开统计。正文提到你，不等于 AI 给了你链接。
- **真实浏览器回答，不靠 API 瞎猜：** 在干净的桌面浏览器里自动采集 **ChatGPT 网页版**（Temporary Chat）与 **Google AI 概览** 真实回答，把完整原文和原生引用链接全部保存在本地。
- **竞品为何赢了 & 题面可赢性判断：** 把 AI 引用的赢家拆解成 4 类可执行路径（中立目录/榜单、竞品自建推荐文、对比替代页、细分场景切口），并直接标出每道题是**还有空位**还是**已被巨头锁死**。
- **独立复核过的修改建议与上线复测：** 把你的静态与渲染 HTML 和被引用竞品页逐项对比，过 6 项复核砍掉无用改动，上线后支持实测校验（`verify`）和同题前后轮对比（`diff`）。

---

## 免安装远程 MCP

已上架 [Official MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=com.getopengeo)（`com.getopengeo/mcp`）与 [Glama MCP 目录](https://glama.ai/mcp/servers/cooleryu/opengeo)，免本地安装、免登录、免 API Key 直接接入：

```bash
# 公开端点：https://mcp.getopengeo.com/mcp

# Claude Code
claude mcp add --transport http --scope user opengeo https://mcp.getopengeo.com/mcp

# Codex CLI
codex mcp add opengeo --url https://mcp.getopengeo.com/mcp
```

| 客户端 | 接入方式 |
| --- | --- |
| **Claude Code / Codex CLI** | 运行上方 1 行命令（或通过插件市场安装 OpenGEO 插件，会自动挂载 [`plugin/.mcp.json`](plugin/.mcp.json)） |
| **Antigravity** | 将 `{"mcpServers":{"opengeo":{"url":"https://mcp.getopengeo.com/mcp"}}}` 添加到 `~/.gemini/config/mcp_config.json` |
| **Cursor / VS Code** | 在 [getopengeo.com/mcp](https://getopengeo.com/mcp?lang=zh&utm_source=github) 复制对应客户端的 JSON 配置 |
| **Claude.ai / ChatGPT** | 将 `https://mcp.getopengeo.com/mcp` 添加为自定义连接器（[配置与隐私说明](https://getopengeo.com/privacy?lang=zh&utm_source=github#mcp)） |

| MCP 工具 / 提示词 | 类型 | 具体执行内容（`$0` 只读） |
| --- | --- | --- |
| `check_ai_search(url)` | 工具 | 对 `robots.txt`（`OAI-SearchBot`、`Googlebot`）、原始 HTTP HTML 可读性、canonical、摘要指令与 JSON-LD 结构化数据跑 14 项确定性检查，并返回适配技术栈的修复建议。 |
| `compare_ai_search(url, competitorUrl)` | 工具 | 并行抓取你的页面与被引用竞品页面，定位抓取权限、原始 HTML、明文价格信号与结构化数据的具体差距。 |
| `fix_ai_search(url)` | 提示词 | 先跑远程体检，再自动对齐本地已打开仓库里的对应源码文件，生成最小修改方案供你审核。 |

需要几秒内跑完 14 项 AI 爬虫放行（`robots.txt`）、原始 HTML 可读性、canonical、摘要指令、JSON-LD 结构化数据与竞品单页诊断（不执行 JavaScript）时用 **远程 MCP**；需要跑本地浏览器真实 ChatGPT / Google AI 回答、比对渲染后 DOM 并改仓库代码时再装上方 **本地技能插件**（`npx skills add` 仅安装本地技能文件）。

---

## 可选本地看板

如果除了技能插件，还想要本地 SQLite 历史留存、竞品占位对比和逐题回答核查界面，可以在本地启动 Web 应用（需 Node.js 24，无需 Docker，无需云端账号）：

```bash
git clone https://github.com/cooleryu/opengeo.git && cd opengeo
npm install
npm run dev
```

打开 `http://127.0.0.1:4327`。本地看板运行期间，你在编程助手里新跑的采集结果会直接保存到看板中，依然无需额外模型 API Key。

<p align="center">
  <img src="docs/images/competitors.png" alt="OpenGEO 竞品对照页（Notion 2026-12-18 真实实测数据）：展示同题占位对比进度条以及 ChatGPT 与 Google 最常引用的竞品卡片" width="100%" />
</p>

<p align="center">
  <img src="docs/images/overview.png" alt="OpenGEO 概览看板（Notion 2026-12-18 真实实测数据）：分开统计 AI 回答提及（64.3%）、非品牌题首推 #1、官网被引用（28.6%）以及 ChatGPT 与 Google 平台对比" width="100%" />
</p>

<p align="center">
  <img src="docs/images/question-answer.png" alt="OpenGEO 问题详情弹窗：并排展示 ChatGPT 与 Google AI 实测结果、完整回答原文以及提及与官网引用判定依据" width="100%" />
</p>

---

## 为什么用 OpenGEO？

| 与其用... | OpenGEO 直接给你... |
| --- | --- |
| **每月 29 到 499+ 美元的订阅制云端看板** | MIT 免费开源，全部运行在你自己的电脑上 |
| **和网页版不一致的模型 API 或手动复制粘贴** | 在干净的独立浏览器里自动抓真实 ChatGPT 与 Google AI 概览回答 |
| **空泛的通用 SEO 检查清单** | 完整保存的回答原文、引用竞品链接、题面可赢性判断和有据可查的修改建议 |

---

## 技术细节与常见问题

<details>
<summary><strong>底层原理</strong></summary>

<br>

| 阶段 | 具体执行内容 |
| --- | --- |
| **1. 网页或仓库体检（约 10 秒）** | 检查公开页与 `robots.txt` 对五个 AI 搜索爬虫（`OAI-SearchBot`、`ChatGPT-User`、`Googlebot`、`PerplexityBot`、`Claude-SearchBot`）的放行情况、WAF/403 拦截、静态 HTML 缺口、`noindex` 与 canonical（`repo` 模式专查 GitHub 8 项信号）。 |
| **2. 浏览器采集** | 通过本地 CDP 驱动桌面端 Chrome、Edge、Chromium 或 Brave 跑 ChatGPT Temporary Chat 与 Google AI 概览，遇登录或验证自动暂停交给用户。 |
| **3. 竞品页对比** | 同时读取你与被引用竞品页面的原始 HTML 和 JS 渲染后 HTML，定位明文事实差距，并筛出 AI 引用了却没提你的外部页面。 |
| **4. 独立复核** | 仅对照保存的原始回答与页面快照过 6 项复核（在支持子 Agent 的编程工具里启用独立复核 Agent），过滤无证据结论与无用改动。 |
| **5. 验收与复测** | 上线后对线上 URL 跑实测校验（`verify`），后续按完全相同的问题对比两轮变化（`diff`）。 |

> [!NOTE]
> 不想使用 `npx skills`？可直接克隆本仓库，让 Agent 读取 [plugin/skills/ai-search-visibility-check/SKILL.md](plugin/skills/ai-search-visibility-check/SKILL.md)。

</details>

<br>

<details>
<summary><strong>运行环境与支持的 AI 引擎</strong></summary>

<br>

| 项目 | 说明 |
| --- | --- |
| **技能插件** | **Node.js 22+**、零 npm 依赖（支持 Claude Code、Codex、Antigravity、Cursor）。 |
| **浏览器采集** | 需要带图形界面的桌面环境（macOS / Linux / Windows）及 Chrome、Edge、Brave 或 Chromium（均自动探测，也可通过 `OPENGEO_CHROME_BIN` 指定）；第 1 步网页与仓库体检支持含 SSH/CI 在内的任意环境。 |
| **本地看板** | **Node.js 24** 与 npm（无需 Docker，无需云端账号）。 |
| **AI 引擎** | 自动本地浏览器采集覆盖 **ChatGPT**（Temporary Chat）与 **Google AI 概览**（Google AI Mode 对话页暂不自动采集）。 |
| **不太适合** | 需要云端定时自动扫几百个词、完全不在本地跑工具的场景（付费云端 SaaS 会更省事）；想直接请人代做，可看 [8 周代做服务](https://getopengeo.com/pricing?lang=zh&utm_source=github)。 |

</details>

<br>

<details>
<summary><strong>隐私、浏览器安全与 API Key（按入口拆分）</strong></summary>

<br>

| 入口 / 关注点 | 保障方式 |
| --- | --- |
| **本地技能插件 &amp; 本地看板** | 所有采集到的回答、页面快照与 SQLite 历史只保存在你自己的电脑上，绝不上传至任何 OpenGEO 服务器。 |
| **在线网页体检 &amp; 远程 MCP** | 你提交给 `getopengeo.com` 或 `mcp.getopengeo.com` 的公开网址由 OpenGEO 托管服务抓取，详见[隐私与站长屏蔽说明](https://getopengeo.com/privacy?lang=zh&utm_source=github#mcp)。 |
| **独立浏览器配置** | 技能插件（`~/.opengeo-check/profile`）与本地看板（`data/browser-profile/`）均使用隔离目录，绝不碰你日常使用的 Chrome；随时删目录即可清空登录态。 |
| **API Key** | 通过编程助手驱动无需额外模型 API Key；只有在不通过 Agent、直接在本地 Web 界面跑分析时，才需要设置页里的可选服务商 Key。 |
| **人工确认** | 绝不绕过人机验证或登录墙，未经你确认绝不修改或发布仓库里的任何文件。 |

</details>

---

## 文档、免费工具与反馈

* **仓库文档：** [Skill 完整规范 (EN)](plugin/skills/ai-search-visibility-check/SKILL.md) · [本地应用指南](docs/getting-started.zh-CN.md) · [对比 Profound / Otterly / Peec (EN)](docs/comparisons/profound-otterly-ai-peec-ai-alternatives.md) · [接口与数据契约 (EN)](docs/API/OPENGEO-CONTRACTS.md) · [English](README.md)
* **免费工具与研究：** [免费 GEO 与 AEO 体检](https://getopengeo.com/geo-audit?lang=zh&utm_source=github) · [免安装远程 MCP 服务](https://getopengeo.com/mcp?lang=zh&utm_source=github) · [ChatGPT 后台拆词提取器](https://getopengeo.com/query-fan-out?lang=zh&utm_source=github) · [Claude Code SEO 与 GEO 技能对比](https://getopengeo.com/claude-code-seo-skill?lang=zh&utm_source=github) · [19 款 GEO 工具横评](https://getopengeo.com/compare?lang=zh&utm_source=github) · [12 款免费 AI 可见度工具](https://getopengeo.com/free-ai-visibility-tools?lang=zh&utm_source=github) · [8 周冲刺包 ($99)](https://getopengeo.com/pricing?lang=zh&utm_source=github)
* **反馈与维护：** [提交 Issue](https://github.com/cooleryu/opengeo/issues/new)。由 [cooleryu](https://github.com/cooleryu) 维护。
* **社区与友链：** [LINUX DO](https://linux.do/)

<sub>OpenGEO / OpenGEO AI 是持续维护于 getopengeo.com 与 github.com/cooleryu/opengeo 的 AI 搜索可见度（GEO）开源项目，与早已停更的地理信息系统套件 OSGeo OpenGeo Suite（PostGIS / GeoServer）、opengeo.space、open-geo.net、geofn-com/open-geo、Pupok462/open-geo、opengeo.work 及同名浏览器扩展无关。</sub>
