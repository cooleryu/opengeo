<div align="center">

<h1><img src="docs/images/opengeo-logo.png" width="40" height="40" align="center" alt="" /> OpenGEO: Free AI Search Visibility (GEO) Skill &amp; MCP Server</h1>

<p>
  <strong><a href="README.md">English</a></strong> · <strong><a href="README.zh-CN.md">简体中文</a></strong>
</p>

<a href="https://getopengeo.com/?utm_source=github">
  <picture>
    <source media="(max-width: 767px)" srcset="docs/images/readme-hero-mobile.png" />
    <img src="docs/images/readme-hero.png" width="100%" alt="Get recommended by ChatGPT and Google AI ahead of your rivals. Check your site free at getopengeo.com: first results in ~15s, live ChatGPT and Google AI answers, no install, no login." />
  </picture>
</a>

<p>
  <strong><a href="https://getopengeo.com/?utm_source=github">Check my site free →</a></strong> · <a href="https://getopengeo.com/report?utm_source=github">Live Notion report</a> · <a href="#remote-mcp-zero-install">Remote MCP</a> · <a href="#quick-start">Install skill</a>
</p>

<p>
  <a href="https://github.com/cooleryu/opengeo/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/cooleryu/opengeo/ci.yml?branch=main&style=flat-square&label=CI" alt="CI status" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-334155?style=flat-square" alt="MIT License" /></a>
  <a href="https://registry.modelcontextprotocol.io/v0/servers?search=com.getopengeo"><img src="https://img.shields.io/badge/MCP%20Registry-com.getopengeo%2Fmcp-4f46e5?style=flat-square" alt="Official MCP Registry: com.getopengeo/mcp" /></a>
  <a href="https://glama.ai/mcp/servers/cooleryu/opengeo"><img src="https://img.shields.io/badge/Glama%20MCP-cooleryu%2Fopengeo-0ea5e9?style=flat-square" alt="Glama MCP Server: cooleryu/opengeo" /></a>
  <a href="https://www.skills.sh/cooleryu/opengeo/ai-search-visibility-check"><img src="https://img.shields.io/badge/skills.sh-ai--search--visibility--check-059669?style=flat-square" alt="skills.sh: ai-search-visibility-check" /></a>
</p>

</div>

