/** Approval cards shown in Telegram.
 * Only plain tool permissions and questions are answered from Telegram. Cards that change the bot, the team, its
 * automations or its connections go back to OpenMausBot itself: OpenMausBot 0.1.184 refuses some of them from a
 * local process anyway (team setup, MCP), and the gateway never tries to look like the desktop app to get around that. */

const CONFIG_CARD_KEYS = [
  "teamSetupRequest",
  "mcpRequest",
  "profileRequest",
  "modelRequest",
  "skillRequest",
  "routineRequest",
  "webhookRequest",
  "appTriggerRequest",
  "appSettingRequest",
  "teamMemoryRequest",
  "trustRequest",
  "outsideWrite",
];

/** True when the stored card must be approved in OpenMausBot. Any other `…Request` flag is treated the same. */
export function needsAppApproval(card) {
  if (!card || typeof card !== "object") return false;
  for (const key of Object.keys(card)) {
    if (!card[key]) continue;
    if (CONFIG_CARD_KEYS.includes(key)) return true;
    if (/Request$/.test(key) && key !== "requestId") return true;
  }
  return false;
}

export function findCard(messages, requestId) {
  if (!requestId) return undefined;
  return (Array.isArray(messages) ? messages : []).find((message) => message?.card?.requestId === requestId)?.card;
}

/** What to do with a `request.opened` runtime event.
 * OpenMausBot broadcasts every provider request before deciding it. Under Full access (or a connector scope) it then
 * answers the request itself and stores no card: nothing waits on a person, so nothing may buzz Telegram. Only a stored,
 * unanswered card is waiting on a person. A question always reaches the person, and a failed card lookup forwards the
 * request rather than risk hiding an approval that nobody else will see.
 * @param {{ requestType?: string, lookup?: { ok: boolean, card?: object | null } }} input
 * @returns {"forward" | "answered"} */
export function askDisposition({ requestType, lookup } = {}) {
  if (!lookup?.ok) return "forward";
  if (lookup.card) return lookup.card.answered ? "answered" : "forward";
  return requestType === "question" ? "forward" : "answered";
}

export function keyboardFor(ask) {
  const id = ask.requestId ?? "";
  if (ask.appOnly) {
    const rows = [[{ text: "❌ 拒絕", callback_data: `req:${id}:deny` }]];
    if (ask.appUrl) rows.unshift([{ text: "開啟 OpenMausBot 核准", url: ask.appUrl }]);
    return rows;
  }
  if (ask.requestType === "permission") {
    return [[
      { text: "✅ 允許", callback_data: `req:${id}:allow` },
      { text: "❌ 拒絕", callback_data: `req:${id}:deny` },
    ]];
  }
  const choices = (ask.choices ?? []).slice(0, 5);
  if (!choices.length) {
    return [[{ text: "✍️ 在聊天中回答", callback_data: `req:${id}:prompt` }]];
  }
  return choices.map((c, i) => [{ text: String(c).slice(0, 60), callback_data: `req:${id}:choice:${i}` }]);
}

export function askHeader(botName, ask, threadLabel = "") {
  const where = threadLabel ? `〔${threadLabel}〕\n` : "";
  const what = ask.requestType === "permission" ? `想使用 ${ask.tool}` : "想問你";
  const body = `${where}🔐 ${botName} ${what}：\n${ask.summary ?? ""}`.trim();
  if (!ask.appOnly) return body;
  const place = threadLabel ? `「${threadLabel}」對話` : "這個對話";
  return `${body}\n\n這張卡片要在 OpenMausBot 裡核准：開啟 ${botName} 的${place}。這裡只能拒絕。`;
}

/** The server said no (403). Explain where to go instead of retrying with a different identity. */
export function refusedHint(botName, threadLabel, serverError) {
  const place = threadLabel ? `「${threadLabel}」對話` : "對話";
  const reason = String(serverError ?? "").replace(/\s+/g, " ").slice(0, 200);
  return `⚠️ OpenMausBot 沒有接受從 Telegram 的核准${reason ? `（${reason}）` : ""}。請在 OpenMausBot 開啟 ${botName} 的${place}處理這張卡片。`;
}

/** Only https links go on a button: a loopback or LAN address would be useless on a phone and leaks the setup. */
export function safeAppUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : "";
  } catch {
    return "";
  }
}
