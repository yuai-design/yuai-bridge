import test from "node:test";
import assert from "node:assert/strict";

import {
  readHandoffEnvelope,
  decodeSnapshotBytes,
  batchToBridgeRequests,
  createBridgeResolver,
  connectBridgeStream,
  hydrateFromHandoff,
  formatSseFrame,
  createStreamHub,
} from "../js/index.mjs";

function toBase64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

test("readHandoffEnvelope parses script tag and handles missing cases", () => {
  assert.equal(readHandoffEnvelope(null), null);
  assert.equal(
    readHandoffEnvelope({ querySelector: () => null }),
    null
  );
  assert.equal(
    readHandoffEnvelope({ querySelector: () => ({ textContent: "" }) }),
    null
  );

  const expected = {
    version: 1,
    bundle_url: "/assets/app.ybc",
    snapshot: "AQID",
    bridge_url: "/_yuai/bridge",
    mode: "hydrate",
  };
  let seenSelector = null;
  const doc = {
    querySelector(sel) {
      seenSelector = sel;
      return { textContent: JSON.stringify(expected) };
    },
  };
  assert.deepEqual(readHandoffEnvelope(doc), expected);
  assert.equal(seenSelector, 'script[type="application/yuai-handoff+json"]');
});

test("decodeSnapshotBytes strips 32-byte MAC by default and preserves raw when requested", () => {
  const mac = new Uint8Array(32).fill(0xaa);
  const payload = new Uint8Array([1, 2, 3, 4, 5]);
  const signed = new Uint8Array(mac.length + payload.length);
  signed.set(mac, 0);
  signed.set(payload, 32);

  const b64 = toBase64(signed);
  assert.deepEqual(decodeSnapshotBytes(b64), payload);
  assert.deepEqual(decodeSnapshotBytes(b64, { stripMac: false }), signed);

  // Payloads <= 32 bytes are returned as-is even with stripMac: true
  const shortBytes = new Uint8Array([9, 8, 7]);
  assert.deepEqual(decodeSnapshotBytes(toBase64(shortBytes)), shortBytes);
});

test("batchToBridgeRequests maps commands and all demand operations", () => {
  assert.deepEqual(batchToBridgeRequests({}), []);

  const reqs = batchToBridgeRequests({
    commands: [
      {
        command_id: 7,
        source: "Todos",
        command: "toggle",
        args: { id: 42 },
      },
      {
        command_id: 8,
        source: "Todos",
        command: "clear",
      },
    ],
    demands: [
      {
        op: "subscribe",
        demand_id: "d1",
        source: "Todos",
        query: "list",
        args: { filter: "open" },
      },
      {
        op: "refresh",
        demand_id: "d1",
        source: "Todos",
        query: "list",
      },
      {
        op: "unsubscribe",
        demand_id: "d2",
      },
    ],
  });

  assert.deepEqual(reqs, [
    { op: "command", command_id: 7, source: "Todos", command: "toggle", args: { id: 42 } },
    { op: "command", command_id: 8, source: "Todos", command: "clear", args: {} },
    {
      op: "subscribe",
      demand_id: "d1",
      source: "Todos",
      query: "list",
      args: { filter: "open" },
    },
    { op: "refresh", demand_id: "d1", source: "Todos", query: "list", args: {} },
    { op: "unsubscribe", demand_id: "d2" },
  ]);
});

