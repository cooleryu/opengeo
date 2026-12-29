# Cold Reader Check

`critic.md` decides whether each finding is right. This check decides whether a busy owner can understand and trust the finished report. Run it last, on the exact text the owner will see.

**Report text** means everything meant for the owner: the summary, scorecard, takeaways, and next step. The Fix Prompt is written for a coding agent, so technical words and file names belong there.

## Before choosing buyer questions

Write **one plain sentence** saying what the product sells, to whom, and how it makes money. If it is free or open source, say so.

> Acme sells invoicing software to freelance designers for a monthly fee.

If you cannot write it, keep reading the site. Do not lock the buyer questions until the sentence is right.

## Writing rules for report text

1. **Keep the owner's words, drop ours.** Use their real product lines, model numbers, competitors, and buyer tasks. Remove search and web jargon in every language, along with raw file names.

   | Instead of | Write |
   | --- | --- |
   | crawler, scraping, retrieval, retrieval candidate | "ChatGPT can open this page" or "Google found this page but did not use it" |
   | SSR, source code, JSON-LD, schema | "The price is missing from the page text AI tools read" |
   | query fan-out | "What ChatGPT searched for before answering" |
   | CPC, KD, backlink gap | "What advertisers pay per click", "how hard it is to rank", "sites that link to competitors but not to you" |

2. **Introduce every name once.** The first time a competitor or review site appears, add a few words on who it is and why it matters: "Northwind, the invoicing app ChatGPT named first in 2 of 3 answers".
3. **State scope as fact, without excuses.** Give the date, the number of questions, and the number of answers: "On 10 March we asked 3 questions once on ChatGPT and once on Google AI." Cut lines such as "not tested in staging", "results may vary", or "this step only solves X". Staging checks belong in the Fix Prompt.
4. **Report unknowns plainly.** Rule 3 never means hiding a gap. "Google showed no AI answer for 1 of 3 questions" is a result. Do not turn it into a zero, and do not promise that a fix will change AI answers.

## Review in two phases, in this order

Use a fresh reviewer with no background. If your agent cannot start one, do a separate pass and say that it was not independent.

### Phase 1. Cold owner reading

Open **only the report text** and this file. No audit notes, captures, or findings file. Read as the owner: busy, on a phone, and not a web developer. Quote the line behind each answer.

1. After one minute, can you say how ChatGPT sees the product, how Google AI sees it, and what to do first?
2. Is every word one the owner would use? List any jargon or file name.
3. Do you know who each named company or site is and why it matters?
4. Does any line make an excuse or protect the writer instead of informing the owner?

**Save the `PASS` or `FAIL` verdict with its quotes before opening anything else.** Do not edit it during Phase 2.

### Phase 2. Evidence check

Now open the raw captures, the findings file, and the live pages.

1. **Counts**: every number matches the captures, with the right question set and total.
2. **Engines**: ChatGPT and Google AI each have their own result and total, never added together. Where they disagree, the report says so.
3. **Mentions**: `mentioned` and `#1 pick` are never swapped. Answers that do not recognize the brand, or describe another company with the same name, are not counted as mentions. Anything unverified is labeled unverified, not zero.
4. **Quotes**: each quote is word for word from the engine named. Text seen only on a third-party site is never credited to an AI answer.
5. **Page facts**: each "missing" or "broken" claim still holds on the live page today.

If either phase fails, fix the report and run both phases again on the new text.
