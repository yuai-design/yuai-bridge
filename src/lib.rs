use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use yuai::html;
use yuai::ir::Bundle;
use yuai::protocol::{DemandOp, InputEvent, OutputBatch, RenderedNode, StreamDeliveryOp};
use yuai::signing;
use yuai::value::Value;
use yuai::vm::Vm;

pub const WIRE_VERSION: u32 = 1;

/// How a client should run after receiving a server-rendered handoff envelope.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffMode {
    /// Hydrate a local client VM from the signed snapshot and use the Source Bridge for remote data.
    #[default]
    Hydrate,
    /// Keep UI execution on the server (e.g. htmx or thin-client patch mode).
    Server,
    /// Start in server mode immediately and upgrade to a hydrated client VM once ready.
    Auto,
}

/// Server Target -> Client Source VM handoff envelope (`yuai-wire/v1`).
///
/// Works identically for Web (`<script type="application/yuai-handoff+json">`)
/// and native clients (`GET /_yuai/handoff`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffEnvelope {
    pub version: u32,
    pub bundle_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_hash: Option<String>,
    /// Base64-encoded HMAC-SHA256 signed `.ysnap` bytes.
    pub snapshot: String,
    pub bridge_url: String,
    #[serde(default)]
    pub mode: HandoffMode,
}

impl HandoffEnvelope {
    /// Snapshot a live server `Vm`, sign it with `secret`, and build a handoff envelope.
    pub fn from_vm(
        vm: &Vm,
        secret: &[u8],
        bundle_url: impl Into<String>,
        bridge_url: impl Into<String>,
        mode: HandoffMode,
    ) -> Result<Self, String> {
        let raw_snap = vm.snapshot().map_err(|e| format!("snapshot failed: {e}"))?;
        let signed = signing::sign_snapshot(&raw_snap, secret);
        let b64 = base64::engine::general_purpose::STANDARD.encode(signed);
        Ok(Self {
            version: WIRE_VERSION,
            bundle_url: bundle_url.into(),
            bundle_hash: None,
            snapshot: b64,
            bridge_url: bridge_url.into(),
            mode,
        })
    }

    pub fn with_bundle_hash(mut self, hash: impl Into<String>) -> Self {
        self.bundle_hash = Some(hash.into());
        self
    }

    /// Verify the HMAC signature and restore a `Vm` (server-side verification).
    pub fn restore_vm(&self, bundle: Bundle, secret: &[u8]) -> Result<Vm, String> {
        let signed = base64::engine::general_purpose::STANDARD
            .decode(&self.snapshot)
            .map_err(|e| format!("invalid base64 snapshot: {e}"))?;
        Vm::restore_signed(bundle, &signed, secret)
    }

    /// Restore a client `Vm` from a server-issued signed snapshot without needing the server's secret.
    pub fn restore_vm_client(&self, bundle: Bundle) -> Result<Vm, String> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&self.snapshot)
            .map_err(|e| format!("invalid base64 snapshot: {e}"))?;
        if bytes.len() > 32 {
            if let Ok(vm) = Vm::restore(bundle.clone(), &bytes[32..]) {
                return Ok(vm);
            }
        }
        Vm::restore(bundle, &bytes).map_err(|e| format!("restore failed: {e}"))
    }

    /// Render a complete SSR HTML snippet containing compiled CSS, the `data-yuai-root` DOM,
    /// and the `<script type="application/yuai-handoff+json">` handoff envelope.
    pub fn render_ssr_document(&self, bundle: &Bundle, nodes: &[RenderedNode]) -> String {
        let css = html::compile_css(bundle);
        let mut out = String::new();
        if !css.trim().is_empty() {
            out.push_str("<style data-yuai-css>");
            out.push_str(&css);
            out.push_str("</style>\n");
        }
        out.push_str("<div data-yuai-root>");
        out.push_str(&html::render_nodes_html(nodes));
        out.push_str("</div>\n");
        let json = serde_json::to_string(self).unwrap_or_else(|_| "{}".into());
        let safe_json = json.replace("</", "<\\/");
        out.push_str("<script type=\"application/yuai-handoff+json\">");
        out.push_str(&safe_json);
        out.push_str("</script>");
        out
    }
}

