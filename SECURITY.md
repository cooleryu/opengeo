# Security Policy

## Report a vulnerability

Email **hello@getopengeo.com** with the affected version or commit, steps to reproduce, and the impact you see. Please do not open a public issue, and give us a reasonable chance to ship a fix before you disclose it. Leave API keys, sign-in cookies, and private project data out of the report.

Security fixes land on the latest release and the `main` branch.

## What stays on your computer

The dashboard listens on `127.0.0.1:4327` only. Its API accepts requests from its own page or a local CLI on that address, and rejects other hosts and cross-site origins. It has no user accounts, so do not put it behind a public tunnel, a reverse proxy, or `0.0.0.0`.

| Data | Where it lives |
| --- | --- |
| Project data and saved answers | Local SQLite and files under `data/` |
| Model API key | Local settings on this computer |
| Browser sign-in for captures | A separate local browser profile, not your everyday one |

These local tools do contact outside services to do their job:

- Pages you ask them to check, and GitHub in `repo` mode.
- ChatGPT and Google, in the capture browser, when you run a live check.
- The model provider you choose, which receives the text being analyzed.

## What is hosted

The website at `getopengeo.com` and the Remote MCP at `https://mcp.getopengeo.com/mcp` run on our servers. URLs and questions you submit there leave your computer and are covered by the [privacy policy](https://getopengeo.com/privacy). The local dashboard and CLI scripts work without either one.