test("createBridgeResolver resolves multi-round command -> refresh -> data_result flow", async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    fetchCalls.push({ url, init, body });
    if (fetchCalls.length === 1) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            responses: [
              { type: "command_result", command_id: 1, ok: true, value: "ok" },
              { type: "invalidate", demands: ["d1"] },
            ],
          };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          responses: [
            { type: "data_result", demand_id: "d1", ok: true, value: ["updated"] },
          ],
        };
      },
    };
  };

  const dispatched = [];
  const vm = {
    dispatch(raw) {
      const msg = JSON.parse(raw);
      dispatched.push(msg);
      if (msg.type === "command_result") {
        return JSON.stringify({
          patches: [{ op: "set_text", id: 2, text: "Refreshing" }],
          demands: [
            { op: "refresh", demand_id: "d1", source: "Todos", query: "list", args: {} },
          ],
          commands: [],
          routes: [{ path: "/todos" }],
        });
      }
      return JSON.stringify({
        patches: [{ op: "set_text", id: 2, text: "Updated" }],
        demands: [],
        commands: [],
        routes: [],
      });
    },
  };

  const resolveStep = createBridgeResolver("/_yuai/bridge", {
    fetchImpl,
    headers: { "x-auth": "tok" },
  });

  // No-op batch should not touch fetch
  const noop = await resolveStep(vm, { patches: [{ op: "noop" }], demands: [], commands: [] });
  assert.equal(fetchCalls.length, 0);
  assert.deepEqual(noop, { patches: [{ op: "noop" }], routes: [] });

  // Multi-round resolution
  const result = await resolveStep(vm, {
    patches: [{ op: "init" }],
    routes: [{ path: "/start" }],
    commands: [{ command_id: 1, source: "Todos", command: "rename", args: { next: "Yuai" } }],
    demands: [],
  });

  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0].url, "/_yuai/bridge");
  assert.equal(fetchCalls[0].init.headers["x-auth"], "tok");
  assert.equal(fetchCalls[0].body.requests[0].op, "command");
  assert.equal(fetchCalls[1].body.requests[0].op, "refresh");
  assert.equal(dispatched.length, 2);
  assert.deepEqual(result.patches, [
    { op: "init" },
    { op: "set_text", id: 2, text: "Refreshing" },
    { op: "set_text", id: 2, text: "Updated" },
  ]);
  assert.deepEqual(result.routes, [{ path: "/start" }, { path: "/todos" }]);
});

test("createBridgeResolver throws on non-2xx HTTP status", async () => {
  const resolveStep = createBridgeResolver("/_yuai/bridge", {
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  await assert.rejects(
    () =>
      resolveStep(
        { dispatch: () => "{}" },
        { commands: [{ command_id: 1, source: "S", command: "c" }] }
      ),
    /Yuai bridge error: HTTP 503/
  );
});

test("connectBridgeStream dispatches SSE messages, reports errors, and closes cleanly", () => {
  const listeners = new Map();
  let closed = false;
  let instance = null;

  class MockEventSource {
    constructor(url) {
      this.url = url;
      this.onmessage = null;
      instance = this;
    }
    addEventListener(name, fn) {
      listeners.set(name, fn);
    }
    close() {
      closed = true;
    }
  }

  const receivedPatches = [];
  const receivedErrors = [];
  const dispatched = [];
  const vm = {
    dispatch(raw) {
      const msg = JSON.parse(raw);
      dispatched.push(msg);
      return JSON.stringify({
        patches: [{ op: "patch", from: msg.type }],
      });
    },
  };

  const disconnect = connectBridgeStream("/_yuai/stream", vm, {
    EventSourceImpl: MockEventSource,
    onPatches: (p) => receivedPatches.push(...p),
    onError: (e) => receivedErrors.push(e),
  });

  assert.equal(instance.url, "/_yuai/stream");

  // Named "yuai" event
  listeners.get("yuai")({
    data: JSON.stringify({ type: "stream_delta", demand_id: "d1", op: "delta", value: 42 }),
  });
  // Default onmessage event
  instance.onmessage({
    data: JSON.stringify({ type: "data_result", demand_id: "d2", ok: true, value: "hi" }),
  });
  // Ignored message type
  instance.onmessage({
    data: JSON.stringify({ type: "invalidate", demands: ["d1"] }),
  });
  // Malformed JSON triggers onError
  instance.onmessage({ data: "{not-json" });

  assert.equal(dispatched.length, 2);
  assert.deepEqual(receivedPatches, [
    { op: "patch", from: "stream_delta" },
    { op: "patch", from: "data_result" },
  ]);
  assert.equal(receivedErrors.length, 1);

  disconnect();
  assert.equal(closed, true);
});

test("hydrateFromHandoff fetches bundle, decodes snapshot, restores VM, and hydrates root", async () => {
  const mac = new Uint8Array(32).fill(0x11);
  const rawSnap = new Uint8Array([10, 20, 30, 40]);
  const signedSnap = new Uint8Array(36);
  signedSnap.set(mac, 0);
  signedSnap.set(rawSnap, 32);

  const bundleBytes = new Uint8Array([0x59, 0x42, 0x43, 0x01]);
  const envelope = {
    version: 1,
    bundle_url: "/assets/app.ybc",
    snapshot: toBase64(signedSnap),
    bridge_url: "/_yuai/bridge",
    mode: "hydrate",
  };
  const doc = {
    querySelector: () => ({ textContent: JSON.stringify(envelope) }),
  };

  let fetchedUrl = null;
  let fetchedHeaders = null;
  const fetchImpl = async (url, opts) => {
    fetchedUrl = url;
    fetchedHeaders = opts?.headers;
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        return bundleBytes.buffer.slice(0);
      },
    };
  };

  let restoredArgs = null;
  const fakeVm = { dispatch: () => "{}" };
  const restoreVm = async (bBytes, sBytes) => {
    restoredArgs = { bBytes, sBytes };
    return fakeVm;
  };

  let hydratedArgs = null;
  const rootEl = { id: "root" };
  const onRoute = () => {};
  const hydrateRoot = (el, vm, resolveStep, opts) => {
    hydratedArgs = { el, vm, resolveStep, opts };
    return "hydrated-handle";
  };

  const handle = await hydrateFromHandoff(rootEl, {
    hydrateRoot,
    restoreVm,
    doc,
    fetchImpl,
    headers: { authorization: "Bearer test" },
    onRoute,
  });

  assert.equal(handle, "hydrated-handle");
  assert.equal(fetchedUrl, "/assets/app.ybc");
  assert.deepEqual(fetchedHeaders, { authorization: "Bearer test" });
  assert.deepEqual(restoredArgs.bBytes, bundleBytes);
  assert.deepEqual(restoredArgs.sBytes, rawSnap);
  assert.equal(hydratedArgs.el, rootEl);
  assert.equal(hydratedArgs.vm, fakeVm);
  assert.equal(typeof hydratedArgs.resolveStep, "function");
  assert.equal(hydratedArgs.opts.onRoute, onRoute);

  // Missing envelope throws
  await assert.rejects(
    () =>
      hydrateFromHandoff(rootEl, {
        hydrateRoot,
        restoreVm,
        doc: { querySelector: () => null },
        fetchImpl,
      }),
    /Missing <script type="application\/yuai-handoff\+json"> envelope/
  );

  // Failed bundle fetch throws
  await assert.rejects(
    () =>
      hydrateFromHandoff(rootEl, {
        hydrateRoot,
        restoreVm,
        doc,
        fetchImpl: async () => ({ ok: false, status: 404 }),
      }),
    /Failed to fetch Yuai bundle \/assets\/app\.ybc: HTTP 404/
  );
});

