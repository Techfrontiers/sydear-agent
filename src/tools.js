// Tool registry — one place where skill tools and MCP tools meet.
// The agent loop asks the registry for OpenAI function schemas to send to
// the model, and dispatches tool_calls back through it.

export class ToolRegistry {
  #tools = new Map(); // name -> {schema, run}

  /**
   * @param {string} name unique tool name (prefix MCP tools with server name)
   * @param {object} schema OpenAI function schema {name, description, parameters}
   * @param {(args:object)=>Promise<string>} run executes the tool, returns text
   */
  register(name, schema, run) {
    this.#tools.set(name, { schema: { type: "function", function: schema }, run });
  }

  /** OpenAI `tools` array for the chat request. */
  schemas() {
    return [...this.#tools.values()].map((t) => t.schema);
  }

  has(name) {
    return this.#tools.has(name);
  }

  /** Run one tool call; errors come back as text so the model can recover. */
  async call(name, argsJson) {
    const tool = this.#tools.get(name);
    if (!tool) return `เครื่องมือ ${name} ไม่มีอยู่`;
    let args = {};
    try { args = argsJson ? JSON.parse(argsJson) : {}; }
    catch { return `อาร์กิวเมนต์ของ ${name} ไม่ใช่ JSON ที่ถูกต้อง`; }
    try {
      return String(await tool.run(args));
    } catch (err) {
      return `เครื่องมือ ${name} ทำงานพลาด: ${err?.message ?? err}`;
    }
  }
}
