# Getting Started: Run OpenGEO Locally and Capture Your First ChatGPT + Google AI Overview Answers

[简体中文](getting-started.zh-CN.md)

Ask ChatGPT or Google AI Overviews which tools track brand visibility in AI answers, and you get a tidy list — Otterly, Peec AI, Profound, Ahrefs, Semrush — with their pages cited underneath. Your own repository is not in that answer, and nothing in your docs tells those assistants what you actually do.

That gap keeps working against you. Buyers who used to scroll a results page now ask an assistant and act on the first three names it returns, and the pages those models have already read are the pages that get quoted. Running the questions yourself, keeping the real answers, and fixing the pages that lose is how you get into that set.

This guide takes you from a fresh install to a first recorded round. By the end you will have a project built from your public links, real ChatGPT and Google AI Overview answers stored with their citation links, a read of the winner pages behind the questions that miss you, and a retest of the original question once a draft goes live.

## How it works

OpenGEO is a local workbench for one loop: ask the questions your customers ask AI search, keep the full answer and the pages it cited, find the questions where you are missing, and get a draft written for each gap. It runs on your own machine — the project profile, saved answers, and the keys you enter stay in local files and never leave your computer.

Four things to recognise before you click anything:

| Concept | What it is | Why you need it |
| --- | --- | --- |
| Your project profile | Your public homepage or repository page, plus a few sentences on who you serve and how you differ | The workbench reads it to understand your product; question generation and draft writing both depend on it |
| Customer questions | The phrases a buyer would type into an AI to find something like yours, compare alternatives, or look you up by name | One fixed list is what makes before-and-after answers comparable |
| Answer evidence | The full answer text saved after each question, plus the reference pages shown under it | You check conclusions against the original text instead of your memory |
| Winner breakdown, matching drafts, retest | A read of the externally cited pages that beat you, the draft written against them, and the same question asked again after you publish | Each change maps to something you can actually observe |

The loop in three moves: **create a project -> collect and compare answers -> break down the winners, adopt a draft, retest with the original question.**

```mermaid
flowchart LR
    A["List the questions customers actually ask"] --> B["Collect answers with their citation links"]
    B --> C["Spot questions that miss you or cite someone else"]
    C --> D["Read the cited winner pages and get matching drafts"]
    D --> E["Adopt one draft and publish it yourself"]
    E --> F["Ask the same question again on the same platform"]
```

## 1 · Launch the workbench and create a project

The quickest way to get the UI open is to hand the repository to the AI coding assistant you already use — Claude Code, Cursor, Codex and Antigravity all work. Paste `https://github.com/cooleryu/opengeo` and say: "follow the repo instructions, run it on my machine, and open the UI for me." It installs the dependencies, starts the local service, and gives you an address to open in your browser.

From there you stay in the browser. The first screen is the new-project form, and it asks for three things:

1. **Display language: English or Chinese.** Set it at the top of the form. Every analysis report, draft and UI label follows that choice afterwards, so pick the language you want to read results in. If your UI is in Chinese while you are targeting English readers, you can keep the workspace in Chinese and turn on the Chinese companion draft option alongside English deliverables.
2. **Project type: open-source project, or software or website.** This only changes how the generated questions are worded and angled — nothing else. You can change it later.
3. **A public link and a few sentences of positioning.** Your homepage, repository page or product site all work. Then describe who uses it, what problem it solves, and what makes it stronger than the alternatives. Those sentences drive everything downstream, so two minutes here pays for itself.

Click **Start analysis**. This step uses your analysis model; if none is set up yet, the form asks for one first and continues once you save it. It reads the public pages it can reach and shows you what it understood, then derives up to 8 core questions from a buyer's point of view: a direct brand search, a category recommendation, a specific scenario need, and a competitor comparison. Read them, cut what does not fit, and add a phrase customers have actually said to you. You never start from a blank page.

Pages behind a login cannot be read. The project stays in your list, so retry with a publicly reachable URL.

When the project is created you land on **Overview**, which answers two things only: do these answers mention you, and do the cited links include your domain. Mentions and citations are counted separately — being named in the prose and being cited as a source are different wins, and the workbench keeps them apart.

![Overview screen showing AI answer mentions, official website citations, platform breakdown, and monitored customer questions](images/overview-en.png)

*Live Overview screen — mentions and website citations are tracked separately across your core prompts, with the optimization summary right in the middle.*

<details><summary>Prefer to start from a terminal? (developer option)</summary>

Requires **Node.js 24**. From the repository root:

```sh
npm install
npm run dev
```