test("formatSseFrame and createStreamHub broadcast and unsubscribe cleanly", () => {
  const frame = formatSseFrame({
    type: "stream_delta",
    demand_id: "d1",
    op: "append",
    value: { text: "hello" },
  });
  assert.equal(
    frame,
    'event: yuai\ndata: {"type":"stream_delta","demand_id":"d1","op":"append","value":{"text":"hello"}}\n\n'
  );

  const hub = createStreamHub();
  const seenA = [];
  const seenB = [];
  const unsubA = hub.subscribe((msg) => seenA.push(msg));
  const unsubB = hub.subscribe((msg) => seenB.push(msg));

  assert.equal(hub.pushStreamDelta("d1", "append", { n: 1 }), 2);
  assert.equal(seenA.length, 1);
  assert.equal(seenB.length, 1);
  assert.deepEqual(seenA[0], {
    type: "stream_delta",
    demand_id: "d1",
    op: "append",
    value: { n: 1 },
  });

  unsubB();
  assert.equal(hub.pushDataResult("d1", true, [1, 2]), 1);
  assert.equal(hub.invalidate(["d1", "d2"]), 1);
  assert.equal(seenA.length, 3);
  assert.equal(seenB.length, 1);
  assert.deepEqual(seenA[1], {
    type: "data_result",
    demand_id: "d1",
    ok: true,
    value: [1, 2],
  });
  assert.deepEqual(seenA[2], {
    type: "invalidate",
    demands: ["d1", "d2"],
  });

  unsubA();
  assert.equal(hub.invalidate(["d1"]), 0);
});
