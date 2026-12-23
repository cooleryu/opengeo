<div align="center">

<h1><img src="docs/images/opengeo-logo.png" width="40" height="40" align="center" alt="" /> OpenGEO</h1>

<a href="https://getopengeo.com/?lang=zh">
  <picture>
    <source media="(max-width: 767px) and (prefers-color-scheme: dark)" srcset="docs/images/readme-hero-zh-mobile-dark.svg" />
    <source media="(max-width: 767px)" srcset="docs/images/readme-hero-zh-mobile-light.svg" />
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme-hero-zh-dark.svg" />
    <img src="docs/images/readme-hero-zh-light.svg" width="840" alt="ChatGPT 和 Google AI 推荐你的官网吗？在 getopengeo.com 免费在线实测：约 3 秒出首批结果，通常 ~15 秒查看实时回答，免安装免登录。" />
  </picture>
</a>

**[免费在线实测你的官网 →](https://getopengeo.com/?lang=zh)** · [免安装远程 MCP](#免安装远程-mcp) · [安装技能插件](#30-秒上手) · [Notion.so 实测样板](https://getopengeo.com/report?lang=zh) · [English](README.md)

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-334155?style=flat-square" alt="MIT 开源协议" /></a>
  <a href="https://www.skills.sh/cooleryu/opengeo/ai-search-visibility-check"><img src="https://img.shields.io/badge/skills.sh-ai--search--visibility--check-334155?style=flat-square" alt="skills.sh" /></a>
  <a href="#30-秒上手"><img src="https://img.shields.io/badge/AI%20SEO%20%26%20GEO-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity%20%7C%20Cursor-334155?style=flat-square" alt="支持 Claude Code、Codex、Antigravity 与 Cursor 的 AI SEO & GEO 技能插件" /></a>
</p>

</div>

OpenGEO（[getopengeo.com](https://getopengeo.com/?lang=zh)，亦称 **OpenGEO AI**）是一款持续维护、免费且 MIT 开源的 **AI 搜索可见度（GEO / Generative Engine Optimization）与 AI SEO 技能插件**，支持 **Claude Code**、**Codex**、**Antigravity** 和 **Cursor**。它无需额外模型 API Key，直接用干净的本地浏览器抓取 ChatGPT 和 Google AI 实时回答，拆解被引用竞品页面的差距，并生成可审核的页面修改建议；配套可选本地看板用于留存历史记录。

---

## 30 秒上手

在线测站可以让你先快速看清现状；安装本地技能插件后，可以保存完整回答并直接按差距一步步落地修改。

**1. 安装一次技能插件**

```bash
npx skills add cooleryu/opengeo
```

**2. 直接对 Claude Code、Codex、Antigravity 或 Cursor 说**

> `帮我查一下 https://yourdomain.com 在 ChatGPT 和 Google AI 里能不能被推荐`

> [!TIP]
> 纯本地运行，会自动开一个干净的独立浏览器窗口。绝不碰你日常使用的 Chrome，未经你同意也不会改动任何代码。

https://github.com/user-attachments/assets/bf22f895-c291-4561-8560-23029a004225

<p align="center">
  <em>39 秒 OpenGEO 全流程演示（在线实测、站内外盲区、免费 MCP 仓库修复与实时复测）</em>
</p>

---

## 免安装远程 MCP

想在 **Claude Code**、**Codex CLI**、**Cursor**、**VS Code**、**Claude.ai** 或 **ChatGPT** 里免安装、免登录、免 API Key 直接检查 AI 爬虫放行、裸 HTML 可读性、canonical、结构化数据与竞品单页差距？直接接入已上架 [Official MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=com.getopengeo)（`com.getopengeo/mcp`）的公开端点：

```
https://mcp.getopengeo.com/mcp
```

```bash
# Claude Code
claude mcp add --transport http --scope user opengeo https://mcp.getopengeo.com/mcp

# Codex CLI
codex mcp add opengeo --url https://mcp.getopengeo.com/mcp
```

Cursor、VS Code、Claude.ai 与 ChatGPT 的一键配置见 **[getopengeo.com/mcp](https://getopengeo.com/mcp?lang=zh)**（[隐私与站长屏蔽说明](https://getopengeo.com/privacy?lang=zh#mcp)）。通过 Claude Code 或 Cursor 插件市场安装 OpenGEO 插件时会自动挂载此托管 MCP 端点（`plugin/.mcp.json`）；`npx skills add` 仅安装本地技能文件，如需同时使用远程 MCP 请运行上方命令。需要快速做网页技术体检用远程 MCP，需要跑真实浏览器 ChatGPT / Google AI 回答并改代码库时再装上方本地技能插件。

---

## 跑完你能拿到什么

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>1. 10 秒网页体检</strong><br><br>
      先快速查清 AI 爬虫有没有被挡住，以及定价等关键信息有没有藏在 JavaScript 后面导致 AI 读不到。
    </td>
    <td width="50%" valign="top">
      <strong>2. 真实的 ChatGPT 与 Google AI 回答</strong><br><br>
      用真实浏览器跑买家会问的问题（不是调 API 瞎猜），清楚展示有没有提到你、挂没挂官网链接、以及谁赢了。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>3. 拆解被引用竞品，砍掉 SEO 废话</strong><br><br>
      把 AI 实际引用的竞品页和你的页面逐项对比，自动筛掉连赢家都没做的无用建议。
    </td>
    <td width="50%" valign="top">
      <strong>4. 可审核的页面修改与上线复测</strong><br><br>
      给出具体页面修改建议和缺失的对比榜单，上线后帮你检查是否改到位，过阵子原题复测看真实变化。
    </td>
  </tr>
</table>

## 为什么用 OpenGEO？

| 与其用... | OpenGEO 直接给你... |
| --- | --- |
| **每月 29 到 499+ 美元的黑盒付费看板** | MIT 免费开源，全部运行在你自己的电脑上 |
| **和网页版不一致的模型 API 或手动复制粘贴** | 在独立浏览器里自动抓真实 ChatGPT 与 Google AI 回答 |
| **空泛的通用 SEO 检查清单** | 完整保存的回答原文、引用竞品链接和基于证据的页面修改建议 |

---

## 可选本地看板

如果除了技能插件，还想要保存历史记录和可视化看板，可以在本地启动 Web 应用（需 Node.js 24）：

```bash
git clone https://github.com/cooleryu/opengeo.git && cd opengeo
npm install
npm run dev
```

打开 `http://localhost:4327`。本地看板启动后，上面的技能插件会自动把结果同步进去，依然不需要额外 API Key。

<p align="center">
  <img src="docs/images/overview.png" alt="OpenGEO 概览页：分开统计品牌提及与官网引用、展示 ChatGPT 与 Google 对比以及客户常问问题列表" width="100%" />
  <br>
  <em>概览看板：把 ChatGPT 和 Google 的品牌提及与官网引用分开统计，所有买家问题一目了然。</em>
</p>

<p align="center">
  <img src="docs/images/question-answer.png" alt="OpenGEO 问题详情：展示买家原始提问、ChatGPT 与 Google AI 完整回答、有没有提到你和挂你官网链接以及同题被推荐竞品" width="100%" />
  <br>
  <em>点开任意问题即可查看完整回答原文、有没有提到你和挂你官网链接，以及被推荐的竞品清单。</em>
</p>

---

## 技术细节与常见问题

<details>
<summary><strong>底层原理</strong></summary>

<br>

| 阶段 | 具体执行内容 |
| --- | --- |
| **1. 10 秒站检** | 检查公开页与 `robots.txt` 对四大 AI 搜索爬虫（`OAI-SearchBot`、`Googlebot`、`PerplexityBot`、`Claude-SearchBot`）的放行情况、WAF/403 拦截、静态 HTML 缺口、`noindex` 与 canonical。 |
| **2. 浏览器采集** | 通过本地 CDP 驱动你桌面端的 Chrome、Edge、Chromium 或 Brave 跑 ChatGPT Temporary Chat 与 Google AI Overviews，遇登录或验证自动暂停交给用户。 |
| **3. 竞品页对比** | 同时读取你与被引用竞品页面的原始 HTML 和 JS 渲染后 HTML，定位明文事实差距。 |
| **4. 独立复核** | 仅对照保存的原始回答与页面快照过 6 项独立复核，过滤无证据结论与无用改动。 |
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
| **技能插件** | **Node.js 22+**、零 npm 依赖（支持 Cursor、Claude Code、Codex、Antigravity）。 |
| **浏览器采集** | 需要带图形界面的桌面环境（macOS / Linux / Windows）及 Chrome、Edge、Chromium 或 Brave；第 1 步站检支持含 SSH/CI 在内的任意环境。 |
| **本地看板** | **Node.js 24** 与 npm（无需 Docker，无需云端账号）。 |
| **AI 引擎** | 自动浏览器采集覆盖 **ChatGPT**（Temporary Chat）与 **Google AI Overviews**（Google AI Mode 对话页暂不自动采集）。 |
| **不太适合** | 需要云端定时自动扫几百个词、完全不在本地跑工具的场景（付费云端 SaaS 会更省事）。 |

</details>

<br>

<details>
<summary><strong>隐私、浏览器安全与 API Key 说明</strong></summary>

<br>

| 关注点 | 保障方式 |
| --- | --- |
| **数据留本地** | 所有回答、页面快照与本地历史只存在你自己电脑上，绝不上传至任何 OpenGEO 服务器。 |
| **独立浏览器配置** | 技能插件（`~/.opengeo-check/profile`）与本地看板（`data/browser-profile/`）均使用隔离目录，绝不打开日常 Chrome；随时删目录即可清空登录态。 |
| **API Key** | 通过 Coding Agent 驱动无需额外 API Key；只有在不通过 Agent、直接在本地 Web 界面跑分析时，才需要设置页里的可选服务商 Key。 |
| **人工确认** | 绝不绕过人机验证或登录墙，未经你确认绝不修改或发布仓库里的任何文件。 |

</details>

---

## 文档与反馈

* [Skill 完整规范 (EN)](plugin/skills/ai-search-visibility-check/SKILL.md) · [本地应用指南](docs/getting-started.zh-CN.md) · [对比 Profound / Otterly / Peec (EN)](docs/comparisons/profound-otterly-ai-peec-ai-alternatives.md) · [接口与数据契约 (EN)](docs/API/OPENGEO-CONTRACTS.md) · [English](README.md)
* [19 款 GEO 工具横评](https://getopengeo.com/compare?lang=zh) · [12 款免费工具清单](https://getopengeo.com/free-ai-visibility-tools?lang=zh)
* Bug 反馈或功能建议：[提交 Issue](https://github.com/cooleryu/opengeo/issues/new)。由 [cooleryu](https://github.com/cooleryu) 维护。
* 社区与友链：[LINUX DO](https://linux.do/)

<sub>OpenGEO / OpenGEO AI 是持续维护于 getopengeo.com 与 github.com/cooleryu/opengeo 的 AI 搜索可见度（GEO）开源项目，与早已停更的地理信息系统套件 OSGeo OpenGeo Suite（PostGIS / GeoServer）、opengeo.space、open-geo.net、geofn-com/open-geo、Pupok462/open-geo、opengeo.work 及同名浏览器扩展无关。</sub>