Then open [http://127.0.0.1:4327](http://127.0.0.1:4327). The app starts without any API keys (or copy `.env.example` to `.env.local` to set them up front). Creating and analyzing a project does need an analysis model, though: if none is configured yet, the new-project form asks for a provider and key, then starts the analysis as soon as you save. You can change providers in **Settings** at any time.

</details>

## 2 · Connect services and collect real answers

Open **Settings** and fill in what you already have. Two separate things live there: the model service that reads your product, audits saved answers and writes drafts; and the platforms you collect answers from. One working provider is enough for the first round.

| What you want to collect | How OpenGEO gets it | What you can check afterwards |
| --- | --- | --- |
| ChatGPT answers | Launch collection one-click inside your own browser session at a human pace, or ask in a private window and paste the answer text plus cited links | The full answer, every link it listed, and whether your domain is among them |
| Google AI Overviews | Same two paths, recorded against the same question list | Whether the overview names you, and which sites the source panel points to |

Browser capture works inside your own logged-in session, so the answer you save is the answer a real person gets — not a server-side approximation. When a platform shows a verification prompt, capture stops and hands control back to you instead of trying to slip past it; nothing in the workbench works around those checks. If you would rather not run capture at all, ask the question in a private window and paste the full answer and its links into the matching record. Both paths land in the same project library.

```mermaid
flowchart TD
    A["ChatGPT or Google AI Overviews in your browser"] --> B["1-click capture question by question at a human pace"]
    B --> C["Verification prompt: pause and hand control back"]
    A --> D["Or ask in a private window and paste answer plus links"]
    C --> G["Same project library: full text plus citation links"]
    D --> G
    G --> H["Overview counts mentions and citations separately"]
```

When you paste, paste the whole answer and every link, not the one sentence you liked. Every later judgement about "did it cite me?" is checked against that saved text and that link list.

**Optional: pick one main competitor to compare.** Same question set, same platform, side by side. That immediately separates two very different situations — nobody in your category got mentioned for this question at all, or a specific competitor page was cited while yours was ignored. The first means you need content that answers the question; the second means you should study the angle they wrote from.

![Question detail drawer showing the exact prompt, full captured answer, and extracted competitors for that question](images/question-answer-en.png)

*Question detail — click any prompt from Overview to inspect the exact saved answer and see which competitors appeared instead of you.*

For the first pass, run the questions the workbench already prepared (up to 8) on one or two platforms you actually care about. That is enough to see the direction: which questions name you, which cite a competitor comparison page, which return no link to your site at all. Not sure yet? Start with the one-minute check on the Overview: it asks one question on Google AI Overview, needs no sign-in, and shows what a saved answer looks like before you commit to a full round.

## 3 · Break down the winners, review each draft, and retest with the original question

Open **Action Plan** for a question where you are missing — a category recommendation that lists three competitors, or an answer that quotes someone else's comparison post. OpenGEO first probes the pages the AI actually cited for that question and reads their skeleton: the headings they use, what they answer in the first two sentences, which dimensions they compare. A summary of those reference winners sits at the top of the page, so you know what you are up against before you read a single draft.

It then writes one to three complementary drafts for that question — typically a README front page, a getting-started guide, and a public comparison or hands-on article — rather than restating the same point three ways. Each draft opens as **new draft against original text**, and each passes an independent review before it reaches you, so you are editing something publishable instead of a pile of suggestions.

Nothing gets pushed out in bulk. If a draft fits, click **Confirm & Push to GitHub** (or **Mark Published** after publishing externally). If you want to wait, click **Skip** and come back later. Publishing itself stays with you: the workbench writes nothing to your remote repository until you explicitly confirm pushing, or copy an article out yourself.

Once the content is live, ask the original question again — same platform, same entry point, same wording — and open both records on one timeline. You are comparing your own two answers, not guessing across sources.

```mermaid
flowchart TD
    A["Pick a question that misses you"] --> B["Read the cited winner pages and their structure"]
    B --> C["Get one to three complementary drafts"]
    C --> D["Compare the new draft with the original, side by side"]
    D --> E["Confirm & Push to GitHub, or Skip"]
    E --> F["You publish it yourself"]
    F --> G["Ask the original question again, same platform and entry point"]
    G --> H["Both records sit on one timeline"]
    H --> A
```

![Action Plan screen showing the draft list, cited winner references, markdown article view, and publish controls](images/improvement-tracking-en.png)

*Action Plan — read each draft in full, compare before/after changes on existing pages, switch to a Chinese companion translation when needed, and publish one piece at a time.*

## Cost and local data

Five things hold true however you use it.

- Browsing past answers, adjusting settings and reading drafts costs nothing. No request leaves your machine until you start something.
- Requests go out only when you trigger them: project analysis, collecting answers, draft generation, a retest. Those calls hit the model account you configured and are billed by that provider at their own rates, and an idle workbench does not keep spending. Answers are captured in your own browser rather than through a search API, but every answer you save — one per question per platform — usually takes two or three model calls: one to read the answer page (one more each time it was still loading), then one to check mentions and citations. A full round of 8 questions on ChatGPT and Google is 16 answers, so roughly 32 to 48 calls.
- Collection is paced the way a person would ask, so a full round takes a while: plan on a minute or more per answer, which puts 16 answers at 15 minutes or longer. The one-minute check on the Overview asks a single question on Google AI Overview first.
- API keys, login state and the project database live in local files on your computer, not on anyone's server. Keep those files out of public commits.
- Stopping the local service loses nothing. Start it again and continue where you stopped; with the service down, the UI simply will not open.

## Frequently asked questions

### Can I collect ChatGPT and Google AI Overview answers without buying a search API?

Yes. Those two platforms are recorded from your own browser session, or from a private window where you paste the answer and its links back, with no search API involved. What the workbench does need is an analysis model key you already have. Creating and analyzing a project uses it, and so does one-click browser collection, because each captured answer page is read by the model before it is saved; the mention and citation check and the drafts use it too. Pasting answers by hand works without a key: you can still store answers and read them yourself, but the checks and drafts need a configured model.

### Do I have to invent the monitoring questions myself?

No. Creating a project reads your public links, works out what your product is, and derives the question set for you: a direct brand search, a category recommendation, a specific scenario need, and a competitor comparison, narrowed down to at most 8 core questions. Review them, delete the ones that do not sound like your buyers, or add a sentence a customer actually said to you.

### Why does an API answer look different from what I see on the web or in the mobile app?

This is normal. Retrieval settings, the number of results pulled in, memory and personalisation differ between API endpoints and consumer apps, so the same model can legitimately answer differently through different doors. Compare one entry point before and after a change; comparing an API answer against a mobile-app answer gives you a difference that has nothing to do with your content.

### How should I choose between OpenGEO, paid monthly SaaS, and other open-source monitors?

They overlap on watching, and diverge on what happens after you see the number. Pick by team size, budget, and whether you need a dashboard to report or a draft to ship.

| | Asking AI by hand plus a spreadsheet | Paid monthly SaaS (Otterly.AI, Peec AI, Profound) | Monitoring-only open source (Elmo, Gego, Limelit Open) | OpenGEO local workbench |
| --- | --- | --- | --- | --- |
| Cost | Free, costs your time | Monthly subscription, usually scaled by questions and engines | Free software, you host and maintain it | Open source and free; you pay only the model calls made on your own key |
| Who runs collection | You, by hand, whenever you remember | The vendor, on a schedule, while your laptop is closed | Your server or CLI | Your machine, whenever you start the service |
| What gets captured | Whatever you bothered to paste | ChatGPT, Google AI Overviews, AI Mode, Gemini, Claude, Perplexity, Copilot and more, where supported | Scheduled prompts across several engines, with citations and mentions captured | ChatGPT and Google AI Overviews from your own browser session, plus manual incognito paste |
| What you get out | A pile of rows and your own judgement | Dashboards, share of voice, trend lines, weekly reports | Mention and citation counts in a hosted dashboard | Full answer text with citation links, a winner breakdown, a draft per gap, and a same-question retest |
| Where the data lives | Your laptop | The vendor's servers | Your own infrastructure | Your own laptop |
| Best fit | A first rough gut check | Teams that need scheduled reports and wide engine coverage | Teams that want raw tracking data on infrastructure they control | Teams that want to know which page to fix next week and get the draft written along the way |

The two sides also work together fine: a paid platform for scheduled trend reporting, this workbench for first-hand answers, the cited pages behind them, and the draft you actually ship.

### After I ship the doc or publish the article, how long should I wait before retesting?

Longer than feels natural. Search engines and model crawlers need time to pick up and re-read a page, so a retest a few minutes after publishing usually returns the old answer and tells you nothing. Give it days rather than minutes. If several rounds still show no change, open the citation list for that question before rewriting anything: you may have edited a page the model never cites, while the answer was quoting a third-party review or a comparison post the whole time.

### Will OpenGEO publish anything for me?

No. Drafts stay drafts until you explicitly adopt them or copy them into your repository, your docs or your blog. Nothing pushes to GitHub or any live site without your confirmation, so your judgement stays on the final publish step.

Stuck on a step? Open an issue with the saved answer or a screenshot and it gets much easier to pin down: `https://github.com/cooleryu/opengeo/issues/new`.
