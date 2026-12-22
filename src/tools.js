// Tool registry — one place where skill tools and MCP tools meet.
// Approval metadata lives with the registered tool itself. Callers must never
// infer an endpoint or owner from a tool name (server names may end in "_").
let nextGeneration = 1;

export class ToolRegistry {
  #tools = new Map();

  register(name, schema, run, metadata = {}) {
    if (this.has(name) || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new Error("ชื่อเครื่องมือซ้ำหรือไม่ถูกต้อง");
    const descriptor = Object.freeze({
      name,
      kind: metadata.kind || "local",
      serverName: metadata.serverName || null,
      endpoint: metadata.endpoint || null,
      remoteToolName: metadata.remoteToolName || null,
      connectionId: metadata.connectionId || null,
      readOnly: Boolean(metadata.readOnly),
      generation: nextGeneration++,
    });
    this.#tools.set(name, {
      schema: { type: "function", function: schema }, run, descriptor,
      isActive: typeof metadata.isActive === "function" ? metadata.isActive : () => true,
    });
    return descriptor;
  }

  schemas() { return [...this.#tools.values()].map(t => t.schema); }
  has(name) { return this.#tools.has(name); }
  describe(name) { return this.#tools.get(name)?.descriptor || null; }

  // An approval is valid only for the exact registration it was shown for,
  // and only while that connection is still present and enabled.
  isCurrent(name, descriptor) {
    const tool = this.#tools.get(name);
    return Boolean(tool && descriptor && tool.descriptor === descriptor && tool.isActive());
  }

  unregister(name) { return this.#tools.delete(name); }

  async call(name, argsJson, signal, descriptor) {
    const tool = this.#tools.get(name);
    if (!tool) return `เครื่องมือ ${name} ไม่มีอยู่`;
    if (descriptor && !this.isCurrent(name, descriptor))
      return `เครื่องมือ ${name} ถูกปิดหรือเปลี่ยนปลายทางแล้ว ยกเลิกการเรียก`;
    let args = {};
    try { args = argsJson ? JSON.parse(argsJson) : {}; }
    catch { return `อาร์กิวเมนต์ของ ${name} ไม่ใช่ JSON ที่ถูกต้อง`; }
    try {
      const result = await tool.run(args, signal);
      // Tools may return { text, media } to hand images to the UI out of band.
      if (result && typeof result === "object" && typeof result.text === "string")
        return { text: result.text, media: Array.isArray(result.media) ? result.media : [] };
      return String(result);
    }
    catch (err) {
      const message = String(err?.message ?? err).replace(/Bearer\s+\S+/gi, "[redacted]")
        .replace(/\bibk_[A-Za-z0-9]+/g, "[redacted]");
      return `เครื่องมือ ${name} ทำงานพลาด: ${message}`;
    }
  }
}
