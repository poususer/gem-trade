const maxOutput = 256 * 1024;
const invalidResponse = () => Error("模型接口返回了非 JSON 响应");

function parseFrame(text) {
  if (text.length > maxOutput) throw Error("模型单条响应过长");
  try {
    return JSON.parse(text);
  } catch {
    throw invalidResponse();
  }
}

async function* responseLines(body) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const bytes of body) {
    pending += decoder.decode(bytes, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) yield line.replace(/\r$/, "");
    if (pending.length > maxOutput) throw Error("模型单条响应过长");
  }
  pending += decoder.decode();
  if (pending) yield pending.replace(/\r$/, "");
}

async function* responseFrames(response) {
  const type = response.headers.get("content-type") ?? "";
  const sse = type.includes("text/event-stream");
  if (!sse && !type.includes("ndjson")) {
    yield parseFrame(await response.text());
    return;
  }

  let event = "";
  for await (const line of responseLines(response.body)) {
    if (!sse) {
      if (line.trim()) yield parseFrame(line);
    } else if (line.startsWith("data:")) {
      event += line.slice(5).replace(/^ /, "") + "\n";
      if (event.length > maxOutput) throw Error("模型单条响应过长");
    } else if (!line && event) {
      if (event.trim() === "[DONE]") return;
      yield parseFrame(event);
      event = "";
    }
  }
  if (event && event.trim() !== "[DONE]") yield parseFrame(event);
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

export async function readModelOutput(response, { local, onDelta, redact, key }) {
  let thinking = "", content = "";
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
  for await (const frame of responseFrames(response)) {
    if (frame?.error) throw Error(redact(frame.error.message ?? frame.error));
    const choice = frame?.choices?.[0];
    const message = local ? frame?.message : choice?.delta ?? choice?.message;
    const reasoning = local ? message?.thinking : message?.reasoning_content;
    if (typeof reasoning === "string") emit(true, reasoning);
    if (typeof message?.content === "string") consumeContent(message.content);
    if (local && frame?.done === true) break;
  }
  consumeContent("", true);
  forward("thinking", "", true);
  forward("content", "", true);
  return { thinking, content };
}
