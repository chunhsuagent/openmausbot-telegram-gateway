/** Voice notes whose local transcription failed, waiting for the person to retry or send the audio as is.
 * Safe retry: one attempt at a time per entry, a cap on attempts, an expiry, and an entry is gone once delivered,
 * so a double tap can never post the same voice note twice. */

import { randomBytes } from "node:crypto";

export const VOICE_RETRY_MAX = 3;
export const VOICE_RETRY_TTL_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 20;

export class VoiceTranscriptionError extends Error {
  constructor(cause, item, msg) {
    super(`語音轉文字失敗：${cause?.message ?? cause}`);
    this.name = "VoiceTranscriptionError";
    this.item = item;
    this.msg = msg;
  }
}

export function createVoiceRetries({ now = () => Date.now(), makeId = () => randomBytes(6).toString("hex") } = {}) {
  const entries = new Map();
  const prune = () => {
    const t = now();
    for (const [id, entry] of entries) if (t - entry.at > VOICE_RETRY_TTL_MS) entries.delete(id);
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
  };
  return {
    add(payload) {
      prune();
      const id = makeId();
      entries.set(id, { ...payload, at: now(), attempts: 1, busy: false });
      return id;
    },
    /** Claims the entry for one attempt. Returns { entry } or { refused: reason }. */
    claim(id, mode) {
      prune();
      const entry = entries.get(id);
      if (!entry) return { refused: "這則語音已處理或已過期" };
      if (entry.busy) return { refused: "正在處理中" };
      if (mode === "retry" && entry.attempts >= VOICE_RETRY_MAX) return { refused: `已重試 ${VOICE_RETRY_MAX} 次，請改傳音檔` };
      entry.busy = true;
      if (mode === "retry") entry.attempts += 1;
      return { entry };
    },
    /** The attempt ended. Delivered entries go away; a failed one can be tried again. */
    release(id, delivered) {
      const entry = entries.get(id);
      if (!entry) return;
      if (delivered) entries.delete(id);
      else entry.busy = false;
    },
    drop(id) {
      return entries.delete(id);
    },
    get(id) {
      return entries.get(id);
    },
    size: () => entries.size,
  };
}

export function voiceRetryKeyboard(id, attempts) {
  const rows = [];
  if (attempts < VOICE_RETRY_MAX) rows.push([{ text: "🔁 重試轉文字", callback_data: `stt:${id}:retry` }]);
  rows.push([{ text: "📎 直接把音檔交給助理", callback_data: `stt:${id}:raw` }]);
  rows.push([{ text: "✖️ 取消", callback_data: `stt:${id}:drop` }]);
  return rows;
}

export function voiceFailureText(error, attempts) {
  const reason = String(error?.message ?? error ?? "").replace(/^語音轉文字失敗：/, "").slice(0, 200);
  return `⚠️ 語音轉文字失敗（第 ${attempts} 次）：${reason}\n這則語音還沒送給助理。可以重試，或直接把音檔交給助理。`;
}
