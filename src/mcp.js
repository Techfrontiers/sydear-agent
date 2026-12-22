// Minimal MCP client for remote servers over Streamable HTTP (JSON-RPC 2.0).
// Design: user adds a server by name + URL; we initialize, list its tools,
// convert them to OpenAI function schemas (prefixed `server__tool`), and
// dispatch calls. Servers must allow CORS from the browser, or be reached
// through a future SYDEAR MCP proxy. stdio servers arrive with the Tauri app.

export class McpClient {
  /**
   * @param {object} opts
   * @param {string} opts.name    short server name, used as tool prefix
   * @param {string} opts.url     MCP endpoint URL
   * @param {object} [opts.headers] extra headers (e.g. Authorization)
   */
  constructor({ name, url, headers = {} }) {
    this.name = name;
    this.url = url;
    this.headers = headers;
    this.sessionId = null;
    this.nextId = 1;
  }

  async #rpc(method, params = {}) {
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
        ...this.headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
    });
    this.sessionId = res.headers.get("Mcp-Session-Id") ?? this.sessionId;
    if (!res.ok) throw new Error(`MCP ${this.name} ตอบกลับ ${res.status}`);
    const body = await res.json();
    if (body.error) throw new Error(`MCP ${this.name}: ${body.error.message ?? "error"}`);
    return body.result;
  }

  async connect() {
    await this.#rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "sydear-agent", version: "0.1.0" },
    });
    // Notification: no response expected.
    await fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
        ...this.headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }).catch(() => {});
  }

  /** List tools as registry-ready entries: {name, schema, run}. */
  async listTools() {
    const result = await this.#rpc("tools/list");
    return (result?.tools ?? []).map((tool) => ({
      name: `${this.name}__${tool.name}`,
      schema: {
        name: `${this.name}__${tool.name}`,
        description: tool.description ?? "",
        parameters: tool.inputSchema ?? { type: "object", properties: {} },
      },
      run: async (args) => {
        const out = await this.#rpc("tools/call", { name: tool.name, arguments: args });
        const text = (out?.content ?? [])
          .filter((c) => c.type === "text")
          .map((c) => c.text)
          .join("\n");
        return text || JSON.stringify(out ?? {});
      },
    }));
  }
}