/// Client VM (Source side) -> Server Sources request (`yuai-wire/v1`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum BridgeRequest {
    Subscribe {
        demand_id: String,
        source: String,
        query: String,
        #[serde(default)]
        args: BTreeMap<String, serde_json::Value>,
    },
    Unsubscribe {
        demand_id: String,
    },
    Refresh {
        demand_id: String,
        source: String,
        query: String,
        #[serde(default)]
        args: BTreeMap<String, serde_json::Value>,
    },
    Command {
        command_id: u32,
        source: String,
        command: String,
        #[serde(default)]
        args: BTreeMap<String, serde_json::Value>,
    },
}

impl BridgeRequest {
    /// Extract all remote source demands and commands emitted by a client VM's `OutputBatch`.
    pub fn from_output_batch(batch: &OutputBatch) -> Vec<Self> {
        let mut out = Vec::with_capacity(batch.commands.len() + batch.demands.len());
        for cmd in &batch.commands {
            let args = cmd
                .args
                .iter()
                .map(|(k, v)| (k.clone(), v.to_json()))
                .collect();
            out.push(Self::Command {
                command_id: cmd.command_id,
                source: cmd.source.clone(),
                command: cmd.command.clone(),
                args,
            });
        }
        for d in &batch.demands {
            match d {
                DemandOp::Subscribe {
                    demand_id,
                    source,
                    query,
                    args,
                    ..
                } => {
                    let jargs = args.iter().map(|(k, v)| (k.clone(), v.to_json())).collect();
                    out.push(Self::Subscribe {
                        demand_id: demand_id.clone(),
                        source: source.clone(),
                        query: query.clone(),
                        args: jargs,
                    });
                }
                DemandOp::Unsubscribe { demand_id } => {
                    out.push(Self::Unsubscribe {
                        demand_id: demand_id.clone(),
                    });
                }
                DemandOp::Refresh {
                    demand_id,
                    source,
                    query,
                    args,
                } => {
                    let jargs = args.iter().map(|(k, v)| (k.clone(), v.to_json())).collect();
                    out.push(Self::Refresh {
                        demand_id: demand_id.clone(),
                        source: source.clone(),
                        query: query.clone(),
                        args: jargs,
                    });
                }
            }
        }
        out
    }
}

/// Server Sources -> Client VM response (`yuai-wire/v1`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BridgeResponse {
    DataResult {
        demand_id: String,
        ok: bool,
        value: serde_json::Value,
    },
    StreamDelta {
        demand_id: String,
        #[serde(default)]
        op: StreamDeliveryOp,
        value: serde_json::Value,
    },
    CommandResult {
        command_id: u32,
        ok: bool,
        value: serde_json::Value,
    },
    Invalidate {
        demands: Vec<String>,
    },
}

impl BridgeResponse {
    /// Convert a wire response into a `Vm` `InputEvent` (returns `None` for `Invalidate`).
    pub fn to_input_event(&self) -> Option<InputEvent> {
        match self {
            Self::DataResult {
                demand_id,
                ok,
                value,
            } => Some(InputEvent::DataResult {
                demand_id: demand_id.clone(),
                ok: *ok,
                value: Value::from_json(value),
            }),
            Self::StreamDelta {
                demand_id,
                op,
                value,
            } => Some(InputEvent::StreamDelta {
                demand_id: demand_id.clone(),
                op: *op,
                value: Value::from_json(value),
            }),
            Self::CommandResult {
                command_id,
                ok,
                value,
            } => Some(InputEvent::CommandResult {
                command_id: *command_id,
                ok: *ok,
                value: Value::from_json(value),
            }),
            Self::Invalidate { .. } => None,
        }
    }
}

/// Batched HTTP POST body for `POST /_yuai/bridge`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BridgeBatchRequest {
    pub requests: Vec<BridgeRequest>,
}

