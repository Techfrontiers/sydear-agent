async function responseFor(res, id) {
  if (!res.headers.get("content-type")?.includes("text/event-stream")) {
    const body = await res.json();
    if (body.id !== id) throw new Error("MCP response ID mismatch");
    return body;
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("MCP stream ended early");
      buffer += value;
      if (buffer.length > 1048576) throw new Error("MCP event too large");
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop();
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5)).join("\n");
        if (!data.trim()) continue;
        const body = JSON.parse(data);
        if (body.id === id) return body;
      }
    }
  } finally { reader.cancel().catch(() => {}); }
}

export class McpClient {
  constructor({ name, url, token }) {
    const endpoint = new URL(url);
    if (!/^[a-zA-Z0-9_-]{1,24}$/.test(name) || name.includes("__"))
      throw new Error("ชื่อใช้ A–Z, a–z, 0–9, - หรือ _ ไม่เกิน 24 ตัว ห้ามใช้ __");
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
        endpoint.search || endpoint.hash)
      throw new Error("ใช้ HTTPS โดยไม่ใส่คีย์หรือพารามิเตอร์ใน URL");
    this.name = name;
    this.url = endpoint.href;
    this.token = token;
    this.nextId = 1;
    this.version = "2025-03-26";
    this.connectionId = globalThis.crypto?.randomUUID?.() ||
      `mcp-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  async #rpc(method, params, signal) {
    const notify = method === "notifications/initialized";
    const id = notify ? undefined : this.nextId++;
    const timeout = AbortSignal.timeout(20000);
    const res = await fetch(this.url, {
      method: "POST", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        ...(this.token && { Authorization: "Bearer " + this.token }),
        ...(this.sessionId && { "Mcp-Session-Id": this.sessionId }),
        ...(method !== "initialize" && { "MCP-Protocol-Version": this.version }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    if (!res.ok) throw new Error("MCP HTTP " + res.status);
    if (notify) return;
    if (method === "initialize") this.sessionId = res.headers.get("Mcp-Session-Id");
    const body = await responseFor(res, id);
    if (body.error || !body.result) throw new Error("MCP failed: " + method);
    return body.result;
  }

  async connect() {
    const init = await this.#rpc("initialize", {
      protocolVersion: this.version, capabilities: {},
      clientInfo: { name: "sydear-agent", version: "0.2.0" },
    });
    if (init.protocolVersion !== this.version) throw new Error("MCP version unsupported");
    await this.#rpc("notifications/initialized", {});
    const tools = [];
    let cursor;
    for (let page = 0; page < 10; page++) {
      const result = await this.#rpc("tools/list", { cursor });
      if (!Array.isArray(result.tools)) throw new Error("MCP ส่งรายการเครื่องมือไม่ถูกต้อง");
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor) return tools;
    }
    throw new Error("MCP มีเครื่องมือเกิน 10 หน้า");
  }

  register(registry, tools, isActive = () => true) {
    for (const tool of tools) {
      if (!tool || typeof tool.name !== "string" || !tool.inputSchema ||
          typeof tool.inputSchema !== "object" || Array.isArray(tool.inputSchema))
        throw new Error("MCP ส่งข้อมูลเครื่องมือไม่ถูกต้อง");
      const name = this.name + "__" + tool.name;
      registry.register(name, {
        name, description: tool.description || "", parameters: tool.inputSchema,
      }, async (args, signal) => {
        const out = await this.#rpc("tools/call", { name: tool.name, arguments: args }, signal);
        const text = out.content?.filter(c => c.type === "text").map(c => c.text).join("\n");
        return (out.isError ? "MCP error: " : "") + (text || JSON.stringify(out.structuredContent ?? {}));
      }, {
        kind: "mcp", serverName: this.name, endpoint: this.url,
        remoteToolName: tool.name, connectionId: this.connectionId, isActive,
      });
    }
  }
}
