//! stdio MCP server: newline-delimited JSON-RPC 2.0, exactly four tools.

use crate::App;
use kb_core::config::PrincipalConfig;
use kb_store_sqlite::api::*;
use serde_json::{Value, json};
use std::io::{BufRead, Write};

pub const TOOLS_JSON: &str = include_str!("../../../packages/kb-contract/schema/mcp-tools.json");
pub const TOOL_NAMES: [&str; 4] = ["kb_search", "kb_read", "kb_context", "kb_propose_update"];
const PROTOCOL: &str = "2025-06-18";

fn parse<T: serde::de::DeserializeOwned>(args: Value) -> KbResult<T> {
    serde_json::from_value(args).map_err(|e| KbError::BadRequest(e.to_string()))
}

fn ok<T: serde::Serialize>(v: KbResult<T>) -> KbResult<Value> {
    v.map(|x| serde_json::to_value(x).unwrap())
}

pub fn call_tool(app: &App, who: &PrincipalConfig, name: &str, args: Value) -> KbResult<Value> {
    match name {
        "kb_search" => {
            let input = parse::<KbSearchInput>(args)?.validate()?;
            ok(app.with(who, |s, l, e| s.search(l, &input, e)))
        }
        "kb_read" => {
            let input = parse::<KbReadInput>(args)?;
            ok(app.with(who, |s, l, _| s.read(l, input)))
        }
        "kb_context" => {
            let input = parse::<KbContextInput>(args)?;
            ok(app.with(who, |s, l, e| s.context(l, input, e)))
        }
        "kb_propose_update" => {
            let input = parse::<KbProposeUpdateInput>(args)?;
            ok(app
                .config()
                .and_then(|cfg| app.with(who, |s, l, _| s.propose(l, &cfg, input))))
        }
        other => Err(KbError::BadRequest(format!("unknown tool {other:?}"))),
    }
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// One request line in, at most one response line out (notifications get none).
pub fn handle_line(app: &App, who: &PrincipalConfig, line: &str) -> Option<String> {
    let msg: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(_) => return Some(rpc_error(Value::Null, -32700, "parse error").to_string()),
    };
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let id = id?;
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => json!({
            "protocolVersion": params.get("protocolVersion").and_then(Value::as_str).unwrap_or(PROTOCOL),
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "archway-kb", "version": env!("CARGO_PKG_VERSION") },
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": serde_json::from_str::<Value>(TOOLS_JSON).unwrap() }),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call_tool(app, who, name, args) {
                Ok(v) => {
                    json!({ "content": [{ "type": "text", "text": v.to_string() }], "structuredContent": v, "isError": false })
                }
                Err(e) => {
                    json!({ "content": [{ "type": "text", "text": e.body().to_string() }], "isError": true })
                }
            }
        }
        _ => return Some(rpc_error(id, -32601, "method not found").to_string()),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string())
}

pub fn run_stdio(
    app: &App,
    who: &PrincipalConfig,
    input: impl BufRead,
    mut output: impl Write,
) -> std::io::Result<()> {
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        if let Some(resp) = handle_line(app, who, &line) {
            writeln!(output, "{resp}")?;
            output.flush()?;
        }
    }
    Ok(())
}
