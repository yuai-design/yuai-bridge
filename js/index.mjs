/**
 * Browser/JS client side of `yuai-bridge` (`yuai-wire/v1`).
 * Works with `@yuai-design/target-web` or any custom client renderer.
 */

export function readHandoffEnvelope(doc = globalThis.document) {
  if (!doc) return null;
  const el = doc.querySelector('script[type="application/yuai-handoff+json"]');
  if (!el || !el.textContent) return null;
  return JSON.parse(el.textContent);
}

export function decodeSnapshotBytes(b64, { stripMac = true } = {}) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return stripMac && bytes.length > 32 ? bytes.subarray(32) : bytes;
}

export function batchToBridgeRequests(batch) {
  const requests = [];
  for (const cmd of batch.commands || []) {
    requests.push({
      op: "command",
      command_id: cmd.command_id,
      source: cmd.source,
      command: cmd.command,
      args: cmd.args || {},
    });
  }
  for (const d of batch.demands || []) {
    if (d.op === "subscribe" || d.op === "refresh") {
      const req = {
        op: d.op,
        demand_id: d.demand_id,
        source: d.source,
        query: d.query,
        args: d.args || {},
      };
      if (d.seq !== undefined && d.seq !== null) req.seq = d.seq;
      requests.push(req);
    } else if (d.op === "unsubscribe") {
      requests.push({
        op: "unsubscribe",
        demand_id: d.demand_id,
      });
    }
  }
  return requests;
}

export function createBridgeResolver(
  bridgeUrl,
  { fetchImpl = globalThis.fetch, headers = {}, maxRounds = 8 } = {}
) {
  return async function resolveStep(vm, firstBatch) {
    const allPatches = [...(firstBatch.patches || [])];
    const allRoutes = [...(firstBatch.routes || [])];
    let current = firstBatch;

    for (let round = 0; round < maxRounds; round++) {
      const requests = batchToBridgeRequests(current);
      if (requests.length === 0) break;

      const res = await fetchImpl(bridgeUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...headers,
        },
        body: JSON.stringify({ requests }),
      });
      if (!res.ok) {
        throw new Error(`Yuai bridge error: HTTP ${res.status}`);
      }
      const reply = await res.json();
      const responses = reply.responses || [];
      if (responses.length === 0) break;

      const nextDemands = [];
      const nextCommands = [];
      for (const msg of responses) {
        if (
          msg.type === "data_result" ||
          msg.type === "stream_delta" ||
          msg.type === "command_result"
        ) {
          const out = JSON.parse(vm.dispatch(JSON.stringify(msg)));
          if (out.patches) allPatches.push(...out.patches);
          if (out.routes) allRoutes.push(...out.routes);
          if (out.demands) nextDemands.push(...out.demands);
          if (out.commands) nextCommands.push(...out.commands);
        }
      }
      current = { demands: nextDemands, commands: nextCommands };
    }

    return { patches: allPatches, routes: allRoutes };
  };
}

export function connectBridgeStream(
  streamUrl,
  vm,
  {
    EventSourceImpl = globalThis.EventSource,
    onPatches,
    onError,
    onInvalidate,
    onReconnect,
    reconnect = true,
    baseDelayMs = 500,
    maxDelayMs = 15000,
  } = {}
) {
  let es = null;
  let closed = false;
  let attempt = 0;
  let timer = null;

  const handle = (ev) => {
    attempt = 0;
    try {
      const msg = JSON.parse(ev.data);
      if (
        msg.type === "data_result" ||
        msg.type === "stream_delta" ||
        msg.type === "command_result"
      ) {
        const out = JSON.parse(vm.dispatch(JSON.stringify(msg)));
        if (onPatches && out.patches && out.patches.length > 0) {
          onPatches(out.patches);
        }
      } else if (msg.type === "invalidate" && onInvalidate) {
        onInvalidate(msg.demands || []);
      }
    } catch (err) {
      if (onError) onError(err);
    }
  };

  function connect() {
    if (closed) return;
    es = new EventSourceImpl(streamUrl);
    es.addEventListener("yuai", handle);
    es.onmessage = handle;
    es.onopen = () => {
      if (attempt > 0 && onReconnect) onReconnect(attempt);
      attempt = 0;
    };
    es.onerror = (err) => {
      if (onError) onError(err);
      if (closed || !reconnect) return;
      try {
        es?.close?.();
      } catch {}
      attempt += 1;
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      timer = setTimeout(connect, delay);
    };
  }

  connect();

  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    try {
      es?.close?.();
    } catch {}
  };
}

export async function hydrateFromHandoff(
  rootEl,
  {
    hydrateRoot,
    restoreVm,
    doc = globalThis.document,
    fetchImpl = globalThis.fetch,
    headers = {},
    onRoute,
  } = {}
) {
  const envelope = readHandoffEnvelope(doc);
  if (!envelope) {
    throw new Error('Missing <script type="application/yuai-handoff+json"> envelope');
  }
  const bundleRes = await fetchImpl(envelope.bundle_url, { headers });
  if (!bundleRes.ok) {
    throw new Error(`Failed to fetch Yuai bundle ${envelope.bundle_url}: HTTP ${bundleRes.status}`);
  }
  const bundleBytes = new Uint8Array(await bundleRes.arrayBuffer());
  const snapBytes = decodeSnapshotBytes(envelope.snapshot);
  const vm = await restoreVm(bundleBytes, snapBytes);
  const resolveStep = createBridgeResolver(envelope.bridge_url, { fetchImpl, headers });
  return hydrateRoot(rootEl, vm, resolveStep, { onRoute });
}

export function formatSseFrame(response) {
  return `event: yuai\ndata: ${JSON.stringify(response)}\n\n`;
}

export function createStreamHub() {
  const listeners = new Set();

  function broadcast(response) {
    let delivered = 0;
    for (const listener of Array.from(listeners)) {
      listener(response);
      delivered += 1;
    }
    return delivered;
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    pushStreamDelta(demandId, op, value) {
      return broadcast({
        type: "stream_delta",
        demand_id: demandId,
        op: op || "delta",
        value,
      });
    },
    pushDataResult(demandId, ok, value) {
      return broadcast({
        type: "data_result",
        demand_id: demandId,
        ok: Boolean(ok),
        value,
      });
    },
    invalidate(demands) {
      return broadcast({
        type: "invalidate",
        demands: Array.from(demands || []),
      });
    },
  };
}
