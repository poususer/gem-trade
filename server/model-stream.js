const maxOutput = 256 * 1024;
const invalidResponse = () => Error("模型接口返回了非 JSON 响应");

function stallError(ms, first = false) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  const error = Error(first
    ? `模型流式响应 ${seconds} 秒内未开始返回`
    : `模型流式响应停滞超过 ${seconds} 秒`);
  error.name = "TimeoutError";
  return error;
}

function parseFrame(text) {
  if (text.length > maxOutput) throw Error("模型单条响应过长");
  try {
    return JSON.parse(text);
  } catch {
    throw invalidResponse();
  }
}

// A stalled provider must fail fast instead of holding the room until the
// whole-request timeout fires. Every read is raced against an idle deadline.
async function* responseLines(body, { idleMs, firstByteMs = idleMs }) {
  if (!body) throw invalidResponse();
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let pending = "";
  let timer;
  let first = true;
  const read = () => new Promise((resolve, reject) => {
    const isFirst = first;
    const limit = isFirst ? firstByteMs : idleMs;
    first = false;
    timer = setTimeout(() => reject(stallError(limit, isFirst)), limit);
    reader.read().then(resolve, reject);
  });
  try {
    while (true) {
      const { value, done } = await read().finally(() => clearTimeout(timer));
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) yield line.replace(/\r$/, "");
      if (pending.length > maxOutput) throw Error("模型单条响应过长");
    }
    pending += decoder.decode();
    if (pending) yield pending.replace(/\r$/, "");
  } finally {
    clearTimeout(timer);
    // Release the socket once the natural end marker ([DONE] / done:true) or EOF is read.
    try {
      await reader.cancel();
    } catch {}
  }
}

async function readWholeResponse(response, limits) {
  let text = "";
  for await (const line of responseLines(response.body, limits)) text += line + "\n";
  return parseFrame(text);
}

async function* responseFrames(response, limits) {
  const type = response.headers.get("content-type") ?? "";
  const sse = type.includes("text/event-stream");
  if (!sse && !type.includes("ndjson")) {
    yield await readWholeResponse(response, limits);
    return;
  }

  let event = "";
  for await (const line of responseLines(response.body, limits)) {
    if (!sse) {
      if (line.trim()) yield parseFrame(line);
    } else if (line.startsWith("data:")) {
      const payload = line.slice(5).replace(/^ /, "");
      if (payload.trim() === "[DONE]") return;
      if (event) {
        // Continuation of a multi-line data event.
        event += payload;
        if (event.length > maxOutput) throw Error("模型单条响应过长");
        continue;
      }
      // OpenAI-compatible providers normally send one complete JSON per `data:`
      // line. Parse it immediately so a missing blank separator cannot buffer
      // the whole stream until the socket closes.
      try {
        yield JSON.parse(payload);
      } catch {
        event = payload;
        if (event.length > maxOutput) throw Error("模型单条响应过长");
      }
    } else if (!line && event) {
      yield parseFrame(event);
      event = "";
    }
  }
  if (event) yield parseFrame(event);
}

function trailingPrefixLength(text, token) {
  for (let size = Math.min(text.length, token.length - 1); size > 0; size--)
    if (text.endsWith(token.slice(0, size))) return size;
  return 0;
}

// Some Ollama models put their thoughts in content and can split the tags across frames.
function splitThinkTags(emit) {
  let thinking = false;
  let pending = "";
  return (chunk, final = false) => {
    pending += chunk;
    while (pending) {
      const tag = thinking ? "</think>" : "<think>";
      const start = pending.indexOf(tag);
      if (start >= 0) {
        emit(thinking, pending.slice(0, start));
        pending = pending.slice(start + tag.length);
        thinking = !thinking;
        continue;
      }
      const length = pending.length - (final ? 0 : trailingPrefixLength(pending, tag));
      emit(thinking, pending.slice(0, length));
      pending = pending.slice(length);
      break;
    }
  };
}

export async function readModelOutput(response, {
  local, onDelta, onUsage = undefined, redact, key, idleMs = 15000, firstByteMs = 45000,
}) {
  let thinking = "", content = "";
  let finishReason = "";
  const pending = { thinking: "", content: "" };
  // Retain partial key prefixes until the next fragment so a split key never reaches the client.
  const forward = (field, text, final = false) => {
    if (!onDelta) return;
    const safe = key ? (pending[field] + text).replaceAll(key, "***") : text;
    const length = safe.length - (key && !final ? trailingPrefixLength(safe, key) : 0);
    pending[field] = safe.slice(length);
    if (length) onDelta({ [field]: safe.slice(0, length) });
  };
  const emit = (isThinking, text) => {
    if (!text) return;
    if (thinking.length + content.length + text.length > maxOutput)
      throw Error("模型响应过长");
    if (isThinking) thinking += text;
    else content += text;
    forward(isThinking ? "thinking" : "content", text);
  };
  const consumeContent = local ? splitThinkTags(emit) : (text) => emit(false, text);
  for await (const frame of responseFrames(response, { idleMs, firstByteMs })) {
    if (frame?.error) throw Error(redact(frame.error.message ?? frame.error));
    const choice = frame?.choices?.[0];
    if (typeof choice?.finish_reason === "string" && choice.finish_reason)
      finishReason = choice.finish_reason;
    if (local && typeof frame?.done_reason === "string" && frame.done_reason)
      finishReason = frame.done_reason;
    const message = local ? frame?.message : choice?.delta ?? choice?.message;
    const reasoning = local ? message?.thinking : message?.reasoning_content;
    if (typeof reasoning === "string") emit(true, reasoning);
    if (typeof message?.content === "string") consumeContent(message.content);
    if (onUsage) {
      if (!local && frame?.usage && typeof frame.usage === "object") onUsage(frame.usage);
      else if (local && (typeof frame?.prompt_eval_count === "number" || typeof frame?.eval_count === "number"))
        onUsage({ prompt_eval_count: frame.prompt_eval_count ?? 0, eval_count: frame.eval_count ?? 0 });
    }
    // Ollama's done:true is the natural end of an NDJSON stream.
    if (local && frame?.done === true) break;
  }
  consumeContent("", true);
  forward("thinking", "", true);
  forward("content", "", true);
  return { thinking, content, finishReason };
}