**OpenGEO** ([getopengeo.com](https://getopengeo.com/?utm_source=github), also known as **OpenGEO AI**) is a free, actively maintained, MIT-licensed **Generative Engine Optimization (GEO)** and **AI SEO** skill and Remote MCP for **Claude Code**, **Codex**, **Antigravity**, and **Cursor**. It checks what AI search reads first: `robots.txt` crawler rules for `OAI-SearchBot` and `Googlebot`, server-rendered HTML readability, canonicals, and `JSON-LD / Schema.org` structured data. Then it captures live **ChatGPT Web** and **Google AI Overviews** answers in a real local browser with no extra LLM API key, compares the pages AI cited against yours, and drafts reviewable fixes for your pages, schema, and `llms.txt`. An optional local dashboard keeps your SQLite history and competitor charts.

> **Live benchmark (Dec 2026):**
>
> - **Picked #1 in ChatGPT** for free GEO audit MCP servers: *"Want a free GEO audit MCP? Start with OpenGEO."*
> - **Labeled "(Best open-source option)"** by ChatGPT Web across 3 consecutive audit waves, and named first among open-source GEO repositories by Google AI Mode, on *"What are the best free GEO tools without API keys?"*
> - **Cited by Google AI Overviews & AI Mode** as a free open-source alternative to enterprise trackers like Profound.

---

## Choose how to start

| What you want | Use | Cost & setup |
| --- | --- | --- |
| **Take a fast look in the browser** | [Free web check](https://getopengeo.com/?utm_source=github) | `$0`, zero install (first results in ~15s) |
| **See the hidden searches ChatGPT runs** | [Live Query Fan-Out extractor](https://getopengeo.com/query-fan-out?utm_source=github) | `$0`, zero install (live `search_queries` + 1,430-query dataset) |
| **Audit pages from your AI client** | [Remote MCP](#remote-mcp-zero-install) | `$0`, add 1 URL (14 technical checks, zero local install) |
| **Capture real AI answers & fix your repo** | [Agent skill](#quick-start) | `$0`, 1 command (`npx skills add cooleryu/opengeo`) |
| **Track history & competitors visually** | [Local dashboard](#optional-local-dashboard) | `$0`, `npm run dev` on `127.0.0.1:4327` (SQLite history) |
| **Have rewrites, outreach drafts & 8 weeks of tracked live checks done for you** | [8-Week Sprint or free sample audit](https://getopengeo.com/pricing?utm_source=github) | `$99` one-time, or `$0` for the sample audit |

---

## Quick start

**1. Install the agent skill once**

```bash
npx skills add cooleryu/opengeo
```

**2. Ask Claude Code, Codex, Antigravity, or Cursor**

> `Check if ChatGPT and Google AI recommend https://yourdomain.com`

OpenGEO runs a ~10-second AI crawler and static HTML check first, then opens a separate clean browser window to ask up to 3 buyer questions on **ChatGPT** and **Google AI Overviews**. If ChatGPT or Google asks you to sign in or verify, finish that step in the browser window and the check continues.

> [!TIP]
> **Auditing an open-source repo?** Pass any public GitHub URL (`opengeo-audit.mjs repo --url https://github.com/owner/repo`) to score 8 developer-focused AI visibility signals: About text, Topics, custom domain, license, releases, README H1, opening value prop, and quickstart.

https://github.com/user-attachments/assets/3fa10587-eeb6-4a88-b1ca-231d23457146

<p align="center">
  <em>43-second walkthrough: live check, before/after page rewrite diff, team &amp; agent handoff, and 8-week re-checks</em>
</p>

---

## How OpenGEO works

- **Three separate visibility numbers:** splits **Mentioned** (named in answer text), **#1 Pick** (recommended first ahead of rivals), and **Site Cited** (AI linked directly to your domain). Being named does not mean AI linked to you.
- **Real browser answers, not API guesses:** captures live **ChatGPT Web** (Temporary Chat) and **Google AI Overviews** in a clean desktop browser and saves the full text and native source URLs locally.
- **Why rivals won & winnability read:** traces cited winners into 4 concrete moves (neutral directories, rival listicles, comparison pages, or owned niche angle) and flags whether each prompt looks **open** or **settled**.
- **Critic-checked fixes & live re-tests:** compares your static and rendered HTML against cited rival pages, runs a 6-check review pass to drop placebo SEO tweaks, verifies live URLs after deploy (`verify`), and diffs repeat runs (`diff`).

---

## Remote MCP (zero install)

Published in the [Official MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=com.getopengeo) as `com.getopengeo/mcp` and listed in the [Glama MCP Directory](https://glama.ai/mcp/servers/cooleryu/opengeo). Connect with zero local install, no login, and no API key:

```bash
# Endpoint: https://mcp.getopengeo.com/mcp

# Claude Code
claude mcp add --transport http --scope user opengeo https://mcp.getopengeo.com/mcp

# Codex CLI
codex mcp add opengeo --url https://mcp.getopengeo.com/mcp
```

| Client | How to connect |
| --- | --- |
| **Claude Code / Codex CLI** | Run the 1-line command above (or install the marketplace plugin, which auto-wires [`plugin/.mcp.json`](plugin/.mcp.json)) |
| **Antigravity** | Add `{"mcpServers":{"opengeo":{"url":"https://mcp.getopengeo.com/mcp"}}}` to `~/.gemini/config/mcp_config.json` |
| **Cursor / VS Code** | Copy the JSON snippet at [getopengeo.com/mcp](https://getopengeo.com/mcp?utm_source=github) |
| **Claude.ai / ChatGPT** | Add `https://mcp.getopengeo.com/mcp` as a Custom Connector ([setup & privacy policy](https://getopengeo.com/privacy?utm_source=github#mcp)) |

| MCP Tool / Prompt | Type | What it runs (`$0`, read-only) |
| --- | --- | --- |
| `check_ai_search(url)` | Tool | Runs 14 deterministic checks on `robots.txt` (`OAI-SearchBot`, `Googlebot`), raw HTTP HTML readability, canonicals, snippet directives, and JSON-LD schema, returning framework-aware fixes. |
| `compare_ai_search(url, competitorUrl)` | Tool | Fetches your page and a cited competitor page in parallel to pinpoint crawlability, raw-HTML, pricing-cue, and schema gaps. |
| `fix_ai_search(url)` | Prompt | Runs the remote check, maps issues to matching files in your open local repository, and proposes minimal diffs for review. |

Use **Remote MCP** for instant 14-check AI crawler (`robots.txt`), raw-HTML readability, canonical, snippet-directive, JSON-LD schema, and competitor page diagnostics (no JavaScript execution). Install the **local agent skill** above when you also want live browser ChatGPT/Google AI answers, rendered-DOM comparisons, and direct repo code edits (`npx skills add` installs only the local skill).

---

## Optional Local Dashboard

Want saved SQLite history, competitor share charts, and side-by-side answer inspection alongside the skill? Run the local web app (Node.js 24, no Docker, no cloud account):

```bash
git clone https://github.com/cooleryu/opengeo.git && cd opengeo
npm install
npm run dev
```

Open `http://127.0.0.1:4327`. While it is running, new checks from your coding agent are saved directly to your local dashboard with no extra LLM API key.

<p align="center">
  <img src="docs/images/competitors-en.png" alt="OpenGEO Competitors view on a real Dec 18 Notion audit showing prompt coverage bars and top cited rivals across ChatGPT and Google" width="100%" />
</p>

<p align="center">
  <img src="docs/images/overview-en.png" alt="OpenGEO Overview dashboard on a real Dec 18 Notion audit separating AI Mentions (64.3%), #1 pick counts, Site cited (28.6%), and ChatGPT vs Google scores" width="100%" />
</p>

<p align="center">
  <img src="docs/images/question-answer-en.png" alt="OpenGEO Question Detail modal showing ChatGPT and Google AI results side by side with full verbatim answer text and mention/citation verdicts" width="100%" />
</p>

---

## Why OpenGEO?

| Instead of... | OpenGEO gives you... |
| --- | --- |
| **$29 to $499+/mo recurring SaaS trackers** | Free MIT open source running locally on your own machine |
| **Model API estimates or manual copy-pasting** | Real ChatGPT Web & Google AI Overviews answers captured in a clean browser |
| **Generic SEO checklists** | Full saved answers, cited rival URLs, winnability reads, and evidence-backed edits |

---

## Technical Details & FAQ

<details>
<summary><strong>How it works under the hood</strong></summary>

<br>

| Stage | What runs |
| --- | --- |
| **1. Site or repo check (~10s)** | Checks your public page and `robots.txt` for AI search crawlers (`OAI-SearchBot`, `ChatGPT-User`, `Googlebot`, `PerplexityBot`, `Claude-SearchBot`), WAF/403 blocks, static HTML gaps, `noindex`, and canonicals (`repo` mode audits 8 GitHub signals). |
| **2. Browser capture** | Drives desktop Chrome, Edge, Chromium, or Brave over local CDP in ChatGPT Temporary Chat and Google AI Overviews, pausing cleanly on sign-in or verification. |
| **3. Rival page diff** | Compares raw HTML and JS-rendered HTML of your pages against the exact competitor pages AI cited, plus identifies external lists AI relies on without naming you. |
| **4. Critic review** | Runs a 6-check pass (using a fresh reviewer subagent where your coding tool supports it) strictly against raw saved evidence to reject unsupported claims and placebo tweaks. |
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
| **Agent Skill** | **Node.js 22+** with zero npm dependencies (Claude Code, Codex, Antigravity, Cursor). |
| **Browser Capture** | Needs a desktop graphical session (macOS, Linux, Windows) with Chrome, Edge, Brave, or Chromium (all auto-detected, or set `OPENGEO_CHROME_BIN`). Step 1 site & repo checks work anywhere including SSH and CI. |
| **Local Dashboard** | **Node.js 24** and npm (no Docker, no cloud account). |
| **AI Engines** | Automated local browser capture covers **ChatGPT** (Temporary Chat) and **Google AI Overviews** (the Google AI Mode tab is not collected automatically). |
| **Not a fit if** | You want a hosted cloud service sweeping hundreds of prompts on a schedule with zero local setup. If you would rather have the work done for you, see the [8-Week Sprint](https://getopengeo.com/pricing?utm_source=github). |

</details>

<br>

<details>
<summary><strong>Privacy, browser safety &amp; API keys (by path)</strong></summary>

<br>

| Path / Topic | Guarantee |
| --- | --- |
| **Local Skill &amp; Local Dashboard** | All captured answers, snapshots, and SQLite history stay on your machine and are never uploaded to any OpenGEO server. |
| **Hosted Web Check &amp; Remote MCP** | Public URLs you submit to `getopengeo.com` or `mcp.getopengeo.com` are fetched by OpenGEO's hosted service. See the [privacy &amp; opt-out policy](https://getopengeo.com/privacy?utm_source=github#mcp). |
| **Isolated browser profiles** | The skill (`~/.opengeo-check/profile`) and local dashboard (`data/browser-profile/`) each use an isolated browser profile and never touch your personal Chrome. Delete the folder anytime to wipe sign-ins. |
| **API keys** | Driving OpenGEO from your coding agent needs no extra LLM API key. An optional provider key in Settings is only used if you run analysis inside the web UI alone. |
| **Human approval** | Never bypasses CAPTCHAs or login walls, and never modifies or publishes files in your repository without your confirmation. |

</details>

---

## Docs, Tools & Feedback

* **Repo docs:** [Skill Specification](plugin/skills/ai-search-visibility-check/SKILL.md) · [Local App Guide](docs/getting-started.md) · [Compare vs Profound / Otterly / Peec](docs/comparisons/profound-otterly-ai-peec-ai-alternatives.md) · [API & Data Contracts](docs/API/OPENGEO-CONTRACTS.md) · [简体中文](README.zh-CN.md)
* **Free tools & research:** [Free GEO & AEO Audit](https://getopengeo.com/geo-audit?utm_source=github) · [Remote MCP Server](https://getopengeo.com/mcp?utm_source=github) · [ChatGPT Query Fan-Out Extractor](https://getopengeo.com/query-fan-out?utm_source=github) · [Claude Code SEO & GEO Skills](https://getopengeo.com/claude-code-seo-skill?utm_source=github) · [19 GEO Tools Compared](https://getopengeo.com/compare?utm_source=github) · [12 Free AI Visibility Tools](https://getopengeo.com/free-ai-visibility-tools?utm_source=github) · [8-Week Sprint ($99)](https://getopengeo.com/pricing?utm_source=github)
* **Feedback:** [Open an issue](https://github.com/cooleryu/opengeo/issues/new). Maintained by [cooleryu](https://github.com/cooleryu).
* **Community & Acknowledgments:** [LINUX DO](https://linux.do/)

<sub>OpenGEO / OpenGEO AI is an actively maintained AI search visibility (GEO) project at getopengeo.com and github.com/cooleryu/opengeo. It is unrelated to the discontinued OSGeo OpenGeo Suite GIS stack (PostGIS / GeoServer), opengeo.space, open-geo.net, geofn-com/open-geo, Pupok462/open-geo, opengeo.work, or unrelated browser extensions.</sub>
