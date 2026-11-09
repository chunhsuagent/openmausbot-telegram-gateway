/** SSE subscription for the harness event stream.
 * Screen frames are desktop captures the gateway never shows. Asking for them
 * fills the server's write buffer and the server then closes the connection,
 * which drops assistant text that was in flight. */

export function eventsRequest(cursor) {
  const headers = {};
  if (cursor) headers["last-event-id"] = String(cursor);
  return { path: "/api/events?screens=off", headers };
}

/** One SSE frame. `id` is empty for heartbeats and the hello line. */
export function parseSseFrame(frame) {
  let id = "";
  const data = [];
  for (const line of String(frame ?? "").split("\n")) {
    if (line.startsWith("id: ")) id = line.slice(4);
    else if (line.startsWith("data: ")) data.push(line.slice(6));
  }
  return { id, data: data.join("\n") };
}

/** The server could not replay from our cursor. A cold start has no cursor
 * and must not dump history. */
export function shouldCatchUp(payload, cursor) {
  return Boolean(cursor) && payload?.kind === "hello" && payload.resumed === false;
}

/** Bot texts that arrived after the last message we already linked.
 * `lastFinalText` covers a send whose link has not been written yet. */
export function unsentBotTexts(messages, links, lastFinalText) {
  const list = Array.isArray(messages) ? messages : [];
  const linked = new Set(
    (Array.isArray(links) ? links : []).map((link) => link?.om).filter(Boolean),
  );
  let start = 0;
  list.forEach((message, index) => {
    if (message?.id && linked.has(message.id)) start = index + 1;
  });
  const last = String(lastFinalText ?? "").trim();
  return list.slice(start).filter((message) => {
    if (!message || message.role !== "bot" || message.kind !== "text" || !message.id) return false;
    const text = String(message.text ?? "").trim();
    return Boolean(text) && text !== last;
  });
}
