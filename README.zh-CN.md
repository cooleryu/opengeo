<div align="center">

<p align="center"><img src="docs/images/opengeo-logo.png" width="72" height="72" alt="OpenGEO" /></p>

# OpenGEO

### 看看 ChatGPT 和 Google AI 推不推荐你的产品、为什么推荐了竞品，以及具体该怎么改。

免费开源（MIT）的 **Cursor / Claude Code / Codex** 技能插件，附带可选本地看板。不用订阅，也不用另配 API Key。

**[在线测站（免安装）](https://getopengeo.com)** · **[Notion.so 实测样板](https://getopengeo.com/report?lang=zh)** · **[skills.sh](https://www.skills.sh/cooleryu/opengeo/ai-search-visibility-check)** · **[English](README.md)**

</div>

## 30 秒上手

1. 安装一次技能插件：

```bash
npx skills add cooleryu/opengeo
```

2. 直接对 **Cursor**、**Claude Code** 或 **Codex** 说：

> `帮我查一下 https://yourdomain.com 在 ChatGPT 和 Google AI 里能不能被推荐`

*纯本地运行，会自动开一个干净的独立浏览器窗口，绝不碰你日常使用的 Chrome，未经你同意也不会改动任何代码。*

https://github.com/user-attachments/assets/77d2faba-4611-4c35-892c-4c61131ac7de

<p align="center">
  <em>45 秒产品演示 · <a href="https://getopengeo.com">先免安装在线测站</a> · <a href="https://getopengeo.com/report?lang=zh">浏览 Notion.so 实测样板</a></em>
</p>

## 跑完你能拿到什么

1. **10 秒网页体检。** 先快速查清 AI 爬虫有没有被意外挡住，以及定价等关键信息有没有藏在 JavaScript 后面导致 AI 读不到。
2. **真实的 ChatGPT 和 Google AI 回答。** 用你电脑上的真实浏览器跑买家会问的问题（不是调 API 瞎猜），清楚告诉你有没有提到你、有没有挂你官网链接、以及 AI 改推了哪些竞品。
3. **竞品赢在哪里，砍掉没用的 SEO 废话。** 直接读 AI 实际引用的竞品页面并和你的页面逐项对比，自动筛掉连赢家都没做的无用建议。
4. **能直接审核的改稿和复测。** 给出具体的页面与文案修改方案由你确认（同时标出你漏掉的第三方对比榜单），上线后帮你检查线上页面是否改到位，过阵子拿同一批问题复测看真实变化。

## 为什么用 OpenGEO？

* **免费开源、纯本地（MIT）**，替代每个月 100 到 500 美元的黑盒 AI 可见性付费工具。
* **真回答、免手动复制**，不靠和网页版差异很大的模型 API，也不用花一小时自己开无痕窗口一条条复制粘贴。
* **拿引用证据说话，不堆空泛清单**，动代码前你能看到每一条完整回答和每一个原始来源网址。

## 可选本地看板

如果除了技能插件，还想要保存历史记录和可视化界面，可以在本地启动 Web 应用（需 Node.js 24）：

```bash
git clone https://github.com/cooleryu/opengeo.git && cd opengeo
npm install
npm run dev
```

打开 `http://localhost:4327`。本地看板启动后，上面的技能插件会自动把采集结果同步进去，依然不需要额外 API Key。

![OpenGEO 概览页：分开统计品牌提及与官网引用、展示 ChatGPT 与 Google 对比以及客户常问问题列表](docs/images/overview.png)

*概览看板：把 ChatGPT 和 Google 的品牌提及与官网引用分开统计，所有买家问题一目了然。*

![OpenGEO 问题详情：展示买家原始提问、ChatGPT 与 Google AI 完整回答、有没有提到你和挂你官网链接以及同题被推荐竞品](docs/images/question-answer.png)

*点开任意问题即可查看 ChatGPT 或 Google AI 完整回答原文、有没有提到你和挂你官网链接，以及被推荐的竞品清单。*

## 技术细节与常见问题

<details>
<summary>底层原理（爬虫检查、真实浏览器采集、证据复核）</summary>

1. **10 秒就绪检查**：抓取公开页面和 `robots.txt`，检查四大 AI 搜索爬虫（`OAI-SearchBot`、`Googlebot`、`PerplexityBot`、`Claude-SearchBot`）、WAF/403 拦截、静态 HTML 缺口（隐藏价格、纯 JS 内容、`noindex`、canonical）以及首屏表达清晰度。不依赖浏览器，任意环境可跑。
2. **真实浏览器采集**：通过本地 CDP 驱动你电脑上已安装的 Chrome、Edge、Chromium 或 Brave，在 ChatGPT Temporary Chat 和 Google AI Overviews 中实测买家问题。遇到登录或人机验证自动暂停交给用户。
3. **静态与渲染页面对照**：同时对比你和被引用竞品页面的原始 HTML 与 JS 渲染后 HTML。
4. **独立 6 项证据复核**：仅对照保存下来的原始回答和页面快照审核候选建议，剔除无证据结论和低收益改动（例如被引用赢家都没写 Schema 时，不再让你盲目补 Schema）。
5. **上线验收与同题复测**：发布后对线上 URL 跑实测校验（`verify`），后续复测按完全相同的问题逐题对比（`diff`）。

不想使用 `npx skills`？可直接克隆仓库，让 Agent 读取 [plugin/skills/ai-search-visibility-check/SKILL.md](plugin/skills/ai-search-visibility-check/SKILL.md)。

</details>

<details>
<summary>运行环境、支持引擎与隐私说明</summary>

* **运行环境**：技能脚本只需 **Node.js 22+**、零 npm 依赖（支持 Cursor、Claude Code、Codex 与 Antigravity）。第 1 步网页检查支持任意环境（含 SSH/CI）；浏览器自动采集需要 macOS、Linux 或 Windows 桌面图形环境及 Chrome、Edge、Chromium 或 Brave。可选本地看板需要 **Node.js 24**。
* **支持的 AI 引擎**：自动采集覆盖 **ChatGPT**（Temporary Chat）与 **Google AI Overviews**（常规搜索结果顶部的 AI 摘要框；Google AI Mode 对话标签页暂不自动采集）。Gemini、Perplexity、Copilot 可在本地看板中手动粘贴回答与链接进行分析。
* **隐私与浏览器安全**：所有回答、页面快照与本地历史仅保存在你自己的电脑上，不上传任何 OpenGEO 服务器。技能插件（`~/.opengeo-check/profile`）与本地看板（`data/browser-profile/`）各自使用独立的隔离浏览器配置，绝不打开你日常使用的 Chrome；暂停时完成的登录态只存在该隔离目录中，删除即可清空。
* **免额外 API Key 说明**：通过 Coding Agent 驱动时直接复用你现有的 Agent 会话；只有当你不通过 Coding Agent、选择直接在本地 Web 界面里跑分析时，才需要在设置页填入可选的模型服务商 Key。
* **使用边界**：AI 回答存在随机波动，Google AI Overviews 也并非每题必出。OpenGEO 绝不绕过登录墙或人机验证；如果你需要云端定时自动扫几百个词、完全不在本地跑，付费云端 SaaS 会更合适。

</details>

## 文档与反馈

* [Skill 完整规范 (EN)](plugin/skills/ai-search-visibility-check/SKILL.md) · [本地应用指南](docs/getting-started.zh-CN.md) · [对比 Profound / Otterly / Peec (EN)](docs/comparisons/profound-otterly-ai-peec-ai-alternatives.md) · [接口与数据契约 (EN)](docs/API/OPENGEO-CONTRACTS.md) · [English](README.md)
* Bug 反馈或功能建议：[提交 Issue](https://github.com/cooleryu/opengeo/issues/new)。由 [cooleryu](https://github.com/cooleryu) 维护。

<sub>OpenGEO 维护于 github.com/cooleryu/opengeo，与 Pupok462/open-geo、opengeo.work、同名 Chrome 扩展及 OSGeo OpenGeo Suite 无隶属关系。</sub>
