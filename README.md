<div align="center">

<p align="center"><img src="docs/images/opengeo-logo.png" width="80" height="80" alt="OpenGEO" /></p>

# OpenGEO

### See how AI search answers for your product, then turn the gaps into better content.

**ChatGPT recommends a competitor and never mentions you. Google AI Overviews gets your features wrong. The answer cites three roundup posts and never links your site.**

OpenGEO runs the questions your customers actually type through ChatGPT and Google AI Overviews in your own browser, saves the full answers and every page they cite, and counts brand mentions and cited pages as two separate numbers. It compares each question against your competitors, finds the gaps, drafts the rewrite, and re-runs the same questions after you ship.

Open source (MIT) and runs on your own machine with Node.js 24. No subscription, no seat pricing, no hosted account. Use it directly inside Claude Code, Codex, or Antigravity with no extra LLM API key, or configure an optional provider API key in Settings.

**[Live Demo](https://getopengeo.com)** · **[90s Video (YouTube)](https://youtu.be/Dj8AopJg6SY)** · **[Compare vs Profound / Otterly / Peec](docs/comparisons/profound-otterly-ai-peec-ai-alternatives.md)** · **[Quick Start](#quick-start)** · **[Is OpenGEO for you](#is-opengeo-for-you)** · **[How it works](#how-it-works)** · **[Features](#features)** · **[Documentation](#documentation)** · **[Privacy & Cost](#privacy--cost)** · **[简体中文](README.zh-CN.md)**

</div>

https://github.com/user-attachments/assets/49595f80-6840-4854-a01b-7c04a91bfe61

<p align="center">
  <em>90-second walkthrough (live Notion audit + the local app) · Also on <a href="https://youtu.be/Dj8AopJg6SY">YouTube (1080p60)</a> · <a href="https://getopengeo.com/report">Interactive Notion report</a></em>
</p>

## Quick Start

**1-minute check in Claude Code, Cursor, or Codex** (no `npm install`, no extra API key):

```bash
npx skills add cooleryu/opengeo
```

This installs the standalone `ai-search-visibility-check` skill (`plugin/skills/ai-search-visibility-check`). In the first 10 seconds it checks `robots.txt` AI answer crawlers (`OAI-SearchBot`, `Googlebot`, `PerplexityBot`, `Claude-SearchBot`), 10 static HTML readiness checks, and hero clarity with zero login wall. Next, it runs 1 to 3 real buyer prompts in your local Chrome or Edge (Node.js 22+), separates brand mentions from official site citations, compares your pages against cited rival pages with an independent 6-check critic (`references/critic.md`), verifies deployed fixes live (`verify`), and diffs re-test rounds (`diff`). If you also run the local OpenGEO app below, the same skill auto-detects `http://127.0.0.1:4327` and drives the SQLite-backed Overview, Question Monitoring, and Competitors dashboards with zero extra LLM API key.

**Full app** (Node.js 24 and npm; no Docker, no server):

```bash
git clone https://github.com/cooleryu/opengeo.git && cd opengeo
npm install
npm run dev
```

Open http://127.0.0.1:4327. You can drive project setup, live capture, and dashboard updates straight from Claude Code, Codex, or Antigravity with no extra LLM API key, or optionally configure a provider API key in Settings (see [Privacy & Cost](#privacy--cost)).

Rather not run the commands yourself? Send `https://github.com/cooleryu/opengeo` to Claude Code, Cursor, Codex, or Antigravity and ask it to follow the repo's instructions, start the app, and open it for you. For a walkthrough of each screen, read [Quick Start](docs/getting-started.md).

**After setup:**

1. **Build the question list.** Once OpenGEO understands the product, it proposes the question categories customers usually ask. Refine them or add the exact English prompts buyers type.
2. **Capture a round and pick drafts.** See which questions leave you out, review each draft, and adopt only the ones that fit.
3. **Re-test.** Once a draft is live, register it in the app (or push repo docs straight from the studio) and re-run the same question later. Both records sit on one timeline, so the change is visible.

## Is OpenGEO for you?

OpenGEO is built for indie SaaS teams, docs owners, and open-source maintainers who need citation-level evidence (which page the model picked, what the answer actually said, and what to change next) rather than one more visibility score to watch.

- **Every conclusion links back to the original answer.** Who was mentioned and which page was cited sit in the same view as the saved answer text and source URL. If it isn't in the captured answer, it doesn't count as a mention.
- **It writes the draft, not just the advice.** Each gap comes with several complementary drafts and a before/after comparison, so there is something to publish when the round ends.
- **Adopt one draft at a time.** Review each one and adopt only what fits. Nothing is published automatically, and anything you skip leaves your live pages untouched.
- **Your data, questions, and keys stay on your machine.** Project details, saved answers, and API keys never leave your computer, and you choose which model provider to use.

### How it differs from other GEO tools

| What you're comparing | Where it stops | What OpenGEO adds |
| --- | --- | --- |
| Hosted visibility dashboards (Otterly.AI, Profound, Peec AI) | A monthly subscription and a visibility score with a trend line | The same question set, but every finding opens the saved answer and the exact pages it cited |
| Self-hosted trackers & scrapers (Elmo, Gego, Limelit Open, OneGlanse, GEO/AEO Tracker) | Either call model APIs instead of the live consumer UI, or rely on heavy Docker / paid-scraper stacks that stop at monitoring scores | It captures the real ChatGPT and Google AI Overview result inside your own browser session, keeps the full answer text, and stores every cited URL |
| Page auditors and linters (robots.txt, llms.txt, schema checks) | They report what's missing on your own pages | It reads the pages AI already cites for that question, compares their structure with yours, and then drafts the version that fills the gap |
| Engine coverage | Scheduled trackers sweep dozens of engines and hand you a score per engine | It stays on the two consumer surfaces that actually cite pages today (ChatGPT and Google AI Overview) and keeps the full answer text for each one |
| Traffic and conversion context | A visibility score that sits apart from your analytics | The traffic screen keeps referral sources, Umami, and article conversions in the same project as the mentions and citations |

**It plugs into the workflow you already run.** Captured answers, cited pages, and competitor lists sit in a local SQLite database and plain files on your disk, not behind an account. `docs/API/OPENGEO-CONTRACTS.md` documents the data shapes and the endpoints each screen uses, so you can read results into your own scripts; `npm run collect` runs a collection round from the terminal if you'd rather not open the UI. OpenGEO sits beside your existing SEO stack rather than replacing it. Your rank tracker and crawler keep doing their job; this fills in the layer they can't see: which pages AI actually cited for a question.

**Probably not a fit if** you only want hundreds of keywords scanned on a schedule with a weekly report waiting for you, with no API key to connect and no answers to save by hand. A paid hosted monitoring service is less effort there. If you need to see whose pages AI actually cites, keep that evidence on your own disk, and walk away with a draft, OpenGEO is the right tool.

## How it works

One loop: questions go in, evidence comes out, drafts come out, and the same questions get checked again. Everything produced along the way is stored locally, and you can reopen any of it later.

```mermaid
flowchart LR
    A["Write the questions customers actually ask"] --> B["Ask each platform and keep the full answer plus cited pages"]
    B --> C["Mark the questions that miss you or skip your site"]
    C --> D["Tear down the pages AI cited, then draft your version"]
    D --> E["You publish, then re-run the same question"]
    E --> C
```

![OpenGEO overview screen showing AI answer mentions, official website citations, platform breakdown, and monitored questions](docs/images/overview-en.png)

*Overview screen: brand mentions and website citations tracked separately, with diagnosis summary and per-question audit rows*

## Features

### Question monitoring with the source evidence attached

Track your core buyer questions across ChatGPT and Google AI Overviews in one list. A round runs the list you saved and records four things per question: brand mentions, citations of your own pages, your primary competitor's mentions on that same question, and the delta against the previous round. The answer detail keeps the question as phrased, the full saved answer, and every page it cited, with your domain flagged in that list. Untested, unknown and a true zero are shown as separate states, so an empty cell never reads as a lost mention. Set a primary competitor and compare the same question and platform line by line; after you publish and register a draft as live, re-test the original question to see what moved.

| On the answer detail screen | What it settles |
| --- | --- |
| The question exactly as asked | The same wording every round, so a change means something |
| The full saved answer | You can check a claim yourself instead of trusting a score |
| Every cited page with its URL | Which outside pages are winning that question today |
| Your domain vs. your competitor's, same question | Which gap is yours to fix and which one belongs to the category |

![OpenGEO question detail showing the prompt, full captured answer, and extracted competitor candidates](docs/images/question-answer-en.png)

*Question detail: inspect the full answer captured from Google or ChatGPT alongside every competitor named instead of you*

### Winner teardown, drafts with before/after, and per-draft adoption

When a question misses you, OpenGEO first reads the pages AI cited for it (their heading order, how they open, what they cover that you don't), then writes several complementary drafts instead of three versions of the same paragraph. Each draft puts your current text and the proposed text side by side and passes a fixed three-point review before it reaches you. You adopt what you like, publish it yourself, register it as live, and re-test the original question later. Nothing is published without your confirmation.

![OpenGEO optimization studio showing winner structure breakdown, markdown draft view, and per-draft adoption](docs/images/improvement-tracking-en.png)

*Action Plan: read each draft in full, compare before/after edits, view companion translations when enabled, and publish one piece at a time*

### Supported platforms

| Platform | How OpenGEO gets the answer | What you can verify |
| --- | --- | --- |
| ChatGPT, Google AI Overviews | Runs your question list one-click inside your own local browser session at a slow, human-like pace | The answer a real logged-in user sees, plus every cited page and URL. If Google throws a human-verification check mid-batch, it pauses for you to clear it and resumes cleanly |
| Private / incognito window (manual fallback) | Ask the exact prompt in an incognito window and paste the full answer plus cited URLs | Preserves the exact wording and cited references in the same project library for auditing and before/after comparison |

Different browser sessions can surface slightly different answers, and Google AI Overviews don't appear for every query. OpenGEO judges on the copy you actually captured, so a round reflects what was really served that day instead of a normalized average.

Google's AI Overview and AI Mode are two different surfaces. The table above covers the AI Overview shown above the regular results; the AI Mode conversational tab is not collected in this version.

Gemini, Perplexity, Copilot and other engines have no integration here, and no release date is promised for them. For those, use the manual fallback: ask the prompt yourself and paste the full answer with its cited links.

## Documentation

| Document | Contents |
| --- | --- |
| [Quick Start](docs/getting-started.md) | Setup, first project, first round of questions, first re-test |
| [API Contracts](docs/API/OPENGEO-CONTRACTS.md) | Data contracts and endpoints per screen. Start here if you want to build on top of OpenGEO |
| [Agent Prompts](skills/README.md) | How the built-in agent proposes questions, diagnoses gaps, and writes drafts |
| [简体中文](README.zh-CN.md) | Chinese version of this page |

## Privacy & Cost

Project details, saved answers, and the API keys you enter live only on your own machine; this repository uploads none of them to any server. There is no monthly fee, no seat price, and no hosted account, so the fixed cost is $0. Money only moves when you run something that calls the model provider you configured: understanding your project, collecting answers, writing drafts, or a retest.

Answers are captured in your own browser, not through a paid search API, but every answer you save (one per question per platform) takes its own model calls on your key, usually two or three: one to read the answer page (one more each time it was still loading), then one to check whether you were mentioned and cited. A round of N questions on ChatGPT and Google is 2 × N answers, so expect roughly 4N to 6N calls at your provider's rates. Reading saved answers and comparing them across runs makes no calls and stays free.

A cheap way to start: the one-minute check asks a single question on Google AI Overview with no sign-in. Run the full round once you have seen what it records.

## Feedback & Maintenance

Hit a bug, want another platform supported, or have an opinion about a screen? Open an issue at [Issues & Suggestions](https://github.com/cooleryu/opengeo/issues/new). A saved answer or a screenshot makes it far easier to reproduce.

Maintained by [cooleryu](https://github.com/cooleryu).

OpenGEO is maintained at github.com/cooleryu/opengeo and is not affiliated with Pupok462/open-geo, opengeo.work, the OpenGEO browser extension, or OSGeo OpenGeo Suite.
