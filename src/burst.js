/** Quiet window before a private-chat burst is one OpenMaus turn.
 * A forward plus the comment typed above it arrives as two updates,
 * and the second one follows within a fraction of a second.
 * Editing the first message takes longer than this, so that correction
 * is the immediate send after the burst has already gone out. */

export const BURST_WINDOW_MS = 300;
export const EDIT_MARKER = "（編輯過的訊息）";

export function joinBurstTexts(texts) {
  return (Array.isArray(texts) ? texts : [])
    .map((text) => String(text ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
}

export function markEditedText(text) {
  const body = String(text ?? "").trim();
  return body ? `${EDIT_MARKER}\n${body}` : "";
}

/** First piece is the correction. Later pieces are overflow attachments. */
export function markEditedValue(value) {
  if (Array.isArray(value)) {
    const out = [];
    value.forEach((text, index) => {
      const next = index === 0 ? markEditedText(text) : String(text ?? "").trim();
      if (next) out.push(next);
    });
    return out;
  }
  return markEditedText(value);
}

export function createBurstCoalescer({ schedule, cancel }) {
  if (typeof schedule !== "function" || typeof cancel !== "function") {
    throw new Error("burst coalescer needs schedule and cancel");
  }
  const chats = new Map();

  const clearTimer = (bucket) => {
    if (!bucket || bucket.timer === undefined || bucket.timer === null) return;
    cancel(bucket.timer);
    bucket.timer = null;
  };

  const flush = (chatId) => {
    const bucket = chats.get(chatId);
    if (!bucket) return null;
    clearTimer(bucket);
    chats.delete(chatId);
    return { chatId, parts: bucket.parts };
  };

  const arm = (chatId, bucket) => {
    clearTimer(bucket);
    bucket.timer = schedule(() => flush(chatId));
  };

  return {
    has(chatId, messageId) {
      return Boolean(chats.get(chatId)?.parts.some((part) => part.messageId === messageId));
    },
    push(chatId, part) {
      let bucket = chats.get(chatId);
      if (!bucket) {
        bucket = { parts: [], timer: null };
        chats.set(chatId, bucket);
      }
      bucket.parts.push(part);
      arm(chatId, bucket);
    },
    /** Replace a waiting message and send the whole burst now. */
    edit(chatId, messageId, part) {
      const bucket = chats.get(chatId);
      const index = bucket?.parts.findIndex((item) => item.messageId === messageId) ?? -1;
      if (index < 0) return { kind: "immediate" };
      bucket.parts[index] = part;
      return { kind: "flush", payload: flush(chatId) };
    },
    /** Drop one waiting message. Whatever is left goes out now. */
    remove(chatId, messageId) {
      const bucket = chats.get(chatId);
      if (!bucket) return { removed: false, payload: null };
      const before = bucket.parts.length;
      bucket.parts = bucket.parts.filter((part) => part.messageId !== messageId);
      const removed = bucket.parts.length !== before;
      if (!bucket.parts.length) {
        clearTimer(bucket);
        chats.delete(chatId);
        return { removed, payload: null };
      }
      if (!removed) return { removed: false, payload: null };
      return { removed: true, payload: flush(chatId) };
    },
    flush,
  };
}
