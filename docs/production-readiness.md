# Production readiness

This checklist records what is provided by the repository and where deployment
decisions remain the responsibility of an operator.

| Area | Status |
| --- | --- |
| Dependencies | Direct dependencies are pinned exactly and `package-lock.json` is committed. Dependabot checks npm packages and GitHub Actions weekly; pull-request CI runs `npm audit --audit-level=high`. |
| CI and tests | Pull requests run audit, lint, 100%-coverage unit tests, production build, and Playwright. Documentation screenshots run on desktop and Android Chromium; iOS functional tests run on WebKit without duplicating screenshots. |
| Secrets | Provider credentials are read from environment variables, and workflow credentials use GitHub Actions secrets. No credentials belong in source or issues. Repository secret-scanning and push-protection settings, and the complete Git history, must be verified by a repository administrator; source files alone cannot prove historical cleanliness. |
| Application security | CodeQL scans JavaScript/TypeScript on pull requests, pushes to `main`, and weekly. Authentication, authorization, input validation, same-origin checks, and real-money safeguards are covered in the [architecture guide](architecture.md) and tests. |
| Observability | The server emits structured JSON lifecycle, database, and audit-log failure events. `GET /healthz` reports readiness and returns `503` if configured MongoDB is unavailable. Metrics and external error tracking are not included: the default product is a privacy-first static/PWA app and has no central telemetry service. |
| Environments | Local and production settings are documented in the [README configuration reference](../README.md#configuration); production MongoDB requires `DATA_PRIVACY_KEY`. A separate staging environment is not provided because the repository does not provision or operate hosted server environments. |
| Documentation | README setup, architecture, configuration, and deployment guides are present, as are this checklist, a contributor guide, a security policy, and the Apache-2.0 license. |
| Releases | `package.json` provides the application version; `v*` tags build desktop releases with `npm ci` and publish GitHub-generated release notes. The lockfile makes dependency installation reproducible. A separate changelog is not maintained because release notes are generated from merged pull requests. |
| Reliability | Provider calls have bounded timeouts. Real-money order requests are deliberately not retried when the outcome is uncertain. SIGINT/SIGTERM stop new HTTP work and close MongoDB gracefully. |
| Load testing | No load target or hosted backend capacity is defined: the public site is static and server-side persistence is operator-hosted and optional. Operators should establish a target and run deployment-specific load tests before exposing a hosted backend to production traffic. |
