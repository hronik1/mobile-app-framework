# Appendix K: Notifications and realtime

## Push notifications

App code says who gets what and why. The framework finds tokens, applies settings, and delivers. App code never touches a device token.

### Backends

The framework owns a small `Push` interface. Copier picks the backend with `push: none | expo | direct`. The default is `expo`.

```python
class Push(Protocol):
	async def send(self, batch: list[PushMessage]) -> list[PushReceipt]: ...
	async def receipts(self, ids: list[str]) -> list[PushReceipt]: ...
```

A `PushMessage` carries the token, title, body, data, category, collapse id, time to live, and priority.

| Backend | How it sends | Tradeoff |
| --- | --- | --- |
| `FakePush` | Records messages in memory. | Tests and `./verify push`. |
| `ExpoPush` (default) | Expo's push service. One token type for iOS and Android. Expo holds the APNs and FCM credentials through EAS. Batches of 100. | Free. A third party sits in the path. |
| `DirectPush` | APNs with a `.p8` key, and FCM HTTP v1 with a service account. One request per token. | No third party. You own the credentials and the send loop. |

### Device registry

One row per signed-in device in `device_token`. The app registers its token at login and refreshes it at launch.

| Column | Meaning |
| --- | --- |
| `user_id`, `platform` | Owner, and `ios` or `android` |
| `token`, `provider` | The push token, and `expo`, `apns`, or `fcm`. Null when the user denied permission. |
| `os_permission` | The permission state the device last reported. A device that denied push is skipped. |
| `last_seen_at` | Updated on each launch and login |

The same rows are the signed-in device list for auth and the key registry for end-to-end encryption. A scheduled job reads delivery receipts and deletes dead tokens.

### From event to delivery

App code does two things. It publishes a domain event in the same transaction as the write. It registers a notification rule once, at import time.

```python
notify(
	event="note.shared",
	category="sharing",
	recipients=lambda event: select(NoteShare.user_id).where(NoteShare.note_id == event.payload["note_id"]),
	template="note.shared",
	params=lambda event: {"title": event.payload["title"]},
)
```

The resolver returns a query that selects user ids. Standalone events work the same way. `publish(session, Event("stream.live", ...))` writes only the outbox row. It needs no domain write.

```mermaid
flowchart LR
	ev["event<br/>(outbox)"] --> page["notify.expand<br/>one page of recipients"]
	page -- "next page<br/>(dedupe event+page)" --> page
	page -- "settings filter,<br/>one row per user<br/>(inbox categories)" --> nt[(notification)]
	page --> dl["notify.deliver<br/>render, find tokens"]
	dl --> push["Push.send"]
	dl -. "user online" .-> rt[realtime topic]
```

1. **`notify.expand`.** Runs the resolver for one page of recipients, paged by a keyset cursor on user id. It drops users whose settings say no. For inbox categories, it writes one `notification` row per user, keyed on `(event_id, user_id)` with `ON CONFLICT DO NOTHING`, so a retry creates no duplicate. It enqueues `notify.deliver` for the page, then enqueues the next page. The dedupe key is `event_id:page`.
2. **`notify.deliver`.** Renders the template in each user's locale, looks up their tokens, and calls `Push.send`. Expo gets batches of 100. APNs and FCM get one request per token. Every send carries a collapse id of `event_id:user_id`, so a retry replaces the earlier notification and does not stack a second one.

Delivery is at least once. The collapse id is what makes it look like once to the user.

Paging keeps transactions small. An event that reaches 100k users is many page jobs, and a crash resumes at the last page.

### What waits is a workflow

The outbox runs quick, independent steps. Temporal runs work that waits. See [Async and workflows](b-async-and-workflows.md#async-outbox-handlers-and-workflows) for the rule.

| Work | Where | Why |
| --- | --- | --- |
| Settings check, render, send, per user | Outbox | Quick, independent, safe to retry |
| Paging through recipients | Outbox, page jobs | Each page is a small transaction. It is a helper, not a workflow engine. |
| Digests, scheduled sends such as 9am local time, escalation such as email after an hour unread | Temporal workflow | They wait and keep state. Available only with `async: outbox+workflows`. |

| Option | Tradeoff |
| --- | --- |
| Outbox only, with the paging helper | Works without Temporal. Digests and escalation are hand-rolled. |
| Outbox for delivery, Temporal for policies that wait (chosen) | Each tool does what it is good at. Waiting policies exist only when Temporal is on. |
| Everything in Temporal | Reads cleanest. Push would require Temporal, which is opt-in. |

### Storage

Each category declares a storage mode.

| Mode | Rows | Use for | Retention |
| --- | --- | --- | --- |
| `inbox` | One `notification` row per user. It is the in-app inbox, with read state and a badge count. Tables are partitioned by month. | Most categories | Drop whole monthly partitions after the window |
| `ephemeral` | None per user. Pages go straight to `notify.deliver` with a short time to live and a collapse key. | Alerts like "went live" | The outbox retention job, 7 days |

Sizing is a rough estimate: 100k recipients at about 200 bytes a row is about 20 MB per event. A big creator going live twice a day would add hundreds of megabytes a day if every recipient got a row. That is why `ephemeral` exists.

For very large Android fan-outs, FCM topics move the work to Google. Expo's push service has no equivalent.

### Channels and settings

A notification can go out on several channels: push, the in-app inbox, a realtime topic when the user is online, and email later.

Categories are declared in code, with defaults.

```python
category("security", default=True, can_disable=False, storage="inbox")
category("marketing", default=False, storage="inbox")
category("stream_live", default=True, storage="ephemeral")
```

| Setting | Detail |
| --- | --- |
| Category on or off, per channel | Per user. `security` cannot be turned off. `marketing` starts off. |
| Quiet hours | In the user's timezone. |
| Mute per conversation | For chat topics. |
| OS permission | The device reports it. The pipeline skips devices that denied push. |

The API serves the category registry and the user's settings. The Expo app ships a settings screen generated from the registry, so adding a category needs no UI work.

### Verify

- `./verify push` runs contract tests on `FakePush`: idempotent retry, settings filter, collapse id, dead-token pruning, and paging that resumes after a crash.
- `./verify mobile` sends a push to the iOS simulator with `xcrun simctl push`, which needs no Apple account. A Maestro flow taps it and checks that the app opens the right screen.
- `./verify push --real` sends one real notification. It is opt-in and needs credentials.

PR: 25.
