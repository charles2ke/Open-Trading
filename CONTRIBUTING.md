# Contributing

## Development setup

Use Node.js 22.24.0 or newer and install the exact locked dependency tree:

```bash
npm ci
npm run dev
```

## Before opening a pull request

Run the same checks as CI:

```bash
npm audit --audit-level=high
npm run lint
npm run test:unit
npm run build
npx playwright install chromium webkit
npm run test:e2e
```

Unit tests require 100% line, branch, and function coverage. Playwright also
captures the tracked screenshots under `e2e/screenshots/`; include screenshot
changes only when they intentionally reflect a UI update.

Do not commit credentials, API keys, tokens, or real financial information.
Use environment variables for local configuration and GitHub Actions secrets
for workflows. See the [security policy](SECURITY.md) for private vulnerability
reports.
