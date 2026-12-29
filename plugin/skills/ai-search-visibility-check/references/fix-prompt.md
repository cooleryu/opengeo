# Coding-Agent Fix Prompt

A finding is only useful if someone can act on it. Write each fix as one complete prompt that the site owner can paste into Claude Code, Codex, Antigravity, or Cursor and get a finished change that still looks like their site. A loose HTML snippet cannot do that: it does not say where it goes, it ignores the existing design, and it leaves old copies of the same fact elsewhere.

## Before you write

- **One prompt per root cause.** If two findings share a cause, merge them.
- **Reopen the live page today.** Every quoted text, selector, and file name must exist now. If the page changed since the capture, reword or drop the finding.
- **Use verified facts only.** Take prices, limits, and claims from the live site, the repo, or the owner. List anything missing as a question for the owner. Never guess it.
- **Add no links to direct competitors.**
- **Where it goes in `audit.json`:** the full prompt goes in `fix.after` (up to 8,000 characters). `fix.before` holds the exact live text being replaced, or stays empty when several places change. Add one `assert` item for each result that `verify` can check.

## The four parts

### 1. WHY

- State the gap you saw in real answers, one engine at a time, each with its own total: "ChatGPT named Acme in 0 of 3 answers. Google AI named it in 1 of 2." Never add engines together.
- Name the exact cause on the page or in the file, as checked today.
- Claim only what you verified. Do not promise that the change will alter AI answers.

### 2. PRESERVE THE DESIGN

- Keep 100% of the existing visual style: colors, typography, CSS tokens, spacing, and layout.
- Keep every interactive tab, slider, form, and purchase or signup control working as it does now.
- Reuse existing components and classes. Add zero unstyled blocks and zero duplicate cards.

### 3. CHANGES

- Anchor each edit on visible text and a DOM selector verified today, plus the source file and function name when known. Never cite line numbers from a compiled bundle.
- Give the exact new wording, and say what it replaces.
- Cover every conflicting copy of the fact: homepage, pricing, docs, header, footer, `/llms.txt`, structured data, and localized pages. One stale copy can still be quoted.
- Match the way the site is built:

| Site type | What to ask for |
| --- | --- |
| **A. Static or server-rendered HTML** | Edit the text in the template or page that owns it. |
| **B. JavaScript fills a container** | Put the real facts inside the same container, so a successful load replaces them and visitors see one copy. The script replaces `innerHTML` only after valid data arrives. It never clears the container first, appends a second copy, or overwrites the facts with an error. In React, Vue, or Svelte, put the fallback in the server-rendered or initial state instead of hand-editing HTML. |
| **C. Compiled app or theme** | Search the source for the exact visible text, then edit the component, translation file, or CMS or theme setting that owns it. Never edit `dist/`, `.next/`, or a minified file. If the text is not in the source, stop and report where it comes from. |
| **D. The site is not the bottleneck** | Quote the page text that already states the fact, name the real bottleneck, and give one ready-to-use action: a short pitch, a benchmark plan, or a product change. Use the `off-site` lever and leave `fix.before`, `anchorQuote`, and `assert` empty. Do not invent site edits as filler. |

For type B, build the fallback from the same data source when possible. Otherwise name the file that must change whenever the fact changes.

### 4. VERIFY BEFORE FINISHING

- Compare desktop (1280px) and mobile (390px) before and after: same design, no overflow, every control still works.
- For type B, block the data request and reload. The facts must stay visible and readable. Unblock it and confirm only one copy shows.
- Check **every required fact separately**. A single `grep -E 'a|b'` passes when only one of them is there.
- Search each changed page for the old wording and confirm it is gone.
- Run the project's build and tests, then review the diff.
- Run all checks on local or staging first, then repeat them on production after deploy.

## Example: complete prompt for a type B page

````text
WHY
Checked on 2026-03-10. When buyers asked for invoicing tools with a free trial, ChatGPT named Acme in 0 of 3 answers. Google AI named Acme in 1 of 2 and gave no price. On https://acme.example/pricing the price is empty until /api/plans responds, so the page text contains "-- / month" and no trial terms.

PRESERVE THE DESIGN
Keep all current colors, fonts, spacing, layout, the monthly/yearly toggle, and the "Start free trial" button. Reuse the existing plan card. Do not add new cards or unstyled text.

CHANGES
1. Pricing page HTML, the placeholder "Starter" card inside #plan-list: replace "-- / month" with "From $12 per month" and add "14-day free trial, no card required" in the card's existing note style.
2. renderPlans (the script that fills #plan-list): replace the contents only after /api/plans returns at least one valid plan. On an error or an empty response, leave the existing content in place.
3. /docs/billing says "7-day trial". Change it to "14-day free trial".
4. /llms.txt says "7-day trial" and has no price. Change it to "14-day free trial" and add "From $12 per month".
5. /de/pricing says "7 Tage testen". Change it to "14 Tage kostenlos testen".
If any price or trial length differs from the billing settings, stop and ask the owner.

VERIFY BEFORE FINISHING
1. Compare /pricing at 1280px and 390px before and after. Test the toggle and the trial button.
2. Block /api/plans and reload: the price and trial terms must still show. Unblock it: only one Starter card shows.
3. Confirm "7-day trial", "7 Tage testen", and "-- / month" no longer appear on the changed pages.
4. Run the build and tests, then the command below on local or staging. After deploy, run it again with BASE=https://acme.example.

BASE=http://localhost:3000
check() (
  url="$1"; shift; missing=0
  page="$(curl -fsSL "$url")" || { echo "COULD NOT LOAD: $url"; exit 1; }
  for fact in "$@"; do
    case "$page" in *"$fact"*) ;; *) echo "MISSING on $url: $fact"; missing=1 ;; esac
  done
  [ "$missing" = 0 ] && echo "OK: $url"
)
check "$BASE/pricing" 'From $12 per month' '14-day free trial' 'no card required' &&
check "$BASE/docs/billing" '14-day free trial' &&
check "$BASE/llms.txt" 'From $12 per month' '14-day free trial' &&
check "$BASE/de/pricing" '14 Tage kostenlos testen' &&
echo "ALL FACTS PRESENT"
````

The command reads the page as the server sends it, before any script runs. Choose facts that sit in one unbroken piece of text, because tags or codes such as `&amp;` in the middle will hide a match.
