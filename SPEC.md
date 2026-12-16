# `yuai-wire/v1` — Language- & Target-Agnostic VM Continuity Specification

`yuai-wire/v1` defines the minimal JSON-over-HTTP/SSE/WebSocket contract that connects **any** `yuai-source-*` server (Rust, TS, Elixir, Ruby, Python, Go, PHP, .NET, JVM, Swift, Crystal, C++, Zig) with **any** `yuai-target-*` client (Web Wasm, SwiftUI, Compose, GTK4, WinUI, GPUI, Ratatui, Garnet).

Because `yuai`'s core `OutputBatch` and `InputEvent` formats are already JSON-serializable across all FFI/Wasm bindings, any source or target can implement `yuai-wire/v1` in ~30 lines of native HTTP/SSE code with zero extra binary dependencies beyond `libyuai`.

## 1. Handoff Envelope (Server → Client)

- **Web**: Embedded in SSR HTML as `<script type="application/yuai-handoff+json">...</script>`.
- **Native targets**: Returned from `GET /_yuai/handoff?route=<path>&target=<json>` with `Content-Type: application/json`.

```json
{
  "version": 1,
  "bundle_url": "/assets/app.<sha256>.ybc",
  "bundle_hash": "sha256:...",
  "snapshot": "<base64 HMAC-SHA256 signed .ysnap>",
  "bridge_url": "/_yuai/bridge",
  "mode": "hydrate"
}
```

- `mode`: `"hydrate"` (default), `"server"`, or `"auto"`.
- A client VM strips the leading 32-byte HMAC-SHA256 tag (when present) and calls `yuai_vm_restore(bundle, snap_payload)` to resume with warm query caches and deterministic node IDs.

## 2. Source Bridge (`POST <bridge_url>`)

Once hydrated, the client VM handles all `UserEvent`s and UI `Patch`es locally (0ms latency). Only remote `demands` and `commands` from `OutputBatch` cross the wire:

### Request (`application/json`)

```json
{
  "requests": [
    { "op": "subscribe", "demand_id": "...", "source": "Greeter", "query": "greeting", "args": { "name": "World" } },
    { "op": "refresh",   "demand_id": "...", "source": "Greeter", "query": "greeting", "args": { "name": "World" } },
    { "op": "unsubscribe", "demand_id": "..." },
    { "op": "command", "command_id": 7, "source": "Greeter", "command": "rename", "args": { "next": "Yuai" } }
  ]
}
```

### Response (`application/json`)

Every item in `responses` (except `invalidate`) is a valid `JsonInputEvent` that can be passed directly into `yuai_vm_dispatch`:

```json
{
  "responses": [
    { "type": "data_result",    "demand_id": "...", "ok": true, "value": "Hello World" },
    { "type": "stream_delta",   "demand_id": "...", "op": "append", "value": { "id": 1 } },
    { "type": "command_result", "command_id": 7, "ok": true, "value": "Hi Yuai" },
    { "type": "invalidate",     "demands": ["..."] }
  ]
}
```

## 3. Live Streams (SSE / WebSocket)

Servers delivering `stream` sources or push invalidations send the exact same `BridgeResponse` JSON objects as SSE frames (`event: yuai\ndata: {...}\n\n`) or WebSocket text frames. Clients pass each received `data_result`, `stream_delta`, or `command_result` frame directly into `yuai_vm_dispatch` and apply the resulting UI patches.
