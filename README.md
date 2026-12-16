# yuai-bridge

VM ↔ VM continuity package (`yuai-wire/v1`) for [Yuai](https://github.com/yuai-design/yuai).

`yuai-bridge` sits on both sides of the server/client boundary:
- **Server Target side (Rust):** `HandoffEnvelope::from_vm` snapshots & HMAC-signs a server VM and emits `<script type="application/yuai-handoff+json">` (or JSON for native clients).
- **Client Source side (Rust & JS/Wasm):** `BridgeRequest` / `BridgeResponse` (and `@yuai-design/bridge` in `js/index.mjs`) act as a remote `Source` for any client VM, forwarding only remote `DemandOp`s and `CommandInvoke`s while local signals run in 0ms on the client.

## Testing

```bash
cargo test
```
