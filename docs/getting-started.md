# Getting Started: Run OpenGEO Locally for ChatGPT and Google AI Overviews

[简体中文](getting-started.zh-CN.md)

Ask ChatGPT or Google AI Overviews which tools solve a problem in your category, and buyers act on the first few names and cited links returned. Model API calls rarely match what a real buyer sees in a browser, and editing pages without saving the exact before-and-after answers turns visibility work into guesswork.

OpenGEO gives you two ways to run the same local measurement and improvement loop on your own machine:

1. **Path A (Recommended · Zero API Key via Coding Agent)**: Install the OpenGEO skill in **Claude Code**, **Codex**, **Antigravity**, or **Cursor**. Your coding agent checks AI crawler access in 10 seconds, captures real browser answers, compares cited rival pages against yours, and helps you edit your repository directly. An optional local dashboard keeps your visual history.
2. **Path B (Standalone Local Web App · Optional Model API Key)**: Run the local web app on `http://127.0.0.1:4327`, create a project at `/new` (manually without an API key, or with an optional model key for automatic site analysis and prompt proposals), collect live browser answers, and track changes across **Overview**, **Questions**, and **Competitors**.

```mermaid
flowchart LR
    A["1. Check site access or create project"] --> B["2. Lock 1 to 8 buyer questions"]
    B --> C["3. Capture real ChatGPT & Google AI answers"]
    C --> D["4. Inspect cited rivals & fix gaps in your repo"]
    D --> E["5. Re-run identical prompts & compare 3 metrics"]
```

---

## Path A (Recommended): Zero API Key via Coding Agent

If you already use **Claude Code**, **Codex**, **Antigravity**, or **Cursor**, you do not need any extra LLM API key. Requires **Node.js 22+** (zero npm dependencies) and Chrome, Edge, Chromium, or Brave on a desktop session for browser capture.

