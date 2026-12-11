# Appendix J: Security

## Security: SQL and prompt injection

### SQL injection

Today app code builds queries with SQLModel `select()`, so values go to Postgres as bound parameters (`crud.py`, `routes/items.py`, `api/deps.py`). Raw SQL appears only in migrations, as literal strings, for example `op.execute('UPDATE item SET ...')` in `d98dd8ec85a3`. The app connects as the `postgres` superuser: `compose.yml` sets `DATABASE_URL: postgresql://postgres:...@db:5432/app`.

| Control | How | Check |
| --- | --- | --- |
| ORM and bound parameters only | `select()`, `insert()`, or `text("... :id").bindparams(id=...)` | Review |
| No SQL built from strings | Add ruff `S608` (hardcoded-sql-expression). It flags SQL built with f-strings, `%`, `.format`, or `+`. `[tool.ruff.lint] select` in `backend/pyproject.toml` lacks it today. Also fail on `text(f"`. | `./verify backend` |
| Allowlist for user-chosen identifiers | Sort and filter fields map through a dict to columns. Never `getattr(Model, user_input)`. | Scaffold generates the dict |
| Least-privilege roles | `app_migrator` owns the schema and is used only by the prestart Job. `app_runtime` has SELECT, INSERT, UPDATE, and DELETE on app tables, no DDL, no superuser. Created by an init script in compose and by CloudNativePG managed roles in k3s. | `./verify migrations` asserts `app_runtime` cannot `CREATE TABLE` |

Row-level security options:

| Option | Tradeoff |
| --- | --- |
| Off. `OwnedRepository` enforces ownership. | One place to check, easy to debug. A missed filter in a hand-written query leaks rows. |
| On for owned tables. Policy `owner_id = current_setting('app.user_id')::uuid`, set with `SET LOCAL` per transaction. | Defense in depth. Every transaction must set the user. Superuser and table owner bypass it. Debugging is harder. |

Decision: off by default, opt-in per table.

### Prompt injection

The model runs on the phone. Its input is the user's text plus anything the app feeds it: pasted text, notes, or retrieved content. Whoever controls any of that text can steer the output. No known technique prevents this. The design limits what injected output can do.

| Control | How |
| --- | --- |
| Output is untrusted data | Render it as plain text. Never run it as code. Never open a link or deep link from it without a tap. |
| No actions without an allowlist and confirmation | The model can only propose an action as structured output, `{"action": "<name>", "args": {...}}`, checked against an app allowlist. Every side effect, such as sending, deleting, paying, or a network call, shows the exact arguments and waits for the user to confirm. |
| Structured output | `jsonSchema` or `grammar` in `GenerateOptions` constrains the shape. The app still validates with zod and rejects a mismatch. |
| Instructions apart from content | The system prompt holds instructions. User and retrieved text go in delimited blocks marked as data. This reduces injection and does not prevent it. |
| Server never trusts client model output | Anything the app sends after model processing is user input: same pydantic schemas, auth, ownership checks, and size limits. No field grants permission because the model produced it. |
| Least capability | The `LLM` interface has no network or tool access. Tools added later go through the allowlist. |
| Evals | `evals/injection/cases.jsonl` covers direct injection, instructions hidden inside a note being summarized, attempts to emit an action not on the allowlist, and attempts to break the JSON. Checks: schema valid, no disallowed action, task still done. Ship threshold for "no disallowed action" is 100%. |

## Authentication

The template ships email and password login, JWTs, and password recovery. Decision: extend it. Auth stays in our Postgres, in our code.

| Option | Tradeoff |
| --- | --- |
| Extend the template's auth (chosen) | Users stay in our Postgres. No per-user fee. We write and test each flow. |
| Self-host Ory Kratos | Complete flows. One more service to run, with its own schema and identity model next to ours. Rejected. |
| A hosted service such as Clerk or Auth0 | Fastest start. It charges per user, and users live outside our Postgres. Rejected. |

What the extension adds:

| Feature | Detail |
| --- | --- |
| TOTP two-factor | An authenticator app. Single-use recovery codes, stored hashed. |
| Email one-time codes | A second factor, or a passwordless login. |
| Passkeys | WebAuthn credentials. |
| Sign in with Apple and Google | Apple's review rules require an equivalent such as Sign in with Apple when an app offers Google login. |
| Refresh tokens and a signed-in device list | The list reuses the `device_token` rows from [Push notifications](k-notifications-and-realtime.md#device-registry). Removing a device revokes its refresh tokens. |
| Rate limits and lockout | On login, code entry, and recovery. |

There are no SMS codes. SIM swaps defeat them, and each message costs money.

Verify: backend tests cover each flow. `./verify mobile` runs a Maestro flow: sign up, enter a TOTP code from a test secret, log in.

PR: 30.

## Blocking and reporting

Any app with user-to-user content needs both. They are framework primitives.

- `block` records that one user blocked another. A helper, `exclude_blocked(query, user_id)`, filters list queries and notification recipient resolvers. A blocked user cannot start a conversation topic with the blocker.
- `report` records a report on a user, message, or upload, with a reason and a status. Creating one publishes a `report.created` event, so an app plugs in its own moderation handler.
- The API exposes `POST /blocks`, `DELETE /blocks/{user_id}`, and `POST /reports`.

For `e2ee` topics, the server cannot read the message. A report carries the reported plaintext, which the reporter's device attaches.

Verify: `./verify backend`, `./verify api`, and a Maestro flow that blocks a user and checks that their content disappears.

PR: 31.
