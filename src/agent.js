// Channel-independent. Commit a turn only after every tool request has a reply.
import { fitImagesToBudget, stripUiFields } from "./attachments.js";
import { anySignal, createTimeoutSignal, envTimeouts, isTimeoutError } from "./timeouts.js";

export async function runTurn({
  chat, registry, history, system, text, signal, approve = async () => false,
  onText = () => {}, onTool = () => {}, maxCalls = 8, timeouts,
}) {
  const limits = { ...envTimeouts(), ...timeouts };
  const turnTimer = createTimeoutSignal(limits.turnMs, "งานนี้ใช้เวลานานเกินกำหนด ลองแบ่งงานแล้วส่งใหม่");
  const turnSignal = anySignal([signal, turnTimer.signal]);
  const turn = [{ role: "user", content: text }];
  const check = () => {
    if (turnTimer.signal.aborted && !signal?.aborted)
      throw Object.assign(new Error("งานนี้ใช้เวลานานเกินกำหนด ลองแบ่งงานแล้วส่งใหม่"), { kind: "timeout" });
    turnSignal?.throwIfAborted();
  };
  let calls = 0;
  try {
    for (let round = 0; round < 8; round++) {
      check();
      const llmTimer = createTimeoutSignal(limits.llmMs, "เกตเวย์ตอบช้าเกินกำหนด ลองใหม่อีกครั้ง");
      let content, toolCalls = [];
      try {
        ({ content, toolCalls = [] } = await chat({
          // Older images are replaced by a note only in the outgoing request
          // when the image data would exceed the gateway input limit.
          messages: fitImagesToBudget(stripUiFields([{ role: "system", content: system }, ...history, ...turn])),
          tools: registry.schemas(), signal: anySignal([turnSignal, llmTimer.signal]), onDelta: onText,
        }));
      } catch (err) {
        if (llmTimer.signal.aborted && !signal?.aborted && !turnTimer.signal.aborted)
          throw Object.assign(new Error("เกตเวย์ตอบช้าเกินกำหนด ลองใหม่อีกครั้ง"), { kind: "timeout" });
        if (turnTimer.signal.aborted && !signal?.aborted)
          throw Object.assign(new Error("งานนี้ใช้เวลานานเกินกำหนด ลองแบ่งงานแล้วส่งใหม่"), { kind: "timeout" });
        throw err;
      } finally { llmTimer.clear(); }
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
        let toolMedia = [];
        const toolTimer = createTimeoutSignal(limits.toolMs, "เครื่องมือหรือเครื่องใช้เวลานานเกินกำหนด");
        const toolSignal = anySignal([turnSignal, toolTimer.signal]);
        let output;
        try {
          const callPromise = registry.call(name, raw, toolSignal, descriptor);
          callPromise.catch(() => {});
          output = await Promise.race([
            callPromise,
            new Promise((_, reject) => {
              if (!toolSignal) return;
              const fail = () => reject(toolSignal.reason || new Error("เครื่องมือหรือเครื่องใช้เวลานานเกินกำหนด"));
              if (toolSignal.aborted) fail();
              else toolSignal.addEventListener("abort", fail, { once: true });
            }),
          ]);
        } catch (err) {
          if (toolTimer.signal.aborted && !signal?.aborted)
            throw Object.assign(new Error("เครื่องมือหรือเครื่องใช้เวลานานเกินกำหนด"), { kind: "timeout" });
          throw err;
        } finally { toolTimer.clear(); }
        if (toolTimer.signal.aborted && !signal?.aborted)
          throw Object.assign(new Error("เครื่องมือหรือเครื่องใช้เวลานานเกินกำหนด"), { kind: "timeout" });
        check();
        if (output && typeof output === "object" && typeof output.text === "string") {
          toolMedia = Array.isArray(output.media) ? output.media : [];
          output = output.text;
        }
        onTool(name, { media: toolMedia });
        turn.push({ role: "tool", tool_call_id: req.id, content: String(output).slice(0, 16000) });
      }
    }
  } catch (err) {
    if (isTimeoutError(err) || (turnTimer.signal.aborted && !signal?.aborted)) {
      if (signal?.aborted) throw err;
      if (turnTimer.signal.aborted)
        throw Object.assign(new Error("งานนี้ใช้เวลานานเกินกำหนด ลองแบ่งงานแล้วส่งใหม่"), { kind: "timeout" });
    }
    throw err;
  } finally {
    turnTimer.clear();
  }
}