> **Want a technical audit before installing anything?** Connect the free Remote MCP at `https://mcp.getopengeo.com/mcp` and run 14 checks on `robots.txt`, raw HTML, canonicals, and JSON-LD from your AI client. See [client setup](../README.md#remote-mcp-zero-install), then add the skill below for live ChatGPT and Google AI answers.

### 1. Install the skill once

```bash
npx skills add cooleryu/opengeo
```

Prefer cloning directly? Clone this repository and point your coding agent to [`plugin/skills/ai-search-visibility-check/SKILL.md`](../plugin/skills/ai-search-visibility-check/SKILL.md).

### 2. Ask your coding agent to check your site

> `Check if ChatGPT and Google AI recommend https://yourdomain.com`

Your coding agent runs five deterministic stages locally:

| Stage | What runs on your machine |
| --- | --- |
| **1. 10-second readiness check** | Fetches your public page and `robots.txt` for AI search bots (`OAI-SearchBot`, `ChatGPT-User`, `Googlebot`, `PerplexityBot`, `Claude-SearchBot`), WAF/403 blocks, raw static HTML vs JavaScript-rendered HTML gaps, `noindex`, and canonical tags. |
| **2. Live browser capture** | Opens an isolated browser profile (`~/.opengeo-check/profile`) to ask real buyer questions in **ChatGPT** (Temporary Chat) and **Google AI Overviews**, saving full answer text and source links. |
| **3. Cited competitor comparison** | Compares raw HTML and rendered HTML of your pages against the exact external URLs AI cited instead of you. |
| **4. Repo fixes with human review** | Drafts concrete page or documentation updates directly in your repository for your review and confirmation before any commit or deploy. |
| **5. Live verify and round comparison** | Verifies deployed URLs (`verify`) and re-runs identical prompts later (`diff`) to compare results across rounds. |

### 3. Optional: Sync into the local visual dashboard

Want saved visual history alongside your coding agent? Start the local web app (**Node.js 24**):

```bash
git clone https://github.com/cooleryu/opengeo.git && cd opengeo
npm install
npm run dev
```

Open [http://127.0.0.1:4327](http://127.0.0.1:4327). While the local service is running, the coding-agent skill syncs your project, confirmed buyer questions, and captured answers straight into **Overview**, **Questions**, and **Competitors** with no extra API key.

---

## Path B: Standalone Local Web App (Optional Model API Key)

You can also run OpenGEO directly from the browser UI at [http://127.0.0.1:4327](http://127.0.0.1:4327) (**Node.js 24**, `npm install && npm run dev`).

### 1. Create a project at `/new`

Open `http://127.0.0.1:4327/new`. Choose either setup path:

- **Manual setup (no API key required)**: Enter your public **Website or GitHub URL**, **Product name** (auto-filled from the URL if left blank), **1 to 2 sentence positioning** (at least 5 characters), and **Target language** (`English` or `Simplified Chinese`). Click **Create Project & Add Questions** to save the project immediately with zero model calls and jump straight to **Questions** (`/?view=question-plan`).
- **Optional AI site analysis**: If you connect an AI model API key in `/new` or **Settings**, OpenGEO can read your public pages, summarize your product positioning, and propose up to 8 buyer questions automatically.

### 2. Confirm 1 to 8 buyer questions

In **Questions**, add or review the prompts real buyers ask when looking for a tool in your category, comparing alternatives, or looking up your brand by name:

- **Edit wording inline**: Click **Edit** on any candidate (or **Edit for next batch** on an active question) to refine wording inline without re-typing from scratch. Rewriting a prompt clears stale translations so future runs always measure your updated text.
- **Keep discovery prompts unbiased**: Category and problem prompts should not include your brand name or domain; use the **Brand** category for direct brand lookups.
- **Confirm batch**: Select 1 to 8 reviewed prompts and click **Confirm batch** to lock the prompt set for repeatable before-and-after measurement.

### 3. Capture real ChatGPT and Google AI Overviews answers

From **Overview**, run a 1-minute single-question check on Google AI Overviews or run the full round across **ChatGPT** and **Google**:

- **Deterministic DOM capture (0 model calls to read pages)**: The local collector extracts the rendered AI answer text and source links directly from the browser DOM in an isolated profile (`data/browser-profile/`).
- **1 model verdict call per AI answer (standalone mode only)**: When running without a coding agent, your configured model makes 1 structured call per captured AI answer to verify brand mentions, identity disambiguation, and named competitors. Ordinary Google web search results without an AI Overview make 0 model calls.
- **Supported engines**: Automated browser capture covers **ChatGPT** (Temporary Chat) and **Google AI Overviews** (the Google AI Mode tab is not collected automatically).

![OpenGEO overview screen showing brand mentions, website citations, platform breakdown, and monitored buyer questions](images/overview-en.png)

*Overview tracks brand mentions, website citations, and top-pick status across ChatGPT and Google.*

### 4. Inspect evidence across the three views and compare rounds

All results are organized into three focused views:

| View | What it answers |
| --- | --- |
| **Overview** | How often AI answers mention your brand, cite your primary website domain, and name you first (`#1 Pick`), plus side-by-side deltas across capture rounds. |
| **Questions** | Full saved answer text, cited source URLs, and platform status for every monitored buyer prompt, plus inline editing for future batches. |
| **Competitors** | Which rival products and external pages ChatGPT and Google AI Overviews recommend or cite instead of you. |

![OpenGEO prompt detail showing the buyer question, real ChatGPT and Google AI answers, whether you were mentioned or linked, and named competitors](images/question-answer-en.png)

*Question detail opens the exact saved AI answer, cited URLs, and named competitors for any prompt.*

After shipping documentation or website improvements, re-run the same confirmed prompt batch from **Overview**. OpenGEO compares the latest AI answer against the prior round on the exact same question, platform, and language across three independent metrics:

1. **Brand Mention**: Whether the AI answer names your product (excluding homonym collisions).
2. **Website Citation**: Whether the cited sources link directly to your primary website domain (tracked separately from GitHub repository links or third-party articles).
3. **Named First (`#1 Pick`)**: Whether your product is recommended first among alternatives, alongside newly gained or lost cited URLs.

---

## Privacy, Browser Profiles, Human Handoff, and Cost

| Topic | How OpenGEO handles it |
| --- | --- |
| **Local storage only** | Saved answers, HTML snapshots, SQLite records (`data/`), and optional provider keys stay on your machine. OpenGEO runs no cloud telemetry and uploads nothing to an OpenGEO server. |
| **Isolated browser profiles** | The coding-agent skill uses `~/.opengeo-check/profile` and the local web app uses `data/browser-profile/`. Neither opens or reads your personal daily Chrome profile. Delete either directory anytime to clear saved sign-ins. |
| **Human handoff on checks** | When ChatGPT or Google asks for sign-in or human verification, capture pauses cleanly without recording a false zero and hands control to you in the open browser window until you click resume. |
| **Transparent cost** | Browsing history, editing prompts, and DOM page extraction use **0 model calls**. Path A uses your coding agent with no extra API key. Path B calls your configured model only when you trigger site analysis, AI prompt generation, or the 1-call-per-AI-answer verdict check (at most 16 calls for 8 prompts across ChatGPT and Google AI Overviews). |

---

## Frequently Asked Questions

### Do I need an LLM API key to get started?

No. Path A runs end to end through Claude Code, Codex, Antigravity, or Cursor with zero extra API key. In Path B, `/new` also lets you create a project and manage questions manually without an API key; an API key in **Settings** is only needed if you want the web app itself to auto-analyze your site, generate prompt suggestions, or score captured answers without a coding agent.

### Why capture in a real browser instead of calling model APIs?

Consumer AI search products and raw model APIs use different retrieval pipelines, citation panels, and ranking logic. Capturing **ChatGPT** (Temporary Chat) and **Google AI Overviews** in a clean local browser records the exact answer text and source cards real buyers see, and re-testing through the same entry point keeps before-and-after comparisons accurate.

### How does OpenGEO compare with cloud SaaS dashboards and other open-source tools?

| Dimension | Manual checks + spreadsheet | Cloud monitoring SaaS (Otterly.AI, Peec AI, Profound) | Server-focused open source (Elmo, Gego, Limelit Open) | OpenGEO (Skill + Local Dashboard) |
| --- | --- | --- | --- | --- |
| **Price** | Free, high manual effort | Monthly subscription ($29 to $499+/mo) | Free software, self-hosted server | Free MIT open source on your own computer |
| **Collection engine** | Copy and paste by hand | Vendor cloud crawlers on a schedule | Server scripts or API polling | Local desktop browser (ChatGPT Temporary Chat + Google AI Overviews) |
| **Extra API key needed** | None | None (included in subscription) | Provider or search API keys required | None with a coding agent; optional model key for standalone web verdicts |
| **Fixing the gaps** | Manual guesswork | Analytics and trend charts | Mention and citation charts | Cited competitor HTML diff + repo fixes via your coding agent + 3-metric round comparison |
| **Best fit** | Quick one-time spot check | Marketing teams needing hands-off daily sweeps across hundreds of prompts | Engineering teams running scheduled server dashboards | Developers, founders, and content teams fixing specific pages and verifying real browser gains |

### How long after deploying changes should I re-run the prompt batch?

Search indexes and AI retrieval caches take time to recrawl updated pages. Use the `verify` check right after deployment to confirm crawlers and raw HTML expose your updated facts, then wait several days to a couple of weeks (or submit updated URLs in Google Search Console and IndexNow) before re-running the prompt batch to measure **Brand Mention**, **Website Citation**, and **Named First (`#1 Pick`)** changes.

### Does OpenGEO modify my repository or publish changes automatically?

Never. Neither the coding-agent skill nor the local web app commits, pushes, or deploys files without your explicit confirmation.

Questions or bug reports? Open an issue at [github.com/cooleryu/opengeo/issues/new](https://github.com/cooleryu/opengeo/issues/new).
