// SYDEAR Gateway client — OpenAI-compatible chat completions with SSE streaming.
// The user's API key is read from localStorage by the caller and only ever
// sent to the configured provider origin. Never embed a real key in code.

import { createProvider, GATEWAY_BASE, MODELS } from "./provider.js";
import { envTimeouts } from "./timeouts.js";

export { GATEWAY_BASE, MODELS };

/**
 * Stream a chat completion.
 * @param {object} opts
 * @param {string} opts.apiKey   user's SYDEAR Gateway key
 * @param {string} opts.model
 * @param {Array}  opts.messages OpenAI-style messages
 * @param {Array}  [opts.tools]  OpenAI function tool schemas (skills + MCP)
 * @param {number} [opts.maxTokens] max output tokens
 * @param {object} [opts.streamOptions] OpenAI stream_options
 * @param {(text:string)=>void} opts.onDelta  called with each text chunk
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{content:string, toolCalls:Array, usage:object|null}>}
 */
export async function streamChat({
  apiKey, model, messages, tools, maxTokens, max_tokens, streamOptions, onDelta, signal,
  timeoutMs = envTimeouts().llmMs, baseUrl = GATEWAY_BASE,
  fetchImpl, lookup, allowPrivateLocal,
} = {}) {
  const provider = createProvider({
    id: baseUrl.replace(/\/+$/, "") === GATEWAY_BASE ? "sydear" : "custom",
    baseUrl, apiKey, timeoutMs, fetchImpl, lookup, allowPrivateLocal,
  });
  return provider.chat({
    modelId: model, messages, tools,
    maxTokens: maxTokens ?? max_tokens,
    streamOptions,
    onDelta, signal,
  });
}