/// Batched HTTP POST response from `POST /_yuai/bridge`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BridgeBatchResponse {
    pub responses: Vec<BridgeResponse>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use yuai::protocol::Route;

    fn find_all_tag_ids(nodes: &[RenderedNode], target: &str) -> Vec<u32> {
        let mut out = Vec::new();
        for n in nodes {
            if let RenderedNode::Element {
                id, tag, children, ..
            } = n
            {
                if tag == target {
                    out.push(*id);
                }
                out.extend(find_all_tag_ids(children, target));
            }
        }
        out
    }

    #[test]
    fn server_vm_handoff_to_client_vm_and_source_bridge() {
        let src = r##"
source Greeter {
  query greeting(name: String) : String
  command rename(next: String) : Result(String, String) invalidates [greeting]
}

component Main {
  signal localCount = 0
  signal greeting => Greeter.greeting(name: "World")
  signal rename = Greeter.rename

  render {
    <Column>
      <Text>"local:#{localCount}"</Text>
      {when greeting {
        Pending => <Text>"loading"</Text>
        Ready(msg) => <Text>"remote:#{msg}"</Text>
      }}
      <Button onClick={localCount = localCount + 1}>"IncLocal"</Button>
      <Button onClick={rename(next: "Yuai")}>"RenameRemote"</Button>
    </Column>
  }
}
"##;
        let bundle = yuai::compile(src).expect("compile");
        let secret = b"bridge-test-secret";

        // 1. Server VM mounts and populates initial query
        let (mut server_vm, init_batch) = Vm::init(bundle.clone(), Route::default());
        let init_reqs = BridgeRequest::from_output_batch(&init_batch);
        let demand_id = match &init_reqs[0] {
            BridgeRequest::Subscribe { demand_id, .. } => demand_id.clone(),
            other => panic!("expected Subscribe, got {other:?}"),
        };
        let _ = server_vm.dispatch(
            BridgeResponse::DataResult {
                demand_id: demand_id.clone(),
                ok: true,
                value: serde_json::json!("Hello World"),
            }
            .to_input_event()
            .unwrap(),
        );

        let envelope = HandoffEnvelope::from_vm(
            &server_vm,
            secret,
            "/assets/app.ybc",
            "/_yuai/bridge",
            HandoffMode::Hydrate,
        )
        .expect("envelope");
        let ssr = envelope.render_ssr_document(&bundle, &server_vm.rendered);
        assert!(ssr.contains("application/yuai-handoff+json"));
        assert!(ssr.contains("remote:Hello World"));

        // 2. Client VM hydrates from signed envelope with warm cache
        let mut client_vm = envelope.restore_vm_client(bundle).expect("client restore");
        assert!(html::render_nodes_html(&client_vm.rendered).contains("remote:Hello World"));

        // 3. Local signal click produces ZERO bridge requests
        let btns = find_all_tag_ids(&client_vm.rendered, "Button");
        let local_batch = client_vm.dispatch(InputEvent::UserEvent {
            node_id: btns[0],
            event: "click".into(),
            payload: Value::Null,
        });
        assert!(BridgeRequest::from_output_batch(&local_batch).is_empty());
        assert!(html::render_nodes_html(&client_vm.rendered).contains("local:1"));

        // 4. Remote command crosses Source Bridge and triggers refresh
        let remote_batch = client_vm.dispatch(InputEvent::UserEvent {
            node_id: btns[1],
            event: "click".into(),
            payload: Value::Null,
        });
        let reqs = BridgeRequest::from_output_batch(&remote_batch);
        let cmd_id = match &reqs[0] {
            BridgeRequest::Command { command_id, .. } => *command_id,
            other => panic!("expected Command, got {other:?}"),
        };
        let after_cmd = client_vm.dispatch(
            BridgeResponse::CommandResult {
                command_id: cmd_id,
                ok: true,
                value: serde_json::json!("Hi Yuai"),
            }
            .to_input_event()
            .unwrap(),
        );
        let refresh = BridgeRequest::from_output_batch(&after_cmd);
        assert!(refresh
            .iter()
            .any(|r| matches!(r, BridgeRequest::Refresh { demand_id: d, .. } if d == &demand_id)));
        let _ = client_vm.dispatch(
            BridgeResponse::DataResult {
                demand_id,
                ok: true,
                value: serde_json::json!("Hi Yuai World"),
            }
            .to_input_event()
            .unwrap(),
        );
        let final_html = html::render_nodes_html(&client_vm.rendered);
        assert!(final_html.contains("local:1"));
        assert!(final_html.contains("remote:Hi Yuai World"));
    }
}
