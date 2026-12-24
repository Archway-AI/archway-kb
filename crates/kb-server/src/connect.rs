//! The stdio MCP config an agent needs to reach a vault, shared by
//! `archway-kb connect` and `GET /v1/kb/connect`.

use std::path::Path;

pub const DEFAULT_SERVER_NAME: &str = "archway-kb";

pub const AGENTS_SNIPPET: &str = "## Knowledge base (archway-kb MCP)
- Before deciding or changing behaviour, call `kb_context` with the task and follow the law it returns.
- Use `kb_search` to find documents and `kb_read` to open one by id or `pod://` URI.
- Treat `law/` as binding rules and `evidence/` as supporting material; cite the `pod://` URIs you relied on.
- Never edit knowledge files directly: propose changes with `kb_propose_update`, giving the reason and evidence.
- A person accepts or declines every proposal; do not assume a proposal has been applied.
- If nothing relevant comes back, say so instead of guessing.
- Never put secrets, tokens or personal data into a proposal.
";

pub fn valid_server_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// This executable's canonical path, else `archway-kb` on `PATH`.
pub fn current_binary() -> String {
    std::env::current_exe()
        .and_then(|p| p.canonicalize())
        .ok()
        .and_then(|p| p.to_str().map(str::to_string))
        .unwrap_or_else(|| "archway-kb".into())
}

/// The canonical vault directory as UTF-8.
pub fn vault_arg(root: &Path) -> Result<String, String> {
    let root = root
        .canonicalize()
        .map_err(|e| format!("{}: {e}", root.display()))?;
    root.to_str()
        .map(str::to_string)
        .ok_or_else(|| format!("{} is not valid UTF-8", root.display()))
}

pub fn mcp_args(vault: &str) -> Vec<String> {
    vec!["mcp".into(), "--vault".into(), vault.into()]
}

/// One `mcpServers` entry: `{ command, args }`.
pub fn mcp_server(bin: &str, vault: &str) -> serde_json::Value {
    serde_json::json!({ "command": bin, "args": mcp_args(vault) })
}

/// `{ "mcpServers": { name: server } }`, the shape Claude Code and Cursor read.
pub fn mcp_json(name: &str, bin: &str, vault: &str) -> serde_json::Value {
    serde_json::json!({ "mcpServers": { name: mcp_server(bin, vault) } })
}

/// A TOML basic string. JSON string escapes are a subset of TOML's.
fn toml_str(s: &str) -> String {
    serde_json::Value::String(s.to_string()).to_string()
}

/// The `[mcp_servers.<name>]` table for Codex's `config.toml`.
pub fn codex_toml(name: &str, bin: &str, vault: &str) -> String {
    let key = if name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
    {
        name.to_string()
    } else {
        toml_str(name)
    };
    let args: Vec<String> = mcp_args(vault).iter().map(|a| toml_str(a)).collect();
    format!(
        "[mcp_servers.{key}]\ncommand = {}\nargs = [{}]\n",
        toml_str(bin),
        args.join(", ")
    )
}
