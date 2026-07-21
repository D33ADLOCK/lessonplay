# Security Policy

## Reporting a vulnerability

Please do not open a public issue for security vulnerabilities.

Report them privately through GitHub's
[private vulnerability reporting](https://github.com/D33ADLOCK/lessonplay/security/advisories/new)
on this repository. If that is unavailable, contact the maintainer directly
through their GitHub profile.

Please include:

- what the issue is and where it lives (file, endpoint, or component);
- steps to reproduce, ideally with a minimal proof of concept;
- what an attacker could achieve with it.

You can expect an initial response within 7 days. Please give us a reasonable
window to ship a fix before disclosing publicly.

## Scope

LessonPlay generates and executes AI-authored game code. Areas most relevant to
security reports:

- **Sandbox isolation** — generated code escaping the build or preview sandbox.
- **Publish gate integrity** — generated code influencing the verdict that
  judges it, or otherwise bypassing publish validation.
- **Storage and revisions** — access to another user's chats, drafts, or
  published revisions.
- **Secret handling** — credential leakage through logs, previews, or bundles.

## Out of scope

- Vulnerabilities in third-party dependencies that already have a public
  advisory and no LessonPlay-specific impact.
- Findings that require an already-compromised host or maintainer account.
- Content quality issues in generated games, including educational
  inaccuracies. Please open a normal issue for those.

## Secrets

Never commit real credentials. `my-app/.env.example` documents the required
environment variables; keep real values in `.env.local`, which is gitignored.
If you believe a secret was committed, report it privately rather than opening
an issue, so it can be rotated first.
