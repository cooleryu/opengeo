<div align="center">

<p align="center"><img src="docs/images/opengeo-logo.png" width="72" height="72" alt="OpenGEO" /></p>

# OpenGEO

### See if ChatGPT and Google AI recommend your product, why they pick competitors instead, and what to fix.

Free, open-source (MIT) skill for **Cursor**, **Claude Code**, and **Codex**, with an optional local dashboard. No subscription, no extra API key.

**[Try Web Check (No Install)](https://getopengeo.com)** · **[Sample Report (Notion.so)](https://getopengeo.com/report)** · **[skills.sh](https://www.skills.sh/cooleryu/opengeo/ai-search-visibility-check)** · **[简体中文](README.zh-CN.md)**

</div>

## Start in 30 seconds

1. Install the skill once:

```bash
npx skills add cooleryu/opengeo
```

2. Ask **Cursor**, **Claude Code**, or **Codex**:

> `Check if ChatGPT and Google AI recommend https://yourdomain.com`

*Runs locally on your computer in a separate clean browser window. Never touches your personal Chrome profile or edits your code without asking.*

https://github.com/user-attachments/assets/77d2faba-4611-4c35-892c-4c61131ac7de

<p align="center">
  <em>45-second walkthrough · <a href="https://getopengeo.com">Try the web check without installing</a> · <a href="https://getopengeo.com/report">Browse a sample report (Notion.so)</a></em>
</p>

## What you get

1. **A 10-second site check first.** Immediately checks if AI crawlers are accidentally blocked or if key details like pricing are hidden behind JavaScript.
2. **Real ChatGPT and Google AI answers.** Asks real buyer questions in a real browser (not model API calls, which give different answers) and shows whether your product is mentioned, whether your site is linked, and which competitors win instead.
3. **Why competitors beat you, without the SEO fluff.** Reads the exact competitor pages AI cited and compares them with yours, skipping generic busywork that even the winning pages do not bother with.
4. **Ready-to-review fixes and re-tests.** Suggests concrete page and copy edits for you to approve (plus missing third-party comparison lists), confirms your live site updated after deploy, and re-runs the same questions later to see what moved.

## Why OpenGEO?

* **Free and local (MIT)** instead of $100 to $500/month black-box AI visibility dashboards.
* **Real answers, zero hand-copying** instead of model APIs (which give different answers than what buyers actually see) or pasting prompts by hand into incognito tabs.
* **Backed by cited pages, not checklists** so you inspect every full answer and source URL before changing a single line.

## Optional Local Dashboard

Want saved history and a visual view alongside the skill? Start the local web app (Node.js 24):

```bash
git clone https://github.com/cooleryu/opengeo.git && cd opengeo
npm install
npm run dev
```

Open `http://localhost:4327`. When it is running, the skill syncs results directly into your local dashboard with no extra API key.

![OpenGEO overview screen showing brand mentions, site citations, ChatGPT vs Google breakdown, and monitored buyer questions](docs/images/overview-en.png)

*Overview dashboard: track brand mentions and website citations separately across ChatGPT and Google, with every buyer question in one list.*

![OpenGEO prompt detail showing the buyer question, real ChatGPT and Google AI answers, whether you were mentioned or linked, and named competitors](docs/images/question-answer-en.png)

*Click any question to inspect the full ChatGPT or Google AI answer, whether you were mentioned or linked, and the competitors recommended instead.*

## Technical Details & FAQ

<details>
<summary>How it works under the hood (crawlers, browser capture, evidence checks)</summary>

1. **10-second readiness check**: Fetches your public page and `robots.txt` to check AI search bots (`OAI-SearchBot`, `Googlebot`, `PerplexityBot`, `Claude-SearchBot`), WAF/403 blocks, static HTML gaps (hidden pricing, JS-only text, `noindex`, canonicals), and opening headline clarity. Works anywhere, no browser required.
2. **Real browser capture**: Drives your installed desktop Chrome, Edge, Chromium, or Brave over local CDP in ChatGPT Temporary Chat and Google AI Overviews. Pauses cleanly for you if login or human verification appears.
3. **Static vs rendered comparison**: Compares raw HTML and JS-rendered HTML of your pages against the exact competitor pages AI cited.
4. **Independent 6-check review**: Reviews candidate findings strictly against saved answers and page snapshots to drop unsupported claims and low-impact tweaks (like adding schema tags when cited winners do not use them).
5. **Post-deploy verification & re-tests**: Runs live checks (`verify`) after you ship to confirm fixes landed in production, and compares two capture rounds on identical prompts (`diff`).

Prefer not to use `npx skills`? Clone this repo and point your agent to [plugin/skills/ai-search-visibility-check/SKILL.md](plugin/skills/ai-search-visibility-check/SKILL.md).

</details>

<details>
<summary>Requirements, supported AI engines & privacy details</summary>

* **Requirements**: Skill scripts run on **Node.js 22+** with zero npm dependencies (supported in Cursor, Claude Code, Codex, and Antigravity). Step 1 works anywhere (including SSH/CI); live browser capture requires a desktop graphical session on macOS, Linux, or Windows with Chrome, Edge, Chromium, or Brave. The optional local web dashboard requires **Node.js 24**.
* **Supported AI engines**: Automated capture covers **ChatGPT** (Temporary Chat) and **Google AI Overviews** (the summary box above standard search results; Google AI Mode conversational tab is not collected automatically). Gemini, Perplexity, and Copilot can be pasted manually into the local app.
* **Privacy & browser safety**: All answers, snapshots, and local history stay on your machine and are never uploaded to any OpenGEO server. Both the skill (`~/.opengeo-check/profile`) and the local app (`data/browser-profile/`) use their own isolated browser profile and never open your personal Chrome profile; any sign-in you complete during a pause stays only in that folder until you delete it.
* **No extra API key needed**: Driving OpenGEO from your coding agent uses your existing agent session. Only if you choose to run analysis directly inside the local web UI without a coding agent will it use an optional provider API key entered in Settings.
* **Limitations**: AI answers vary between runs and Google AI Overviews do not appear on every query. OpenGEO never bypasses CAPTCHAs or login walls, and is not a fit if you want a hosted cloud service sweeping hundreds of prompts on a schedule with zero local setup.

</details>

## Docs & Feedback

* [Skill Specification](plugin/skills/ai-search-visibility-check/SKILL.md) · [Local App Guide](docs/getting-started.md) · [Compare vs Profound / Otterly / Peec](docs/comparisons/profound-otterly-ai-peec-ai-alternatives.md) · [API & Data Contracts](docs/API/OPENGEO-CONTRACTS.md) · [简体中文](README.zh-CN.md)
* Bug reports or suggestions: [Open an issue](https://github.com/cooleryu/opengeo/issues/new). Maintained by [cooleryu](https://github.com/cooleryu).

<sub>OpenGEO is maintained at github.com/cooleryu/opengeo and is not affiliated with Pupok462/open-geo, opengeo.work, the OpenGEO browser extension, or OSGeo OpenGeo Suite.</sub>
