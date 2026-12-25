# Changelog

All notable changes to OpenGEO are documented in this file.

## [0.6.0] - 2026-12-25

### Added

- **Standalone Agent Skill (`ai-search-visibility-check` v0.6.0):** Zero-dependency Node.js 22+ skill for Claude Code, Codex, Antigravity, and Cursor (`npx skills add cooleryu/opengeo`), packaged with `.claude-plugin` and `.cursor-plugin` manifests and `plugin/.mcp.json` auto-wiring.
- **GitHub Repository Audit Mode (`opengeo-audit.mjs repo` & `--mode auto|repo|page`):** Scores 8 developer-focused AI visibility signals (About description, Topics, custom domain, license, releases, README H1, first-paragraph value proposition, and quickstart) via the public GitHub API with optional `GITHUB_TOKEN` and HTML fallback.
- **10-Second AI Crawler & Static HTML Readiness Check:** Inspects `robots.txt` for `OAI-SearchBot`, `Googlebot`, `PerplexityBot`, and `Claude-SearchBot` (plus training crawler advisories including `CCBot`), static vs rendered HTML gaps, WAF blocks, `noindex`, canonicals, and JSON-LD entities.
- **3-Metric Scorecard & AI Winnability:** Separates Brand Mentioned, #1 Pick (excluding AI platform self-mentions), and Official Site Cited, adds objective `citationSignals`, prompt intent deduplication, brand-variant matching, and per-prompt winnability guidance.
- **Independent 6-Check Critic, Live `verify`, and Repeat-Run `diff`:** Validates drafted audit findings against raw evidence, blocks self-defeating outbound links to direct rivals, checks deployed fixes against live URLs, and computes rate-based deltas across repeat capture rounds.
- **Hosted Remote MCP (`com.getopengeo/mcp`):** Published in the Official MCP Registry at `https://mcp.getopengeo.com/mcp` for zero-install crawler and page forensics from Claude Code, Codex CLI, Cursor, VS Code, Claude.ai, and ChatGPT.
- **Zero-API-Key Local Dashboard Pipeline:** Keyless onboarding (`/new`), agent-driven CLI bridge (`status`, `ui`, `init`, `questions`, `collect`, `read`), zero-bookkeeping round comparison, full verbatim answer hydration with engine icons, and competitor deduplication.

### Changed

- Streamlined the optional local dashboard on `http://127.0.0.1:4327` to three focused views (Overview, Question Monitoring, Competitors) and removed retired Action Plan, Optimization Studio, AgentHub, Traffic, and Docker surfaces.
- Overhauled English and Simplified Chinese READMEs, local guides, and the 2026 10-tool comparison guide (`docs/comparisons/profound-otterly-ai-peec-ai-alternatives.md`).
- Synced `package.json`, `package-lock.json`, and `scripts/plugin-guard.test.mjs` to enforce version parity across the repository, plugin manifests, skill metadata, and CLI scripts automatically in CI.

### Fixed

- Hardened `robots.txt` blank-line parsing, guarded `table_names_rival` on WAF-blocked pages, and emitted `unknown` instead of guessing when rendered HTML is unavailable.
- Preserved agent mode on dashboard resume, cleared stale `queryEn` on question wording edits, tightened rival-link stem detection, and paired re-test engines cleanly.

## [0.2.0] - 2026-11-15

- Initial browser-first OpenGEO baseline with a local Next.js + SQLite web dashboard, automated ChatGPT Web and Google AI Overviews capture, competitor tracking, and bilingual (EN/ZH) interface.
