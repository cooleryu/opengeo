<div align="center">

<p align="center"><img src="docs/images/opengeo-logo.png" width="72" height="72" alt="OpenGEO" /></p>

# OpenGEO

### See if ChatGPT and Google AI recommend your product, why they pick competitors instead, and what to fix.

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111827?style=flat-square" alt="MIT License" /></a>
  <a href="https://www.skills.sh/cooleryu/opengeo/ai-search-visibility-check"><img src="https://img.shields.io/badge/skills.sh-ai--search--visibility--check-0f766e?style=flat-square" alt="skills.sh" /></a>
  <img src="https://img.shields.io/badge/agents-Cursor%20%7C%20Claude%20Code%20%7C%20Codex-334155?style=flat-square" alt="Supported Agents" />
  <a href="https://getopengeo.com"><img src="https://img.shields.io/badge/web%20check-getopengeo.com-2563eb?style=flat-square" alt="Live Web Check" /></a>
</p>

OpenGEO ([getopengeo.com](https://getopengeo.com)) is a free, MIT open-source **AI search visibility (GEO) tool** and coding-agent skill for **Claude Code**, **Codex**, and **Cursor**, with an optional local dashboard. It checks AI crawler access, captures real ChatGPT and Google AI answers in a clean browser with no extra LLM API key, compares cited competitor pages, and drafts verified page fixes (distinct from geospatial OpenGeo Suite software).

**[Try Web Check (No Install)](https://getopengeo.com)** · **[19 GEO Tools Compared](https://getopengeo.com/compare)** · **[Free Tools (2026)](https://getopengeo.com/free-ai-visibility-tools)** · **[Sample Report (Notion.so)](https://getopengeo.com/report)** · **[简体中文](README.zh-CN.md)**

</div>

---

## Start in 30 seconds

**1. Install once**

```bash
npx skills add cooleryu/opengeo
```

**2. Ask Cursor, Claude Code, or Codex**

> `Check if ChatGPT and Google AI recommend https://yourdomain.com`

> [!TIP]
> Runs locally in a separate clean browser window. Never touches your personal Chrome profile or edits your code without asking.

https://github.com/user-attachments/assets/77d2faba-4611-4c35-892c-4c61131ac7de

<p align="center">
  <em>45-second walkthrough · <a href="https://getopengeo.com">Try the web check without installing</a> · <a href="https://getopengeo.com/report">Browse a sample report (Notion.so)</a></em>
</p>

---

## What you get

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>1. 10-second site check</strong><br><br>
      Checks right away if AI search bots are blocked or if pricing and key facts are hidden behind JavaScript.
    </td>
    <td width="50%" valign="top">
      <strong>2. Real ChatGPT &amp; Google AI answers</strong><br><br>
      Asks real buyer questions in a real browser (not model APIs) and shows mentions, site links, and winning rivals.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>3. Cited competitor gaps, zero SEO fluff</strong><br><br>
      Compares the exact pages AI cited against yours and drops busywork that even the winning pages do not use.
    </td>
    <td width="50%" valign="top">
      <strong>4. Ready-to-review fixes &amp; re-tests</strong><br><br>
      Suggests page edits and missing comparison lists, verifies your live deploy, and re-runs the same prompts later.
    </td>
  </tr>
</table>

## Why OpenGEO?

| Instead of... | OpenGEO gives you... |
| --- | --- |
| **$29 to $499+/mo black-box dashboards** | Free MIT open source running locally on your own machine |
| **Model API guesses or manual copy-pasting** | Real ChatGPT & Google AI Overviews answers in a clean browser |
| **Generic SEO checklists** | Full saved answers, cited rival URLs, and evidence-backed edits |

---

## Optional Local Dashboard

Want saved history and a visual dashboard alongside the skill? Start the local web app (Node.js 24):

```bash
git clone https://github.com/cooleryu/opengeo.git && cd opengeo
npm install
npm run dev
```

Open `http://localhost:4327`. When it is running, the skill syncs results directly into your local dashboard with no extra API key.

<p align="center">
  <img src="docs/images/overview-en.png" alt="OpenGEO overview screen showing brand mentions, site citations, ChatGPT vs Google breakdown, and monitored buyer questions" width="100%" />
  <br>
  <em>Overview dashboard: track brand mentions and website citations separately across ChatGPT and Google.</em>
</p>

<p align="center">
  <img src="docs/images/question-answer-en.png" alt="OpenGEO prompt detail showing the buyer question, real ChatGPT and Google AI answers, whether you were mentioned or linked, and named competitors" width="100%" />
  <br>
  <em>Click any question to inspect the full answer, whether you were mentioned or linked, and the competitors recommended instead.</em>
</p>

---

## Technical Details & FAQ

<details>
<summary><strong>How it works under the hood</strong></summary>

<br>

| Stage | What runs |
| --- | --- |
| **1. Site check (10s)** | Fetches your page and `robots.txt` for AI search bots (`OAI-SearchBot`, `Googlebot`, `PerplexityBot`, `Claude-SearchBot`), WAF/403 blocks, static HTML gaps, `noindex`, and canonicals. |
| **2. Browser capture** | Drives your desktop Chrome, Edge, Chromium, or Brave over local CDP in ChatGPT Temporary Chat and Google AI Overviews, pausing cleanly on sign-in or verification. |
| **3. Rival diff** | Compares raw HTML and JS-rendered HTML of your pages against the exact competitor pages AI cited. |
| **4. Independent review** | Runs a 6-check pass strictly against raw saved evidence to reject unsupported claims and placebo tweaks. |
| **5. Verify & re-test** | Checks live URLs after deploy (`verify`) and compares two capture rounds on identical prompts (`diff`). |

> [!NOTE]
> Prefer not to use `npx skills`? Clone this repo and point your agent to [plugin/skills/ai-search-visibility-check/SKILL.md](plugin/skills/ai-search-visibility-check/SKILL.md).

</details>

<br>

<details>
<summary><strong>Requirements &amp; supported AI engines</strong></summary>

<br>

| Item | Details |
| --- | --- |
| **Agent Skill** | **Node.js 22+** with zero npm dependencies (Cursor, Claude Code, Codex, Antigravity). |
| **Browser Capture** | Needs a desktop graphical session (macOS, Linux, Windows) with Chrome, Edge, Chromium, or Brave. Step 1 works anywhere including SSH/CI. |
| **Local Dashboard** | **Node.js 24** and npm (no Docker, no cloud account). |
| **AI Engines** | Automated capture covers **ChatGPT** (Temporary Chat) and **Google AI Overviews** (AI Mode tab is not collected automatically). Gemini, Perplexity, and Copilot support manual paste in the local app. |
| **Not a fit if** | You want a hosted cloud service sweeping hundreds of prompts on a schedule with zero local setup. |

</details>

<br>

<details>
<summary><strong>Privacy, browser safety &amp; API keys</strong></summary>

<br>

| Topic | Guarantee |
| --- | --- |
| **Local data** | All answers, snapshots, and history stay on your machine and are never uploaded to any OpenGEO server. |
| **Browser profiles** | Skill (`~/.opengeo-check/profile`) and local app (`data/browser-profile/`) each use an isolated profile and never open your personal Chrome. Delete the folder anytime to wipe sign-ins. |
| **API keys** | Driving OpenGEO from your coding agent needs no extra API key. An optional provider key in Settings is only used if you run analysis inside the web UI alone. |
| **Human approval** | Never bypasses CAPTCHAs or login walls, and never modifies or publishes files in your repo without your confirmation. |

</details>

---

## Docs & Feedback

* [Skill Specification](plugin/skills/ai-search-visibility-check/SKILL.md) · [Local App Guide](docs/getting-started.md) · [Compare vs Profound / Otterly / Peec](docs/comparisons/profound-otterly-ai-peec-ai-alternatives.md) · [API & Data Contracts](docs/API/OPENGEO-CONTRACTS.md) · [简体中文](README.zh-CN.md)
* Bug reports or suggestions: [Open an issue](https://github.com/cooleryu/opengeo/issues/new). Maintained by [cooleryu](https://github.com/cooleryu).
* Community & Acknowledgments: [LINUX DO](https://linux.do/)

<sub>OpenGEO is maintained at github.com/cooleryu/opengeo and is not affiliated with Pupok462/open-geo, opengeo.work, the OpenGEO browser extension, or OSGeo OpenGeo Suite.</sub>
