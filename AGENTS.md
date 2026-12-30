# notification-worker agent guidelines

The first section copies the shared guidance from `twitter-studio/.github/AGENTS.md` at commit `11c3ff9`. [Repository guidelines](#repository-guidelines-for-notification-worker) follow the shared rules.

The source of truth is `twitter-studio/.github/AGENTS.md`. Copy the shared guidance into each repository's `AGENTS.md` alongside its own rules and verification commands. A link alone is insufficient. See [Files to copy into each repository](#files-to-copy-into-each-repository). If a repository needs a different rule, explain why alongside that rule.

## Repositories

- `tweetbox` is the iOS and macOS app. A background WKWebView reads data from x.com for native UIKit and AppKit views. The app does not use the official X API. See `tweetbox/AGENTS.md` for app-specific guidance.
- `notification-service` hosts the notification relay API using Hono, Cloudflare Workers, D1, and APNs.
- `notification-worker` is a template users deploy to their own Cloudflare accounts to forward X events to the relay.
- `notification-docs` contains architecture decision records (ADRs), design documents, setup instructions, and operational runbooks.

The design documents in `notification-docs/docs/design/` define the notification architecture. The operator neither collects X API credentials nor maintains an X API contract.

## Development workflow

1. Read the issue's acceptance criteria, dependencies, related PRs, and ADRs. Identify overlapping work and blockers.
2. Check current official documentation for Cloudflare, APNs, X, packages, and other external dependencies. State what you could not verify.
3. Implement the change and ask a separate agent with an independent context to review it. A self-review alone is insufficient.
4. Get a separate security review for changes involving authentication, tokens, APNs, webhooks, or personal data.
5. Check findings against the code before fixing them. Document why you declined any suggestion. Run the actual build and tests. An AI review alone cannot establish that the change passes.
6. When the design changes, update the ADRs, OpenAPI document, runbooks, and issue dependencies together.
7. Describe the changes, commands and results, reviews, outstanding checks, and residual risks in the PR. Never claim that an unexecuted check passed.

## What to document where

- **Code** shows how the implementation works through structure, names, and behavior.
- **Tests** specify what behavior to expect and what the implementation guarantees.
- **Commit messages** explain why the change is needed and which problem it solves.
- **Code comments** explain why an alternative was rejected or which constraints must be preserved.

## Workarounds

Track workarounds for bugs or limitations in operating systems, libraries, or external services in an issue. Explain what the workaround avoids, how it works, and when it can be removed. Include the issue number in a code comment. Permanent design decisions and appropriate configuration do not count as workarounds.

## Security

- Never print secrets or leave them in code, configuration (including `wrangler.jsonc` and `.dev.vars`), documentation, URLs, GitHub Pages, logs, issues, PRs, test fixtures, or screenshots. Secrets include APNs `.p8` keys, X credentials, webhook signing secrets, relay credentials, session tokens, device tokens, D1 encryption keys, and Cloudflare API tokens.
- Keep X OAuth tokens, X API keys, DM and tweet text, and unnecessary X identifiers out of the operator's database.
- Obtain explicit owner approval before creating billable resources, deploying to production or preview, migrating production databases, expanding permissions or token scopes on GitHub, Cloudflare, or Apple, buying X API credits, or using the X API with a real account. Only perform actions that persist on X within the limits set by the relevant repository's `AGENTS.md`. In `tweetbox`, use only the @tacos_sin test account for those actions.
- Deploy through protected GitHub Environments with narrowly scoped Cloudflare credentials. Enable CodeQL and secret scanning where available. They are unavailable for private repositories on the Free plan.

## GitHub Actions

- Pin external actions and Docker images to full hashes. Add a version comment such as `# v1.2.3`. CI runs zizmor to check pinning, commits missing from upstream history, and mismatches between version comments and commits.
- Minimize `permissions` and set `persist-credentials: false` for `actions/checkout`.
- Never run untrusted PR code through `pull_request_target`. Pass external values such as `${{ github.event.* }}` through `env:` instead of interpolating them directly into `run:`. Do not use `secrets: inherit`.
- Reference reusable workflows by a commit SHA in the default branch's history.
- Pin tool versions and install them from verifiable sources such as `go install …@vX` or versioned PyPI releases.

## Working on GitHub

- Choose a branch prefix that reflects the change, such as `feature/`, `fix/`, `chore/`, or `docs/`. Open a PR against `main`. Never push directly to `main`. For a new repository, GitHub may initialize the first README.
- Squash merge PRs. The PR title and body become the commit on `main`, so keep the description current as the change evolves.
- Write documentation, issues, pull requests, and commit messages in English.
- Prefix issues derived from a design document with its ID, for example `[API-001] …`. Include acceptance criteria and dependencies in every issue and record dependencies in GitHub.
- Track issues in `zunda-pixel`'s personal GitHub Project 8. Do not create an organization project. Verify the project number and URL before making changes.
- Shared labels are `type:feature`, `type:security`, `type:docs`, `type:chore`, `bug`, `status:blocked`, `needs:owner`, `priority:p0`, and `priority:p1`. Items marked `needs:owner` require a decision or action by the owner. Do not proceed automatically. Follow local rules for repository-specific labels such as `workaround` in `tweetbox`.
- On the Free plan, private repositories cannot enforce rulesets, branch protection, or CODEOWNERS review requests. Follow the same process manually.

## Codex reviews on GitHub

- The organization's Codex integration reviews a PR when it opens, when it changes from draft to ready, or when someone comments `@codex review`. Pushing changes alone does not restart the review.
- Confirm that a review arrived. Check findings against the code and reply to each thread with the fix commit or the reason for declining the suggestion. After fixes, comment `@codex review` again and verify which commit was reviewed.
- If a usage limit, missing configuration, or execution failure prevents a review, record that in the PR. Do not report a clean review. Base the decision on an independent review in a separate context and actual build and test results.

## Files to copy into each repository

Once the organization makes `.github` public, GitHub can inherit community health files such as issue and PR templates, `CONTRIBUTING.md`, and `SECURITY.md`. Maintain local copies of the following files in each repository.

- `AGENTS.md` with these shared rules, the source commit, repository-specific rules, and verification commands.
- `.github/CODEOWNERS` and `.github/pull_request_template.md`.
- CI workflows in `.github/workflows/`, `zizmor.yml`, and `.github/dependabot.yml` with a cooldown.
- `LICENSE` using Apache License 2.0, as the owner selected for `tweetbox`.

When shared rules change, open follow-up PRs in the affected repositories and record the source commit in each copy.

---

## Repository guidelines for notification-worker

This repository contains the Worker template that users deploy to their own Cloudflare accounts. It implements sections 6 and 7 of the design and tracks USER-001 and X-001. See `docs/adr/`, starting with ADR-0001 for mock webhooks and forwarding to the relay. ADR-0009 in `notification-service` specifies the relay API contract.

### Verification

Use the Node.js and pnpm versions pinned in `mise.toml`. Run `mise exec -- pnpm …` or activate mise in your shell.

```sh
pnpm install --frozen-lockfile
pnpm lint        # Biome
pnpm typecheck   # wrangler types --check and tsc with separate source and test configs
pnpm wasm all    # Compile Sources/ (Swift 6.4.4, its Wasm SDK, and Binaryen 134)
pnpm test        # Vitest on workerd. Needs `pnpm wasm tests` first
pnpm build       # wrangler deploy --dry-run only
```

### Rules

- Keep the versions and settings for Node.js, pnpm, TypeScript, Biome, Vitest, Wrangler, and `@cloudflare/vitest-plugin` aligned with `notification-service` (its ADRs 0001–0003). Upgrade both repositories together.
- Use dependencies released at least three days ago (`minimumReleaseAge` in `pnpm-workspace.yaml`). Disable install scripts with `allowBuilds` set to false.
- `wrangler.example.jsonc` is the source of truth for types, tests, and builds. It omits device pairing and cannot be used for deployment. For the Deploy to Cloudflare button, `wrangler.jsonc` adds pairing through a Durable Object and rate limits. Its default `RELAY_URL` points to the production relay. Check for drift in `test/scripts/wrangler-config.test.mjs`. The deployment form requires all variables and secrets it displays. Omit the optional `X_WEBHOOK_ID` from both files and read it as optional under `Sources/` (#59). For manual deployment, users copy `wrangler.jsonc` to an untracked `wrangler.local.jsonc`.
- Put only secret names in `.dev.vars.example`. The button treats every listed secret as required, so comment out optional names such as `RELAY_TOKEN` and `MOCK_WEBHOOK_SECRET` and read them as optional through `Settings` in `Sources/NotificationCore/` (#59). Generate `worker-configuration.d.ts` with `pnpm types`. Use `--strict-vars=false` to type variables as strings so tests can vary their values. Regenerate after changes to `wrangler.example.jsonc` or `.dev.vars.example`. CI checks with `--check`. When adding a variable or secret requested by the deployment form, add a description to `cloudflare.bindings` in `package.json`. The configuration test checks these descriptions.
- Read `RELAY_URL` only from configuration. Never accept a relay destination from a request. Do not send the destination account, numeric X user ID, token, arbitrary title, or tap URL in the relay API body. The only post content allowed is an excerpt returned by X for a mention, reply, quote tweet, retweet, or like. Actor metadata is limited to the @username, display name, and icon URL on `https://pbs.twimg.com/profile_images/` (notification-service ADR-0009 and notification-docs ADR-0005).
- For follow notifications, send the follower's @username from the X event regardless of account visibility. When previews are enabled, also send the display name and profile image URL from the same event. Do not make an extra lookup. When display restrictions apply, include only the @username (owner decision, tweetbox #889 and #1347).
- Verify the webhook signature over the raw body before parsing it. Reject replays outside the timestamp window.
- Log only response counts, setting names, and error names. Never log credentials, keys, event content, or relay API error bodies.
- Keep `ENABLE_X_ACTIVITY` set to `"false"` by default. Do not implement X integration before the terms assessment (LEGAL-001) is approved. Do not use real X accounts or call the live X API.
- Never run `wrangler deploy` without `--dry-run`. Users deploy to their own Cloudflare accounts following the README. Do not add an operator deployment workflow. This repository is an exception to the shared rule on protected GitHub Environments. For each operator production deployment, obtain explicit owner approval and use the local CLI with configuration outside the repository. This template is public. Keep production settings, including permitted accounts and webhook IDs, out of it. The previous sandbox workflow lacked pairing and risked overwriting a production Worker of the same name, so it was removed.
- Do not add named exports to `src/index.ts`. They could expose additional Worker entry points. Test internals through `Sources/TestHarness` and `test/support/swift.ts`, which replace outbound calls. Never import `TestHarness` from `src/`.
- Commit `src/generated/` with every change to `Sources/`, `Package.swift`, `Package.resolved`, or `scripts/build-wasm.sh`. Take the files from the `wasm` job because macOS builds differ by a few bytes (see Development in the README). CI rebuilds them and rejects a mismatch.
- `Int` is 32 bits in Wasm. Use `Int64` for times and IDs, and never convert an unchecked number from outside. A trap stops the whole isolate, not just the request.
- `Sources/` is Embedded Swift, which has no key paths, `Codable`, or casts to protocols. If you need `Codable`, use [swift-serialization](https://github.com/swiftlang/swift-serialization). Wrap entry points in `UncaughtError.hidingDetails`. The library logs `WorkersError` and `JSException` with their messages and your own error types as `unknown error`.
- Do not go back to JavaScriptKit 0.65.0 or earlier, which does not support this code in Embedded Swift and cuts JavaScript strings at the first NUL and so hides the rest from validation (swiftwasm/JavaScriptKit#861). swift-cloudflare-workers 0.9.0 needs 0.66.0. Review the diff of JavaScriptKit before you update it. The owner put JavaScriptKit above the three-day rule when the package followed `main`.
- `src/swift.ts` replaces `Plugins/CloudflareWorker/worker.js` of swift-cloudflare-workers, because the seed and the warm-up need the program to start while the script loads. When you update the library, compare the two files.
- Put each element of a multi-line array or dictionary literal on its own line.
