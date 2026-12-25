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

The same rows are the signed-in device list in [Authentication](j-security.md#authentication) and the key registry for [end-to-end encryption](#end-to-end-encryption). A scheduled job reads delivery receipts and deletes dead tokens.

### From event to delivery

App code does two things. It publishes a domain event in the same transaction as the write. It registers a notification rule once, at import time.

```python
notify(
    event="note.shared",
    category="sharing",
    recipients=lambda event: select(NoteShare.user_id).where(
        NoteShare.note_id == event.payload["note_id"]
    ),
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

## Realtime pub/sub

Postgres is the source of truth. A message is a row with a sequence number per topic. A `Broker` pushes live updates to connected clients and nothing else. If a fan-out message is lost, the client catches up from Postgres.

### Broker

Copier picks the backend with `realtime: none | postgres | valkey`. The default is `postgres`.

| Backend | How it fans out | Tradeoff |
| --- | --- | --- |
| `InMemory` | In process. | Tests only. |
| `Postgres` (default) | `LISTEN` and `NOTIFY`. The notification fires on commit, so a subscriber never sees a rolled-back write. The payload is the topic and the sequence number. | No new service. Heavy `NOTIFY` load contends on commit, so move to Valkey when an app outgrows it. |
| `Valkey` | Valkey pub/sub. | One more stateful service. Scales past `NOTIFY`. |

### Topics and conversations

A conversation is a topic with member users. Each user has one or more devices. A 1-1 chat on one device, a 1-1 chat across several devices, and a group chat are the same model with more devices.

Each topic declares `encryption: none | e2ee` when it is created. The value cannot change later.

| Topic kind | Default | Why |
| --- | --- | --- |
| Chat | `e2ee` | The server does not need the content. |
| App data, such as live note updates | `none` | The server reads, stores, and searches the content. |

### Gateway and clients

- The WebSocket endpoint runs in its own Deployment, the realtime gateway. It scales on connection count. API pods stay stateless, so a chat spike cannot starve normal requests.
- A client subscribes to a topic. The gateway checks access at subscribe time.
- The mobile app calls `useTopic(topic)`.
- When the socket drops, the client reconnects and asks for everything after its last sequence number over REST.
- The gateway does little work for an `e2ee` message. It appends the ciphertext, fans out by device id, and sends a push when the recipient is offline. It does no rendering, search, or moderation.
- If one app outgrows the gateway, a dedicated server such as Centrifugo can replace it behind the same `Broker` and `useTopic` interface.

### Caps

The server enforces these limits when a device registers and when someone joins a conversation. `./verify realtime` tests them. They live in `framework.yml`.

| Cap | Default |
| --- | --- |
| Devices per user | 5. A user can unlink the oldest device. |
| Recipient devices per `e2ee` message | 256 |
| Members per `e2ee` group | 50 in v1 |

Raising a cap past these values trips a lint that points to sender keys or MLS. Each message costs one key wrap per recipient device, which stays cheap up to these limits.

### Storage and retention

- `e2ee` topics delete after delivery by default. The server deletes a message once every recipient device acknowledges it. A time to live covers devices that never return. Chat tables stay small however much people talk.
- Keeping history on the server is a per-topic opt-in. Those message tables are partitioned by month, so retention drops whole partitions.
- Chat history lives on the device by default, in an encrypted local SQLite database. Its key sits in the Keychain or Keystore. Losing the phone loses the history. A new device starts empty. An encrypted backup is a later opt-in.

### End-to-end encryption

| Option | Tradeoff |
| --- | --- |
| A key per device, and a wrapped message key (chosen) | Built on libsodium. Handles 1-1, multi-device, and groups the same way. No forward secrecy: a stolen device key can decrypt old messages that were captured. |
| Signal protocol (Double Ratchet, a session per device) | Best security. libsignal is AGPL, which would put a license burden on every app that starts from this template. Rejected. |
| MLS (RFC 9420) through OpenMLS | Forward secrecy, recovery after a key compromise, and large groups. It is Rust, and React Native has no mature bindings. A later replacement. |

Design of the chosen option:

- Each device has an X25519 keypair. The private key stays in the Keychain or Keystore. The public key sits in the device registry.
- The sender encrypts the message once with a random key. It wraps that key for each recipient device and for its own other devices.
- A `Cipher` interface hides this. The envelope carries a version, so MLS can replace the cipher later without a data migration.

```ts
interface Cipher {
	readonly version: number
	encrypt(plaintext: Uint8Array, recipients: DevicePublicKey[]): Envelope
	decrypt(envelope: Envelope, self: DeviceKeyPair): Uint8Array
}
```

An `Envelope` holds the version, the nonce, the ciphertext, and one wrapped key per device id.

What E2EE costs:

| Cost | Detail |
| --- | --- |
| Multicast | One wrap per recipient device. Groups beyond the caps need sender keys: one shared group key, sent to each device one by one, and rotated when membership changes. |
| Trust | The server publishes each user's device list. A malicious server could add its own device. The app shows a notice when a device is added and offers a safety-number check. Key transparency is later work. |
| New devices | They cannot read earlier history. |
| Push | The server cannot put message text in a notification. It sends a content-free payload or the ciphertext. On iOS, a notification service extension, added by an Expo config plugin, decrypts it on the phone. On Android, the app decrypts it. |
| Server features | Search, moderation, and a backend LLM cannot see `e2ee` content. The on-device LLM can. |

### Why chat is not peer-to-peer

P2P does not remove the server on mobile.

- iOS suspends background apps, so the other peer is often offline. Something must hold the message and wake the phone. Waking it needs APNs or FCM, which a server's credentials unlock.
- WebRTC needs a signaling server and a relay server (TURN). On cellular networks many connections end up on the relay.
- Multi-device sync and offline delivery need a mailbox.
- Abuse controls disappear.

E2EE gets most of the privacy benefit. The server is a blind mailbox that sees ciphertext and metadata. WebRTC for live sessions, such as calls and file transfer, is a later opt-in feature.

### Verify

`./verify realtime` runs:

- Broker contract tests on `InMemory` and `Postgres`. `--real` adds `Valkey`.
- The subscribe access check, and catch-up after a reconnect by sequence number.
- The caps.
- A multi-device cipher round trip, and a check that the database holds no plaintext for an `e2ee` topic.
- Delete-after-delivery and the time to live.

`./verify realtime --load` runs a load generator on the k3d cluster. It reports connections and messages per second for each gateway pod. The template then ships measured limits.

PR: 26 for the broker, gateway, and `./verify realtime`. 27 for `--load`. 28 for E2EE.
