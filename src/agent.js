// Channel-independent. Commit a turn only after every tool request has a reply.
export async function runTurn({
  chat, registry, history, system, text, signal, approve = async () => false,
  onText = () => {}, onTool = () => {}, maxCalls = 8,
}) {
  const turn = [{ role: "user", content: text }];
  const check = () => signal?.throwIfAborted();
  let calls = 0;
  for (let round = 0; round < 8; round++) {
    check();
    const { content, toolCalls = [] } = await chat({
      messages: [{ role: "system", content: system }, ...history, ...turn],
      tools: registry.schemas(), signal, onDelta: onText,
    });
    check();
    if (!toolCalls.length) {
      if (!content) throw new Error("โมเดลไม่ได้ส่งคำตอบ");
      turn.push({ role: "assistant", content });
      history.push(...turn);
      return { content, calls };
    }
    if (round === 7 || calls + toolCalls.length > maxCalls)
      throw new Error("หยุดก่อนเรียกเครื่องมือเพิ่ม เพราะถึงเพดานงานนี้");
    const ids = new Set();
    const requests = toolCalls.map(({ id, name, arguments: raw }) => {
      if (!id || ids.has(id) || !registry.has(name))
        throw new Error("คำขอเครื่องมือไม่ถูกต้องหรือเครื่องมือปิดอยู่");
      ids.add(id);
      let args;
      try { args = JSON.parse(raw || "{}"); }
      catch { throw new Error("ข้อมูลเครื่องมือไม่ถูกต้อง"); }
      if (!args || typeof args !== "object" || Array.isArray(args))
        throw new Error("ข้อมูลเครื่องมือไม่ถูกต้อง");
      return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
    });
    turn.push({ role: "assistant", content: content || null, tool_calls: requests });
    for (const req of requests) {
      check();
      const { name, arguments: raw } = req.function;
      calls++;
      const descriptor = registry.describe ? registry.describe(name) : null;
      if (!await approve(name, raw, descriptor)) throw new Error("ยกเลิกงานก่อนเรียก " + name);
      check();
      if (descriptor && registry.isCurrent && !registry.isCurrent(name, descriptor))
        throw new Error("ยกเลิกงาน เพราะเครื่องมือ " + name + " ถูกปิด ลบ หรือเปลี่ยนปลายทางแล้ว");
      onTool(name);
      const output = await registry.call(name, raw, signal, descriptor);
      check();
      turn.push({ role: "tool", tool_call_id: req.id, content: String(output).slice(0, 16000) });
    }
  }
}
