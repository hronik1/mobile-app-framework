# Rules

Judgment-only invariants for this repo and for apps scaffolded from it. Anything a lint, type, or test can check lives in that check, not here. See [Written repo rules](docs/rfcs/0001/d-verification-and-ci.md#written-repo-rules).

## Scope

- Change only the framework and its example app. Do not build product-specific apps here.
- Do not publish packages or client builds, and do not change repository visibility, without maintainer approval.
- Do not add a backend LLM path. Inference runs on the device.

## Operations

- Do not weaken, skip, or mark as advisory a required check to get a PR merged. Fix the cause, or get maintainer approval.

## Security

- Do not commit secrets, tokens, credentials, or real `.env` files.
- Do not log or return secrets, password hashes, or tokens from any new endpoint, job, or client path.
- Keep new auth, permission, and data-access paths deny-by-default.

## Maintainer review

A PR that touches any of these needs maintainer review, even after auto-merge is on:

- Guardrails: `.github/workflows/`, lint and type configs, `./verify`, `packages/verify/`, `ops/verify/`, `.gitattributes`, this file, and branch protection.
- Dependencies and lockfiles.
- Permissions, secrets, auth, and other security boundaries.
- Deploy and infra configuration.
- Breaking changes to the public CLI, API, or schema.
- Diffs over the [PR-size hard cap](docs/rfcs/0001/d-verification-and-ci.md#pr-hygiene).
