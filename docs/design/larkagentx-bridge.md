# LarkAgentX bridge

The `larkagentx` channel is a small adapter at the existing Message Hub send seam. Message Hub continues to own the send gate, caller allowlist, hourly and per-minute limits, audit rows, receipt routing, and recall confirmation. The adapter starts a local Python process for one JSON-lines request at a time and never receives cookies, tokens, or HTML.

The Python process is configured outside this repository with absolute paths for the Python executable, a thin bridge script, and an isolated `LARKX_HOME`. The bridge imports the locally installed `LarkAgentX` package. The public repository contains no upstream source, generated protobuf files, credentials, or login state.

For a send, Node supplies the official read-only group name and latest message position, the parent message position and time, and one read-only sender or mention evidence position per bot mention from the parent, group, and thread contexts. Python uses `LarkAgentX` search and message history to establish a unique numeric chat, parent, and member mapping before calling its send method. A normal group reply sets `isReplyInThread`; a topic-group reply omits that flag. Mentions are built through the upstream rich-text helper and its `atUserIdList` field.

The adapter returns the numeric internal message ID needed for recall. Node backfills the `om_` message ID through the existing read-only Lark client from `body.content` and `mentions`, accepting one matching message from the configured owner, group, parent, topic, mentions, and time window.

LarkAgentX 2.1.0 already handles QR login, local credential persistence, gzip frames, sid backfill, topic-group detection, topic replies, mentions, recall, and websocket heartbeats. Its account storage is JSON based and does not provide Windows DPAPI. The isolated bridge therefore keeps its credential home separate from Message Hub's existing web home. Long-connection wake delivery still needs a follow-up adapter because Message Hub's wake hint contract uses open IDs while LarkAgentX events expose numeric internal IDs. The bridge reports receive mode as unsupported until that mapping can be established with the same read-only evidence rule.

The existing handwritten Node web protocol and bundled schema files remain available for rollback while the LarkAgentX bridge receives one real-number validation. Remove them in a separate cleanup change after that validation succeeds.
