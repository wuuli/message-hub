# LarkAgentX bridge

The `larkagentx` channel is a small adapter at the existing Message Hub send and wake-hint seams. Message Hub continues to own the send gate, caller allowlist, hourly and per-minute limits, audit rows, receipt routing, recall confirmation, official `lark-cli` reads, and `state.sqlite` atomic deduplication. The adapter runs a local Python process with a narrow JSON-lines protocol and never receives cookies, tokens, or HTML.

The Python process is configured outside this repository with absolute paths for the Python executable, a thin bridge script, and an isolated `LARKX_HOME`. The bridge imports the locally installed `LarkAgentX` package. The public repository contains no upstream source, generated protobuf files, credentials, or login state.

## Inbound wake-hint receive

When the `larkagentx` plugin is enabled (`enabled: true`), `options.receive` defaults to `true`; setting `options.receive: false` explicitly acts as an emergency kill switch.

In receive mode, the adapter launches a long-lived `op: "listen"` subprocess that streams metadata-only NDJSON events (`connected`, `heartbeat`, `message`, `error`). Incoming events carry only minimal identifiers (`chat_id`, `chat_type`, `from_id`, `at_me`, `create_time`, `msg_id`)—message bodies never cross the seam or enter `state.sqlite`.

- `@me` pushes trigger `hint('mentioned')` and register in the 24-hour miss tracker wired to `observeMentions`.
- Non-self direct-message pushes trigger `hint('direct_message')`.
- Watched chats (`watchChats`, active `trackedTopics`, and active `subscriptions`) are bound via `op: "bind_chat"` using official read-only group name and latest `(position, create_time)` evidence, cached for 24 hours, and periodically re-verified. Matching pushes trigger `hint('chat', oc_...)`.
- Official `lark-cli` remains the single source of truth for reading `om_`/`oc_`/`ou_` records and updating `state.sqlite`; `docPoll()` and `gcLoop()` run independently.
- On `AuthExpired` (`reason: "auth"`), the channel logs and emits `channel_login_expired` once and stops reconnecting. On `rate` (HTTP 429), identity drift, or 5 consecutive connection failures, the circuit breaker emits `channel_degraded` and falls back cleanly to regular 60-second polling with zero message loss.
- `doctor` reports both `larkagentx_bridge` (bridge & credentials readiness) and `larkagentx_channel` (receive connection, breaker/auth state, valid/stale bindings, and 24-hour miss count).

## Outbound send (group, direct message, and Markdown)

For group sends, Node supplies the official read-only group name and latest message position, the parent message position and time, and one read-only sender or mention evidence position per mention from the parent, group, and thread contexts. Python establishes unique numeric mappings before sending.

For direct messages (`--to-user <ou_...>` or existing P2P `--chat <oc_...>`), Node supplies `kind: "p2p"` with read-only user identity (`open_id`, `name`, optional `email`/`department`) and optional latest metadata (`latest: null` for empty or brand-new DMs so empty DMs do not depend on historical message positions). Python enforces unique user resolution (hard-rejecting 0 or ≥2 candidates) and creates the P2P chat only when needed.

Both CLI and MCP `send` pass `cid` (idempotency key) and `format` (`"text"` or `"markdown"`) across the send gate, SQLite audit store, and bridge seam. Definite pre-send or server rejections map to `failed`; timeouts, transport errors, malformed JSON, missing internal IDs, and bridge `unknown` responses always persist as `unknown` without automatic retries.

After delivery, Node backfills the `om_` message ID (and newly created P2P `oc_` chat ID when applicable) through the read-only Lark client from `body.content` (supporting both `text` and Markdown-rendered `post` payloads) and `mentions`.

## Safety boundaries

- Bot auto-send allowlists (`send.bots[]`) stay group-scoped and do not permit automatic bot direct messages; `onlyMentionBot` and `threadReplyOnly` remain unchanged.
- Plain-text `@` detection excludes valid email addresses, inline code spans, and fenced code blocks while keeping mass-mention/`<at>` rejections and `--mention-user` owner confirmation strict.
- Manual human `send` in a local interactive terminal displays a structured preview (target type and recipient, format, mentions, and body) with single-step `y/yes` confirmation; non-interactive, piped (`--text-file -`), MCP, and bot invocations strictly keep the existing gate and two-step confirmation flow.

The existing handwritten Node web protocol and bundled schema files remain available for rollback.
