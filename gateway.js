#!/usr/bin/env node
// Unofficial Telegram gateway (adapted from OpenMausBot PR #110, not merged).
// Long-polls Telegram and talks to the harness on loopback.
// Each process is locked to one harness bot (OMB_TELEGRAM_BOT_ID), one Telegram
// account (OMB_TELEGRAM_ALLOW_USER_ID and/or OMB_TELEGRAM_ALLOW_USERNAME) and one
// Telegram token. Inside that bot it can open and switch between conversations.

import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { setDefaultResultOrder } from "node:dns";
import { setDefaultAutoSelectFamily } from "node:net";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";
import { loadEnvFile } from "./src/env.js";
import { defaultContextDir, updateContext } from "./src/context.js";
import { gpsFromJpeg } from "./src/exif.js";
import { collectOutbound, resolveSendableFile } from "./src/outbound.js";
import { applyLocation } from "./src/place.js";
import { eventsRequest, parseSseFrame, shouldCatchUp, unsentBotTexts } from "./src/events.js";
import {
  bubbleThread,
  lookupLink,
  lookupLinkThread,
  rememberBubble,
  rememberLink,
  replyNote,
  replySource,
} from "./src/reply.js";
import {
  cleanTitle,
  parseCommand,
  resolveTargetThread,
  sessionsKeyboard,
  stopKeyboard,
  stopTarget,
  taskTitle,
  threadBelongs,
  threadPrefix,
} from "./src/sessions.js";
import { askDisposition, askHeader, findCard, keyboardFor, needsAppApproval, refusedHint, safeAppUrl } from "./src/cards.js";
import { allowRule, describeRule, isAllowedUser as allowedBy, isLoopbackUrl } from "./src/identity.js";
import {
  VoiceTranscriptionError,
  createVoiceRetries,
  voiceFailureText,
  voiceRetryKeyboard,
} from "./src/voice-retry.js";
import {
  BURST_WINDOW_MS,
  createBurstCoalescer,
  joinBurstTexts,
  markEditedValue,
} from "./src/burst.js";
import {
  HTML_MAX,
  RICH_MAX,
  demoteImages,
  markdownToTelegramHtml,
  renderOutgoingMarkdown,
  resolveLocalPhoto,
  richPayload,
  splitOutgoingImages,
} from "./src/format.js";
import { publishLocalImage } from "./src/image-bed.js";
import { createMermaidRenderer, defaultMermaidBin, embedMermaid } from "./src/mermaid.js";
import { createTranscriber } from "./src/stt.js";
import {
  TURN_IMAGE_MAX_COUNT,
  attachmentTag,
  chunkBy,
  composeIncoming,
  formatVoiceTranscript,
  forwardPrefix,
  mediaPlan,
  mimeFromFilePath,
  unsupportedMediaReason,
} from "./src/media.js";

// Some hosts have no IPv6 route to api.telegram.org. Node fetch then fails the
// whole call with ETIMEDOUT and never uses the working IPv4 address.
const HERE = dirname(fileURLToPath(import.meta.url));
loadEnvFile(join(HERE, ".env"));
setDefaultResultOrder("ipv4first");
setDefaultAutoSelectFamily(false);

const SERVER = process.env.OMB_SERVER_URL || "http://127.0.0.1:8799";
const DATA_DIR = process.env.OMB_DATA_DIR || join(homedir(), ".openmausbot");
const IMAGE_PUBLISH_DIR = (process.env.OMB_IMAGE_PUBLISH_DIR || "").trim();
const IMAGE_PUBLIC_BASE = (process.env.OMB_IMAGE_PUBLIC_BASE || "").trim().replace(/\/+$/, "");
const STATE_PATH = process.env.OMB_TELEGRAM_STATE_PATH
  || join(DATA_DIR, "telegram-gateway.json");
const ALLOW = allowRule(process.env);
const ALLOWED_USERNAME = ALLOW.username;
const APP_URL = safeAppUrl(process.env.OMB_TELEGRAM_APP_URL);
const PINNED_BOT_ID = (process.env.OMB_TELEGRAM_BOT_ID || "").trim();
export const TELEGRAM_MAX = RICH_MAX;
/** Telegram rejects empty edits; keep at least this visible while the first tokens arrive. */
const PLACEHOLDER = "…";
const FILE_ROOTS = (process.env.OMB_FILE_ROOTS || `${DATA_DIR}:${homedir()}`).split(":").filter(Boolean);
const TELEGRAM_DOWNLOAD_MAX = 20 * 1024 * 1024;
const CONTEXT_DIR = defaultContextDir(DATA_DIR);
const renderMermaid = createMermaidRenderer({
  bin: (process.env.OMB_MERMAID_BIN || "").trim() || defaultMermaidBin(DATA_DIR),
  cacheDir: join(DATA_DIR, "telegram-mermaid"),
  configPath: join(HERE, "mermaid", "config.json"),
  puppeteerConfigPath: join(HERE, "mermaid", "puppeteer.json"),
  onError: (error) => console.error(`gateway mermaid: ${describeError(error)}`),
});

async function withMermaid(raw) {
  try {
    return await embedMermaid(raw, renderMermaid);
  } catch (error) {
    console.error(`gateway mermaid: ${describeError(error)}`);
    return String(raw ?? "");
  }
}

function rememberContext(patch) {
  try {
    updateContext(CONTEXT_DIR, PINNED_BOT_ID, patch);
  } catch (e) {
    console.error(`telegram context: ${describeError(e)}`);
  }
}

function replyFields(messageId) {
  if (!messageId) return {};
  return { reply_parameters: { message_id: messageId, allow_sending_without_reply: true } };
}
/** Bot API flood-control: edit in place, never send a second bubble for the same item. */
const EDIT_THROTTLE_MS = 1500;

export function chunkText(text, max = TELEGRAM_MAX) {
  const chunks = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function backoffMs(failures, base = 2000, ceiling = 60_000) {
  return Math.min(ceiling, base * 2 ** Math.min(failures - 1, 10));
}

export function describeError(e) {
  const err = e;
  const cause = err?.cause?.code ?? err?.cause?.message;
  return cause ? `${err.message} (${cause})` : String(err?.message ?? e);
}

export { askHeader, keyboardFor };

function botToken() {
  if (process.env.TELEGRAM_BOT_TOKEN) return process.env.TELEGRAM_BOT_TOKEN;
  try {
    const cfg = JSON.parse(readFileSync(join(DATA_DIR, "config.json"), "utf8"));
    if (typeof cfg?.telegram?.token === "string" && cfg.telegram.token) return cfg.telegram.token;
  } catch {
    /* no config */
  }
  console.error("telegram gateway: no TELEGRAM_BOT_TOKEN");
  process.exit(1);
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveState(s) {
  try {
    writeFileSync(STATE_PATH, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  } catch (e) {
    console.error(`telegram gateway: CANNOT PERSIST STATE to ${STATE_PATH}: ${describeError(e)}`);
  }
}

function isAllowedUser(from) {
  return allowedBy(from, ALLOW);
}

function isPrivateChat(chat) {
  return chat?.type === "private";
}

async function api(path, init) {
  const res = await fetch(`${SERVER}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`${path} → ${res.status} ${await res.text().catch(() => "")}`.trim());
  return await res.json();
}

/** Telegram API origin. Only for isolated tests: an override must be https or a loopback mock. */
const TELEGRAM_API = (() => {
  const raw = (process.env.OMB_TELEGRAM_API_BASE || "").trim().replace(/\/+$/, "");
  if (!raw) return "https://api.telegram.org";
  if (raw.startsWith("https://") || isLoopbackUrl(raw)) return raw;
  throw new Error("OMB_TELEGRAM_API_BASE must be https or loopback");
})();

function telegram(token) {
  const base = `${TELEGRAM_API}/bot${token}`;
  const call = async (method, payload, attempt = 0) => {
    const res = await fetch(`${base}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({})));
    if (!body.ok) {
      const retryAfter = body.parameters?.retry_after;
      if (typeof retryAfter === "number" && attempt < 4) {
        await new Promise((r) => setTimeout(r, (retryAfter + 0.15) * 1000));
        return call(method, payload, attempt + 1);
      }
      throw new Error(`telegram ${method}: ${body.description ?? res.status}`);
    }
    return body.result;
  };
  return {
    getMe: () => call("getMe", {}),
    deleteWebhook: () => call("deleteWebhook", { drop_pending_updates: false }),
    sendPlain: (chatId, text, keyboard, replyToMessageId) =>
      call("sendMessage", {
        chat_id: chatId,
        text: text.length ? text : PLACEHOLDER,
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
        ...replyFields(replyToMessageId),
      }),
    send: async (chatId, text, keyboard, replyToMessageId) => {
      const body = text.length ? text : PLACEHOLDER;
      const markup = keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {};
      const reply = replyFields(replyToMessageId);
      try {
        const result = await call("sendRichMessage", {
          chat_id: chatId,
          rich_message: richPayload(body),
          ...markup,
          ...reply,
        });
        return Object.assign(result, { __format: "rich" });
      } catch (e) {
        console.error(`telegram sendRichMessage: ${describeError(e)}; falling back to HTML`);
        try {
          const result = await call("sendMessage", {
            chat_id: chatId,
            text: markdownToTelegramHtml(body) || PLACEHOLDER,
            parse_mode: "HTML",
            ...markup,
            ...reply,
          });
          return Object.assign(result, { __format: "html" });
        } catch (htmlErr) {
          console.error(`telegram HTML fallback: ${describeError(htmlErr)}; sending plain`);
          const result = await call("sendMessage", {
            chat_id: chatId,
            text: body.slice(0, HTML_MAX) || PLACEHOLDER,
            ...markup,
            ...reply,
          });
          return Object.assign(result, { __format: "plain" });
        }
      }
    },
    edit: async (chatId, messageId, text, format = "rich") => {
      const body = text.length ? text : PLACEHOLDER;
      const editRich = (markdown) => call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        rich_message: richPayload(markdown),
      });
      try {
        if (format === "html") {
          return await call("editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: markdownToTelegramHtml(body) || PLACEHOLDER,
            parse_mode: "HTML",
          });
        }
        if (format === "plain") {
          return await call("editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: body,
          });
        }
        try {
          return await editRich(body);
        } catch (e) {
          const fallback = demoteImages(body);
          if (fallback === body || !/PHOTO_URL_INVALID/i.test(describeError(e))) throw e;
          console.error("telegram editMessageText: photo url rejected; sending the text without embedded images");
          return await editRich(fallback);
        }
      } catch (e) {
        if (/not modified/i.test(describeError(e))) return;
        throw e;
      }
    },
    sendPhoto: async (chatId, filePath, caption) => {
      const file = await resolveLocalPhoto(filePath, DATA_DIR);
      const bytes = await readFile(file.path);
      let attempt = 0;
      for (;;) {
        const form = new FormData();
        form.append("chat_id", String(chatId));
        form.append("photo", new Blob([bytes], { type: file.mime }), file.name);
        if (caption) form.append("caption", caption.slice(0, 1024));
        const res = await fetch(`${base}/sendPhoto`, { method: "POST", body: form });
        const payload = await res.json().catch(() => ({}));
        if (payload.ok) return payload.result;
        const retryAfter = payload.parameters?.retry_after;
        if (typeof retryAfter === "number" && attempt < 4) {
          attempt += 1;
          await new Promise((r) => setTimeout(r, (retryAfter + 0.15) * 1000));
          continue;
        }
        throw new Error(`telegram sendPhoto: ${payload.description ?? res.status}`);
      }
    },
    sendDocument: async (chatId, filePath, fileName) => {
      const bytes = await readFile(filePath);
      const form = new FormData();
      form.append("chat_id", String(chatId));
      form.append("document", new Blob([bytes]), fileName || "file");
      const res = await fetch(`${base}/sendDocument`, { method: "POST", body: form });
      const payload = await res.json().catch(() => ({}));
      if (!payload.ok) throw new Error(`telegram sendDocument: ${payload.description ?? res.status}`);
      return payload.result;
    },
    /** Bytes OpenMausBot handed over for one stored bot attachment. Images show inline; anything else is a document. */
    sendUpload: async (chatId, method, field, bytes, mime, fileName, caption, replyToMessageId) => {
      let attempt = 0;
      for (;;) {
        const form = new FormData();
        form.append("chat_id", String(chatId));
        form.append(field, new Blob([bytes], { type: mime || "application/octet-stream" }), fileName || "file");
        if (caption) form.append("caption", caption.slice(0, 1024));
        if (replyToMessageId) {
          form.append("reply_parameters", JSON.stringify({ message_id: replyToMessageId, allow_sending_without_reply: true }));
        }
        const res = await fetch(`${base}/${method}`, { method: "POST", body: form });
        const payload = await res.json().catch(() => ({}));
        if (payload.ok) return payload.result;
        const retryAfter = payload.parameters?.retry_after;
        if (typeof retryAfter === "number" && attempt < 4) {
          attempt += 1;
          await new Promise((r) => setTimeout(r, (retryAfter + 0.15) * 1000));
          continue;
        }
        throw new Error(`telegram ${method}: ${payload.description ?? res.status}`);
      }
    },
    sendPlace: (chatId, loc, replyToMessageId) => {
      const reply = replyFields(replyToMessageId);
      if (loc.title || loc.address) {
        return call("sendVenue", {
          chat_id: chatId,
          latitude: loc.latitude,
          longitude: loc.longitude,
          title: (loc.title || "位置").slice(0, 64),
          address: (loc.address || loc.title || "位置").slice(0, 256),
          ...reply,
        });
      }
      return call("sendLocation", {
        chat_id: chatId,
        latitude: loc.latitude,
        longitude: loc.longitude,
        ...reply,
      });
    },
    clearKeyboard: (chatId, messageId) =>
      call("editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [] },
      }).catch(() => {}),
    answerCallback: (id, text) => call("answerCallbackQuery", { callback_query_id: id, text }).catch(() => {}),
    typing: (chatId) => call("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {}),
    download: async (fileId) => {
      const info = await call("getFile", { file_id: fileId });
      const filePath = info.file_path;
      if (!filePath) throw new Error("telegram getFile: empty file_path");
      const res = await fetch(`${TELEGRAM_API}/file/bot${token}/${filePath}`);
      if (!res.ok) throw new Error(`telegram file download → ${res.status}`);
      return { bytes: Buffer.from(await res.arrayBuffer()), filePath, fileSize: info.file_size };
    },
    setCommands: () => call("setMyCommands", {
      commands: [
        { command: "new", description: "開新對話（可加名稱）" },
        { command: "sessions", description: "切換對話" },
        { command: "stop", description: "停止目前對話的執行" },
        { command: "help", description: "說明" },
      ],
    }),
    updates: (offset) => call("getUpdates", {
      offset,
      timeout: 50,
      allowed_updates: ["message", "edited_message", "callback_query"],
    }),
  };
}

function requireIdentity() {
  if (!PINNED_BOT_ID) {
    throw new Error("OMB_TELEGRAM_BOT_ID is required. Set it in the instance env or .env. See .env.example.");
  }
  if (!ALLOW.userId && !ALLOW.username) {
    throw new Error("OMB_TELEGRAM_ALLOW_USER_ID or OMB_TELEGRAM_ALLOW_USERNAME is required. See .env.example.");
  }
  // Calls carry no credentials and rely on loopback; never aim them at another machine by accident.
  if (!isLoopbackUrl(SERVER) && process.env.OMB_TELEGRAM_ALLOW_REMOTE_SERVER !== "1") {
    throw new Error(`OMB_SERVER_URL must be a loopback address (got ${new URL(SERVER).host}).`);
  }
}

async function main() {
  requireIdentity();
  const token = botToken();
  const tg = telegram(token);
  const state = loadState();
  state.activeBotId = PINNED_BOT_ID;
  saveState(state);

  const asks = new Map();
  let promptingAsk = null;
  let botCache = [];
  let tgUsername = "";
  const voiceRetries = createVoiceRetries();
  const sentAttachmentMessages = new Set();

  /** One view per OpenMausBot thread: its own streaming bubble, reply anchor and lock, so two conversations can stream
   * at once without one overwriting the other's bubble. */
  const views = new Map();
  const viewFor = (threadId) => {
    let view = views.get(threadId);
    if (!view) {
      view = {
        threadId,
        live: null,
        lastFinalText: "",
        replyAnchor: null,
        lock: Promise.resolve(),
        recentOm: [],
        pendingTg: [],
      };
      views.set(threadId, view);
    }
    return view;
  };

  const pinnedFromCache = () => botCache.find((b) => b.id === PINNED_BOT_ID);
  const activeThread = () => {
    const bot = pinnedFromCache();
    return resolveTargetThread(bot, { activeThreadId: state.activeThreadId }).threadId;
  };
  const labelFor = (threadId) => taskTitle(pinnedFromCache(), threadId) || "對話";
  const touchThread = (threadId) => {
    if (!threadId) return;
    const list = (Array.isArray(state.recentThreads) ? state.recentThreads : []).filter((id) => id !== threadId);
    list.push(threadId);
    state.recentThreads = list.slice(-10);
  };
  const noteBubble = (tgId, threadId) => {
    state.bubbles = rememberBubble(state.bubbles, tgId, threadId);
  };

  const rememberOm = (message, threadId) => {
    if (message?.role !== "bot" || message.kind !== "text" || !message.id || !message.text) return;
    const view = viewFor(threadId);
    const text = String(message.text).trim();
    const index = view.pendingTg.findIndex((item) => item.text === text);
    if (index >= 0) {
      const [item] = view.pendingTg.splice(index, 1);
      state.links = rememberLink(state.links, item.tgId, message.id, text, threadId);
      saveState(state);
      return;
    }
    view.recentOm.push({ id: message.id, text });
    if (view.recentOm.length > 30) view.recentOm.shift();
  };
  const rememberTg = (view, tgId, text) => {
    const wanted = String(text ?? "").trim();
    if (!tgId || !wanted) return;
    noteBubble(tgId, view.threadId);
    const hit = [...view.recentOm].reverse().find((item) => item.text === wanted);
    if (hit) {
      state.links = rememberLink(state.links, tgId, hit.id, wanted, view.threadId);
      saveState(state);
      return;
    }
    saveState(state);
    view.pendingTg.push({ tgId, text: wanted });
    if (view.pendingTg.length > 30) view.pendingTg.shift();
  };
  const deliverSideEffects = async (chatId, view, raw) => {
    const side = collectOutbound(raw);
    for (const loc of side.locations) {
      try {
        await tg.sendPlace(chatId, loc, view.replyAnchor);
      } catch (e) {
        console.error(`gateway place: ${describeError(e)}`);
        await tg.sendPlain(chatId, `⚠️ 位置沒送到 Telegram：${describeError(e)}`);
      }
    }
    for (const file of side.files) {
      try {
        const resolved = await resolveSendableFile(file.path, FILE_ROOTS);
        await tg.sendDocument(chatId, resolved.path, file.name || resolved.name);
      } catch (e) {
        console.error(`gateway file: ${describeError(e)}`);
        const name = file.name || basename(file.path);
        await tg.sendPlain(chatId, `⚠️ 檔案沒送到 Telegram：${name}`);
      }
    }
  };

  // Typing shows while any of this bot's threads is working.
  const busyThreads = new Set();
  let typingTimer = null;
  const stopTyping = (threadId) => {
    if (threadId) busyThreads.delete(threadId);
    else busyThreads.clear();
    if (busyThreads.size) return;
    if (typingTimer) clearInterval(typingTimer);
    typingTimer = null;
  };
  const startTyping = (chatId, threadId) => {
    if (!chatId) return;
    if (threadId) busyThreads.add(threadId);
    void tg.typing(chatId);
    if (typingTimer) return;
    typingTimer = setInterval(() => {
      const id = state.ownerChatId;
      if (id && busyThreads.size) void tg.typing(id);
    }, 4000);
    typingTimer.unref?.();
  };
  const withLive = (view, fn) => {
    view.lock = view.lock.then(fn).catch((e) => {
      console.error(`gateway live: ${describeError(e)}`);
    });
    return view.lock;
  };
  const clearLiveTimer = (view) => {
    if (view.live?.timer) {
      clearTimeout(view.live.timer);
      view.live.timer = undefined;
    }
  };
  const shownChunks = (text, max = RICH_MAX) => {
    const chunks = chunkText(text.length ? text : PLACEHOLDER, max);
    return chunks.length ? chunks : [PLACEHOLDER];
  };
  const liveMax = (live) => (live?.format === "html" || live?.format === "plain" ? HTML_MAX : RICH_MAX);
  const ensurePublished = async (live, raw) => {
    const prepared = await withMermaid(raw);
    const { images } = splitOutgoingImages(prepared);
    if (!live.published) live.published = new Map();
    if (IMAGE_PUBLISH_DIR && IMAGE_PUBLIC_BASE) {
      for (const image of images) {
        if (live.published.has(image.path)) continue;
        try {
          const published = await publishLocalImage(image.path, {
            dataDir: DATA_DIR,
            publishDir: IMAGE_PUBLISH_DIR,
            publicBase: IMAGE_PUBLIC_BASE,
          });
          live.published.set(image.path, published.url);
        } catch (error) {
          console.error(`gateway image publish: ${describeError(error)}`);
        }
      }
    }
    return renderOutgoingMarkdown(prepared, (path) => live.published.get(path) ?? null);
  };
  const applyLiveEdit = async (chatId, view) => {
    const live = view.live;
    if (!live) return;
    const visibleSource = await ensurePublished(live, live.text);
    const body = collectOutbound(visibleSource).text;
    if (!body.trim()) return;
    const visible = `${live.prefix ?? ""}${body}`;
    const chunks = shownChunks(visible, live.messageId ? liveMax(live) : RICH_MAX);
    const head = chunks[0];
    if (!live.messageId) {
      const sent = await tg.send(chatId, head, undefined, live.replyTo);
      live.messageId = sent.message_id;
      live.posted = head;
      live.lastEditAt = Date.now();
      live.overflow = [];
      live.format = sent.__format ?? "rich";
      noteBubble(sent.message_id, view.threadId);
    } else if (head !== live.posted) {
      await tg.edit(chatId, live.messageId, head, live.format);
      live.posted = head;
      live.lastEditAt = Date.now();
    }
    live.overflow ??= [];
    const tail = chunks.slice(1);
    for (let i = live.overflow.length; i < tail.length; i++) {
      const sent = await tg.send(chatId, tail[i]);
      noteBubble(sent.message_id, view.threadId);
      live.overflow.push({
        messageId: sent.message_id,
        posted: tail[i],
        format: sent.__format ?? live.format,
      });
    }
    for (let i = 0; i < tail.length; i++) {
      const slot = live.overflow[i];
      if (slot && slot.posted !== tail[i]) {
        await tg.edit(chatId, slot.messageId, tail[i], slot.format ?? live.format);
        slot.posted = tail[i];
        live.lastEditAt = Date.now();
      }
    }
  };
  const photoFailureNote = (filePath, error) => {
    const name = basename(filePath);
    const msg = describeError(error);
    if (/ENOENT|missing/i.test(msg)) return `⚠️ 圖片讀不到：${name}`;
    if (/outside data dir/i.test(msg)) return `⚠️ 圖片不在資料目錄，沒有傳送：${name}`;
    if (/too large/i.test(msg)) return `⚠️ 圖片超過 10MB，沒有傳送：${name}`;
    return `⚠️ 圖片沒送出：${name}`;
  };
  const flushLocalPhotos = async (chatId, view, raw) => {
    const live = view.live;
    if (!live) return;
    const prepared = await withMermaid(raw);
    const { images } = splitOutgoingImages(prepared);
    for (const image of images) {
      if (live.published?.has(image.path) || live.sentPhotoPaths.has(image.path)) continue;
      live.sentPhotoPaths.add(image.path);
      try {
        await tg.sendPhoto(chatId, image.path, image.alt);
      } catch (e) {
        console.error(`gateway photo: ${describeError(e)}`);
        await tg.sendPlain(chatId, photoFailureNote(image.path, e));
      }
    }
  };
  const scheduleLiveEdit = (chatId, view) => {
    const live = view.live;
    if (!live || live.timer) return;
    const due = Math.max(0, EDIT_THROTTLE_MS - (Date.now() - (live.lastEditAt ?? 0)));
    live.timer = setTimeout(() => {
      if (view.live) view.live.timer = undefined;
      void withLive(view, async () => {
        try {
          await applyLiveEdit(chatId, view);
        } catch (e) {
          console.error(`gateway edit: ${describeError(e)}`);
        }
      });
    }, due);
    live.timer.unref?.();
  };
  const openLive = async (chatId, view, text) => {
    view.live = {
      messageId: null,
      text,
      posted: "",
      lastEditAt: 0,
      overflow: [],
      format: "rich",
      sentPhotoPaths: new Set(),
      published: new Map(),
      replyTo: view.replyAnchor,
      // Replies from a conversation the person is not in carry its name, so parallel answers stay apart.
      prefix: threadPrefix(labelFor(view.threadId), view.threadId === activeThread()),
    };
    await applyLiveEdit(chatId, view);
  };
  const onAssistantDelta = async (chatId, view, delta) => {
    if (!delta) return;
    await withLive(view, async () => {
      if (!view.live) {
        await openLive(chatId, view, delta);
        return;
      }
      view.live.text += delta;
      scheduleLiveEdit(chatId, view);
    });
  };
  const settleLive = async (chatId, view) => {
    const live = view.live;
    clearLiveTimer(view);
    try {
      await applyLiveEdit(chatId, view);
    } catch (e) {
      console.error(`gateway edit: ${describeError(e)}`);
    }
    try {
      await flushLocalPhotos(chatId, view, live.text);
    } catch (e) {
      console.error(`gateway photo: ${describeError(e)}`);
    }
    try {
      await deliverSideEffects(chatId, view, live.text);
    } catch (e) {
      console.error(`gateway side: ${describeError(e)}`);
    }
    rememberTg(view, live.messageId, live.text);
    for (const slot of live.overflow ?? []) rememberTg(view, slot.messageId, live.text);
    view.lastFinalText = live.text;
    const sent = live.messageId;
    view.live = null;
    return sent;
  };
  const finishAssistantItem = (chatId, view, text) => {
    const finalText = String(text ?? "");
    let sent;
    return withLive(view, async () => {
      if (view.live) {
        view.live.text = finalText.length ? finalText : view.live.text;
        sent = await settleLive(chatId, view);
        return;
      }
      if (!finalText.trim()) return;
      if (finalText === view.lastFinalText) return;
      await openLive(chatId, view, finalText);
      if (view.live) sent = await settleLive(chatId, view);
    }).then(() => sent);
  };
  const closeLiveIfAny = (chatId, view) => withLive(view, async () => {
    if (view.live) await settleLive(chatId, view);
  });

  const refreshBots = async () => {
    botCache = (await api("/api/bots?messages=0")).bots ?? [];
    return botCache;
  };
  let botRefresh = null;
  const refreshBotsSoon = () => {
    if (!botRefresh) {
      botRefresh = refreshBots()
        .catch((e) => console.error(`gateway bots: ${describeError(e)}`))
        .finally(() => { botRefresh = null; });
    }
    return botRefresh;
  };
  const pinnedBot = async () => {
    const bots = await refreshBots();
    const bot = bots.find((b) => b.id === PINNED_BOT_ID);
    if (!bot) throw new Error(`pinned bot ${PINNED_BOT_ID} is not on the harness`);
    if (state.activeBotId !== bot.id) {
      state.activeBotId = bot.id;
      saveState(state);
    }
    return bot;
  };
  /** Only events from the pinned bot's own threads reach Telegram. Unknown threads trigger a background refresh:
   * waiting here would stall the event reader. */
  const ownsThread = (threadId) => {
    if (!threadId) return false;
    if (threadBelongs(pinnedFromCache(), threadId)) return true;
    void refreshBotsSoon();
    return false;
  };

  const transcriber = createTranscriber({ dataDir: DATA_DIR });
  const transcribeBytes = async (bytes, name) => {
    const dir = await mkdtemp(join(tmpdir(), "tg-stt-"));
    const path = join(dir, name || "voice.ogg");
    try {
      await writeFile(path, bytes);
      return await transcriber.transcribe(path);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  const uploadBytes = async (kind, bytes, mime, name) => {
    if (kind === "image") {
      const res = await fetch(`${SERVER}/api/attachments`, {
        method: "POST",
        headers: { "content-type": mime, "content-length": String(bytes.byteLength) },
        body: bytes,
      });
      if (!res.ok) throw new Error(`/api/attachments → ${res.status} ${await res.text().catch(() => "")}`.trim());
      return await res.json();
    }
    const qs = new URLSearchParams({ name });
    const res = await fetch(`${SERVER}/api/files?${qs}`, {
      method: "POST",
      headers: { "content-type": mime, "content-length": String(bytes.byteLength) },
      body: bytes,
    });
    if (!res.ok) throw new Error(`/api/files → ${res.status} ${await res.text().catch(() => "")}`.trim());
    return await res.json();
  };

  const ingestPlan = async (plan) => {
    const tags = [];
    const transcripts = [];
    let fallback = plan[0]?.label ?? "（附件）";
    for (const item of plan) {
      if (typeof item.fileSize === "number" && item.fileSize > TELEGRAM_DOWNLOAD_MAX) {
        throw new Error("檔案超過 Telegram 可下載的 20MB");
      }
      const file = await tg.download(item.fileId);
      if (file.bytes.byteLength > TELEGRAM_DOWNLOAD_MAX) throw new Error("檔案超過 Telegram 可下載的 20MB");
      if (item.transcribe) {
        let text;
        try {
          text = await transcribeBytes(file.bytes, item.suggestedName);
        } catch (error) {
          throw new VoiceTranscriptionError(error, item, null);
        }
        transcripts.push(formatVoiceTranscript(item.suggestedName, text));
        fallback = item.label;
        continue;
      }
      const mime = mimeFromFilePath(file.filePath, item.mime);
      const saved = await uploadBytes(item.kind, file.bytes, mime, item.suggestedName);
      tags.push(attachmentTag(item.kind, saved.path, saved.name ?? item.suggestedName));
      fallback = item.label;
      if (item.kind === "image") {
        const gps = gpsFromJpeg(file.bytes);
        if (gps) {
          rememberContext({
            photo: {
              at: Date.now(),
              name: saved.name ?? item.suggestedName,
              path: saved.path,
              latitude: gps.latitude,
              longitude: gps.longitude,
            },
          });
        }
      }
    }
    return { tags, transcripts, fallback };
  };

  /** Sends one text into one thread of the pinned bot. The thread is checked again against a fresh bot list. */
  const postToBot = async (chatId, text, extra = {}) => {
    const bot = await pinnedBot();
    const requested = extra.threadId;
    const target = resolveTargetThread(bot, { activeThreadId: requested ?? state.activeThreadId });
    if (requested && target.threadId !== requested) {
      await tg.sendPlain(chatId, "⚠️ 原本的對話已不存在，這則改送到主對話。");
    }
    const threadId = target.threadId;
    const view = viewFor(threadId);
    startTyping(chatId, threadId);
    const payload = { text, origin: "telegram", threadId };
    if (extra.replyToId) payload.replyToId = extra.replyToId;
    const receipt = await api(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify(payload) });
    if (extra.tgMessageId) view.replyAnchor = extra.tgMessageId;
    touchThread(threadId);
    if (extra.tgMessageId) noteBubble(extra.tgMessageId, threadId);
    if (extra.tgMessageId && receipt.message?.id) {
      state.links = rememberLink(state.links, extra.tgMessageId, receipt.message.id, text, threadId);
    }
    saveState(state);
    return receipt;
  };

  /** The thread a Telegram message was meant for: the conversation of the message it replies to, else the active one. */
  const replyThreadOf = (msg) => {
    const source = replySource(msg);
    if (!source?.tgId) return undefined;
    return lookupLinkThread(state.links, source.tgId) ?? bubbleThread(state.bubbles, source.tgId);
  };
  const targetFor = (msg) => resolveTargetThread(pinnedFromCache(), {
    replyThreadId: replyThreadOf(msg),
    activeThreadId: state.activeThreadId,
  }).threadId;

  const composeMediaTexts = async (msg, plan) => {
    const images = plan.filter((p) => p.kind === "image");
    const files = plan.filter((p) => p.kind !== "image");
    const imageGroups = chunkBy(images, TURN_IMAGE_MAX_COUNT);
    const batches = imageGroups.length
      ? imageGroups.map((group, i) => (i === 0 ? [...group, ...files] : group))
      : [files];
    const prefix = forwardPrefix(msg);
    const caption = String(msg.caption ?? msg.text ?? "").trim();
    const source = replySource(msg);
    const linked = lookupLink(state.links, source?.tgId);
    const quoted = replyNote(source, Boolean(linked));
    const texts = [];
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      if (!batch.length) continue;
      let ingested;
      try {
        ingested = await ingestPlan(batch);
      } catch (error) {
        if (error instanceof VoiceTranscriptionError) error.msg = msg;
        throw error;
      }
      const { tags, transcripts, fallback } = ingested;
      // OpenMaus repeats 「語音轉譯」 in its reply. Posting it here would show the same text twice.
      texts.push(composeIncoming({
        prefix: i === 0 ? prefix : "",
        replyNote: i === 0 ? quoted : "",
        caption: i === 0 ? caption : "",
        tags,
        transcripts,
        fallback,
      }));
    }
    return { texts, replyToId: linked };
  };

  const textPart = (msg, body = msg?.text) => {
    const text = String(body ?? "").trim();
    if (!text) return null;
    const source = replySource(msg);
    const linked = lookupLink(state.links, source?.tgId);
    const outbound = [forwardPrefix(msg), replyNote(source, Boolean(linked)), text].filter(Boolean).join("\n");
    return {
      messageId: msg.message_id,
      tgMessageId: msg.message_id,
      replyToId: linked,
      threadId: targetFor(msg),
      kind: "text",
      ready: Promise.resolve(outbound),
    };
  };

  const mediaPart = (msg, plan) => {
    const source = replySource(msg);
    const linked = lookupLink(state.links, source?.tgId);
    return {
      messageId: msg.message_id,
      tgMessageId: msg.message_id,
      replyToId: linked,
      threadId: targetFor(msg),
      kind: "media",
      ready: composeMediaTexts(msg, plan).then((result) => result.texts),
    };
  };

  const asEdited = (part) => ({
    ...part,
    ready: Promise.resolve(part.ready).then((value) => markEditedValue(value)),
  });

  const offerVoiceRetry = async (chatId, part, error) => {
    const id = voiceRetries.add({
      item: error.item,
      msg: error.msg,
      threadId: part.threadId,
      tgMessageId: part.tgMessageId,
    });
    await tg.sendPlain(chatId, voiceFailureText(error, 1), voiceRetryKeyboard(id, 1), part.tgMessageId);
  };

  const deliverBurst = async (payload) => {
    if (!payload?.parts?.length) return;
    const rendered = [];
    for (const part of payload.parts) {
      try {
        const value = await part.ready;
        const texts = (Array.isArray(value) ? value : [value]).map((text) => String(text ?? "").trim()).filter(Boolean);
        if (texts.length) rendered.push({ ...part, texts });
      } catch (e) {
        console.error(`gateway burst: ${describeError(e)}`);
        if (e instanceof VoiceTranscriptionError) {
          await offerVoiceRetry(payload.chatId, part, e);
          continue;
        }
        const what = part.kind === "media" ? "附件" : "訊息";
        await tg.send(payload.chatId, `⚠️ ${what}沒送進 OpenMausBot：${describeError(e)}`);
      }
    }
    // Messages for different conversations never merge into one post.
    const posts = [];
    for (const part of rendered) {
      let post = posts[posts.length - 1];
      if (!post || post.threadId !== part.threadId) {
        post = { texts: [], replyToId: undefined, tgMessageId: undefined, threadId: part.threadId };
        posts.push(post);
      }
      post.texts.push(part.texts[0]);
      if (!post.replyToId && part.replyToId) post.replyToId = part.replyToId;
      post.tgMessageId = part.tgMessageId;
      for (const extra of part.texts.slice(1)) posts.push({ texts: [extra], threadId: part.threadId });
    }
    for (const post of posts) {
      const text = joinBurstTexts(post.texts);
      if (!text) continue;
      try {
        await postToBot(payload.chatId, text, {
          replyToId: post.replyToId,
          tgMessageId: post.tgMessageId,
          threadId: post.threadId,
        });
      } catch (e) {
        console.error(`gateway burst post: ${describeError(e)}`);
        await tg.send(payload.chatId, `⚠️ 訊息沒送進 OpenMausBot：${describeError(e)}`);
        return;
      }
    }
  };

  const burstChain = new Map();
  const enqueueDeliver = (payload) => {
    if (!payload?.parts?.length) return Promise.resolve();
    const previous = burstChain.get(payload.chatId) ?? Promise.resolve();
    const next = previous.then(() => deliverBurst(payload));
    burstChain.set(payload.chatId, next.catch((e) => console.error(`gateway burst: ${describeError(e)}`)));
    return next;
  };

  const bursts = createBurstCoalescer({
    schedule: (fire) => {
      const timer = setTimeout(() => {
        const payload = fire();
        if (payload) void enqueueDeliver(payload);
      }, BURST_WINDOW_MS);
      timer.unref?.();
      return timer;
    },
    cancel: (timer) => clearTimeout(timer),
  });

  const hold = (chatId, part) => {
    if (!part) return;
    // The part is awaited later in deliverBurst; until then a failed download must not count as unhandled and crash the process.
    Promise.resolve(part.ready).catch(() => {});
    void tg.typing(chatId);
    bursts.push(chatId, part);
  };

  const releasePending = (chatId) => enqueueDeliver(bursts.flush(chatId));

  const dropHeld = async (chatId, messageId) => {
    const removed = bursts.remove(chatId, messageId);
    if (removed.removed) {
      if (removed.payload) await enqueueDeliver(removed.payload);
      return;
    }
    await releasePending(chatId);
  };

  const albums = new Map();
  const flushAlbum = async (groupId) => {
    const bucket = albums.get(groupId);
    if (!bucket) return;
    albums.delete(groupId);
    if (bucket.timer) clearTimeout(bucket.timer);
    try {
      const result = await composeMediaTexts(bucket.msg, bucket.plan);
      bucket.resolve(result.texts);
    } catch (e) {
      bucket.reject(e);
    }
  };
  const queueAlbum = (chatId, msg, plan) => {
    const id = String(msg.media_group_id);
    let bucket = albums.get(id);
    if (!bucket) {
      let resolve;
      let reject;
      const ready = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      bucket = { chatId, msg, plan: [], timer: null, resolve, reject };
      albums.set(id, bucket);
      const source = replySource(msg);
      hold(chatId, {
        messageId: msg.message_id,
        tgMessageId: msg.message_id,
        replyToId: lookupLink(state.links, source?.tgId),
        threadId: targetFor(msg),
        kind: "media",
        ready,
      });
    }
    bucket.plan.push(...plan);
    if (msg.caption) bucket.msg = { ...bucket.msg, caption: msg.caption };
    if (bucket.timer) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => void flushAlbum(id), 700);
    bucket.timer.unref?.();
  };

  const openNewThread = async (chatId, rawName) => {
    const bot = await pinnedBot();
    const title = cleanTitle(rawName);
    const body = { select: false, ...(title ? { title } : {}) };
    const created = await api(`/api/bots/${bot.id}/tasks`, { method: "POST", body: JSON.stringify(body) });
    const threadId = created?.task?.threadId;
    if (!threadId) throw new Error("OpenMausBot did not return the new conversation");
    await refreshBots().catch(() => {});
    state.activeThreadId = threadId;
    touchThread(threadId);
    saveState(state);
    const shown = title || created.task.title || "新對話";
    console.log(`telegram gateway: opened thread ${threadId} for ${bot.name}`);
    await tg.send(chatId, `🆕 已開新對話「${shown}」。之後的訊息都會送到這裡，/sessions 可以切換。`);
  };

  const showSessions = async (chatId) => {
    const bot = await pinnedBot();
    const current = resolveTargetThread(bot, { activeThreadId: state.activeThreadId }).threadId;
    await tg.sendPlain(
      chatId,
      `目前對話：${taskTitle(bot, current) || "主對話"}\n選一個 ${bot.name} 的對話切換過去：`,
      sessionsKeyboard(bot, current),
    );
  };

  const stopThread = async (chatId, threadId) => {
    const bot = await pinnedBot();
    if (!threadBelongs(bot, threadId)) {
      await tg.send(chatId, "⚠️ 這個對話不屬於這個助理，沒有停止任何東西。");
      return;
    }
    const result = await api(`/api/bots/${bot.id}/interrupt`, { method: "POST", body: JSON.stringify({ threadId }) });
    const label = taskTitle(bot, threadId) || "對話";
    if (result?.outcome === "already-stopped") await tg.send(chatId, `「${label}」目前沒有在執行。`);
    else await tg.send(chatId, `🛑 已停止「${label}」。`);
  };

  const runCommand = async (chatId, command, msg) => {
    if (command.name === "menu") {
      const bot = await pinnedBot();
      const current = resolveTargetThread(bot, { activeThreadId: state.activeThreadId }).threadId;
      await tg.send(
        chatId,
        [
          `這個 Telegram bot 只連到 ${bot.name}。目前對話：${taskTitle(bot, current) || "主對話"}。`,
          "直接打字就會送進目前對話；回覆某則訊息會送回那則訊息所屬的對話。",
          "/new [名稱]：開一個新的獨立對話",
          "/sessions：切換對話",
          "/stop：停止目前（或回覆的那則）對話的執行",
        ].join("\n"),
      );
      return;
    }
    if (command.name === "new") {
      await openNewThread(chatId, command.arg);
      return;
    }
    if (command.name === "sessions") {
      await showSessions(chatId);
      return;
    }
    const bot = await pinnedBot();
    const target = stopTarget(bot, { replyThreadId: msg ? replyThreadOf(msg) : undefined, activeThreadId: state.activeThreadId });
    if (target.choose) {
      await tg.sendPlain(chatId, "有好幾個對話正在執行，要停哪一個？", stopKeyboard(bot));
      return;
    }
    await stopThread(chatId, target.threadId);
  };

  const respondTo = async (pending, body) => api(`/api/bots/${pending.botId}/respond`, {
    method: "POST",
    body: JSON.stringify({ ...body, threadId: pending.threadId }),
  });

  const answerPrompt = async (chatId, text) => {
    const pending = asks.get(promptingAsk);
    promptingAsk = null;
    if (!pending || pending.botId !== PINNED_BOT_ID) return false;
    try {
      await respondTo(pending, { requestId: pending.ask.requestId, behavior: "answer", message: text });
      await tg.send(chatId, "已送出回答。");
    } catch (e) {
      console.error(`gateway respond: ${describeError(e)}`);
      await tg.send(chatId, `⚠️ 回答沒有送到：${describeError(e)}`);
    }
    return true;
  };

  /** The stored card tells whether a person must answer this request at all, and whether Telegram may approve it.
   * `ok: false` means the lookup itself failed, which is not the same as "no card". */
  const cardFor = async (threadId, requestId) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 400));
      try {
        const page = await api(`/api/threads/${threadId}/messages?limit=40`);
        const card = findCard(page.messages, requestId);
        if (card) return { ok: true, card };
      } catch (e) {
        console.error(`gateway card lookup: ${describeError(e)}`);
        return { ok: false, card: null };
      }
    }
    return { ok: true, card: null };
  };

  /** Files and images the bot attached to a message: fetched through OpenMausBot's own per-message file route,
   * which only hands out what that message grants. */
  const deliverBotAttachments = async (chatId, threadId, message) => {
    if (sentAttachmentMessages.has(message.id)) return;
    sentAttachmentMessages.add(message.id);
    if (sentAttachmentMessages.size > 500) sentAttachmentMessages.delete(sentAttachmentMessages.values().next().value);
    const view = viewFor(threadId);
    const prefix = threadPrefix(labelFor(threadId), threadId === activeThread()).trim();
    for (const attachment of message.attachments ?? []) {
      const name = attachment.name || basename(String(attachment.path ?? "")) || "file";
      try {
        const res = await fetch(`${SERVER}/api/threads/${threadId}/messages/${message.id}/file`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: attachment.path }),
        });
        if (!res.ok) throw new Error(`file → ${res.status}`);
        const mime = String(res.headers.get("content-type") ?? "").split(";")[0].trim();
        const bytes = Buffer.from(await res.arrayBuffer());
        const caption = [prefix, message.text && message.kind !== "text" ? String(message.text) : ""].filter(Boolean).join("\n");
        const asPhoto = attachment.kind === "image" && /^image\/(jpeg|png|webp|gif)$/.test(mime) && bytes.byteLength <= 10 * 1024 * 1024;
        if (asPhoto) {
          await tg.sendUpload(chatId, "sendPhoto", "photo", bytes, mime, name, caption, view.replyAnchor);
        } else {
          await tg.sendUpload(chatId, "sendDocument", "document", bytes, mime, name, caption, view.replyAnchor);
        }
      } catch (e) {
        console.error(`gateway attachment: ${describeError(e)}`);
        await tg.sendPlain(chatId, `⚠️ 附件沒送到 Telegram：${name}`);
      }
    }
  };

  const handleBroadcast = async (payload) => {
    if (payload.kind === "message") {
      const threadId = payload.threadId;
      if (!ownsThread(threadId)) return;
      rememberOm(payload.message, threadId);
      const message = payload.message;
      const chatId = state.ownerChatId;
      if (chatId && message?.role === "bot" && message.id && message.attachments?.length) {
        await deliverBotAttachments(chatId, threadId, message);
      }
      return;
    }
    const chatId = state.ownerChatId;
    if (!chatId || payload.kind !== "runtime") return;
    const event = payload.event ?? {};
    const threadId = event.threadId;
    if (!ownsThread(threadId)) return;
    const eventBot = pinnedFromCache();
    const view = viewFor(threadId);

    switch (event.type) {
      case "turn.started":
        view.lastFinalText = "";
        startTyping(chatId, threadId);
        break;
      case "content.delta":
        if (event.streamKind === "assistant_text" && event.delta) {
          await onAssistantDelta(chatId, view, event.delta);
        } else if (event.streamKind === "reasoning_text") {
          startTyping(chatId, threadId);
        }
        break;
      case "item.started":
        if (!view.live) startTyping(chatId, threadId);
        break;
      case "item.completed":
        if (event.itemType === "assistant_text" && event.text) {
          await finishAssistantItem(chatId, view, event.text);
        }
        break;
      case "request.opened": {
        const requestType = event.requestType === "question" ? "question" : "permission";
        const lookup = event.requestId ? await cardFor(threadId, event.requestId) : { ok: false, card: null };
        // OpenMausBot broadcasts every request before it decides it; Full access then answers it without a card.
        if (askDisposition({ requestType, lookup }) === "answered") {
          console.log(`telegram gateway: skipped ${requestType} (${event.tool ?? "tool"}): OpenMausBot answered it, no card is waiting`);
          break;
        }
        const card = lookup.card;
        const ask = {
          requestId: event.requestId,
          requestType,
          tool: event.tool ?? "tool",
          summary: event.summary ?? "",
          choices: event.choices,
          appOnly: needsAppApproval(card),
          appUrl: APP_URL,
        };
        const sent = await tg.sendPlain(chatId, askHeader(eventBot.name, ask, labelFor(threadId)), keyboardFor(ask));
        noteBubble(sent.message_id, threadId);
        console.log(`telegram gateway: sent ${ask.appOnly ? "app-only " : ""}${ask.requestType} card (${ask.tool}) → message ${sent.message_id}`);
        if (ask.requestId) asks.set(ask.requestId, { messageId: sent.message_id, ask, botId: eventBot.id, threadId });
        break;
      }
      case "request.resolved": {
        const pending = event.requestId ? asks.get(event.requestId) : undefined;
        if (pending) {
          asks.delete(event.requestId);
          await tg.clearKeyboard(chatId, pending.messageId);
          if (event.source !== "user") await tg.send(chatId, `⏱️ 已在別處處理：${event.behavior}`);
        }
        break;
      }
      case "turn.completed": {
        stopTyping(threadId);
        await closeLiveIfAny(chatId, view);
        if (event.ok === false && event.stopReason !== "interrupted") {
          await tg.send(chatId, `⚠️ ${eventBot.name}「${labelFor(threadId)}」這輪失敗（${event.stopReason ?? "unknown"}）`);
        }
        break;
      }
      case "runtime.error":
        if (event.message) await tg.send(chatId, `⚠️ ${String(event.message).slice(0, 300)}`);
        break;
      default:
        break;
    }
  };

  const catchUpMissedReply = async () => {
    const chatId = state.ownerChatId;
    if (!chatId) return;
    const bot = await pinnedBot();
    const threads = (Array.isArray(state.recentThreads) ? state.recentThreads : []).filter((id) => threadBelongs(bot, id));
    for (const threadId of threads) {
      const view = viewFor(threadId);
      const page = await api(`/api/threads/${threadId}/messages?limit=20`);
      const missed = unsentBotTexts(page.messages, state.links, view.lastFinalText);
      if (!missed.length) continue;
      console.log(`telegram gateway: forwarding ${missed.length} reply(s) missed while the event stream was down`);
      for (const message of missed) {
        const tgId = await finishAssistantItem(chatId, view, message.text);
        if (!tgId || !message.id) continue;
        state.links = rememberLink(state.links, tgId, message.id, message.text, threadId);
        saveState(state);
      }
    }
  };

  let lastEventId = "";
  const consumeEvents = async () => {
    let failures = 0;
    for (;;) {
      const cursor = lastEventId;
      try {
        const request = eventsRequest(cursor);
        const res = await fetch(`${SERVER}${request.path}`, { headers: request.headers });
        if (!res.body) throw new Error("no body");
        console.log(`telegram gateway: event stream connected${failures ? ` (after ${failures} failed attempt(s))` : ""}${cursor ? " (resuming)" : ""}`);
        failures = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let sep;
          while ((sep = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            const parsed = parseSseFrame(frame);
            if (!parsed.data) {
              if (parsed.id) lastEventId = parsed.id;
              continue;
            }
            let payload;
            try {
              payload = JSON.parse(parsed.data);
            } catch {
              if (parsed.id) lastEventId = parsed.id;
              continue;
            }
            if (shouldCatchUp(payload, cursor)) {
              await catchUpMissedReply().catch((e) => console.error("gateway catch-up:", describeError(e)));
            }
            await handleBroadcast(payload).catch((e) => console.error("gateway handle:", describeError(e)));
            if (parsed.id) lastEventId = parsed.id;
          }
        }
        failures += 1;
      } catch (e) {
        failures += 1;
        if (failures <= 3 || failures % 10 === 0) {
          console.error(`gateway SSE (attempt ${failures}): ${describeError(e)}`);
        }
      }
      stopTyping();
      await new Promise((r) => setTimeout(r, backoffMs(failures)));
    }
  };

  const refuse = async (chatId, reason) => {
    try {
      await tg.sendPlain(chatId, reason);
    } catch {
      /* ignore */
    }
  };

  const runVoiceRetry = async (chatId, id, mode) => {
    const claimed = voiceRetries.claim(id, mode);
    if (claimed.refused) return claimed.refused;
    const { entry } = claimed;
    const item = mode === "raw" ? { ...entry.item, transcribe: false } : entry.item;
    let delivered = false;
    try {
      const { texts } = await composeMediaTexts(entry.msg, [item]);
      const source = replySource(entry.msg);
      for (const text of texts) {
        await postToBot(chatId, text, {
          threadId: entry.threadId,
          tgMessageId: entry.tgMessageId,
          replyToId: lookupLink(state.links, source?.tgId),
        });
      }
      delivered = true;
      return mode === "raw" ? "音檔已交給助理" : "已轉成文字送出";
    } catch (e) {
      console.error(`gateway voice retry: ${describeError(e)}`);
      const current = voiceRetries.get(id);
      const attempts = current?.attempts ?? 1;
      if (e instanceof VoiceTranscriptionError) {
        await tg.sendPlain(chatId, voiceFailureText(e, attempts), voiceRetryKeyboard(id, attempts), entry.tgMessageId);
      } else {
        await tg.sendPlain(chatId, `⚠️ 語音沒送進 OpenMausBot：${describeError(e)}`, voiceRetryKeyboard(id, attempts));
      }
      return "沒有成功";
    } finally {
      voiceRetries.release(id, delivered);
    }
  };

  const handleCallback = async (chatId, cb) => {
    const [kind, ...rest] = String(cb.data ?? "").split(":");
    if (kind === "bot") {
      const bot = await pinnedBot();
      await tg.answerCallback(cb.id, `只連到 ${bot.name}`);
      return;
    }
    if (kind === "ses") {
      const [choice] = rest;
      if (choice === "new") {
        await tg.answerCallback(cb.id, "開新對話");
        await openNewThread(chatId, "");
        return;
      }
      const bot = await pinnedBot();
      if (!threadBelongs(bot, choice)) {
        await tg.answerCallback(cb.id, "這個對話已不存在");
        return;
      }
      state.activeThreadId = choice;
      touchThread(choice);
      saveState(state);
      await tg.answerCallback(cb.id, "已切換");
      await tg.clearKeyboard(chatId, cb.message?.message_id);
      await tg.send(chatId, `➡️ 已切換到「${taskTitle(bot, choice) || "主對話"}」。`);
      return;
    }
    if (kind === "stop") {
      await tg.answerCallback(cb.id, "停止中");
      await tg.clearKeyboard(chatId, cb.message?.message_id);
      await stopThread(chatId, rest[0]);
      return;
    }
    if (kind === "stt") {
      const [id, mode] = rest;
      if (mode === "drop") {
        voiceRetries.drop(id);
        await tg.answerCallback(cb.id, "已取消");
        await tg.clearKeyboard(chatId, cb.message?.message_id);
        return;
      }
      if (mode !== "retry" && mode !== "raw") {
        await tg.answerCallback(cb.id, "看不懂這個按鈕");
        return;
      }
      await tg.answerCallback(cb.id, mode === "retry" ? "重試中…" : "傳送音檔…");
      await tg.clearKeyboard(chatId, cb.message?.message_id);
      const note = await runVoiceRetry(chatId, id, mode);
      if (note && note !== "沒有成功" && !/已轉成文字|音檔已交給/.test(note)) await tg.sendPlain(chatId, `⚠️ ${note}`);
      return;
    }
    if (kind === "req") {
      const [requestId, action, choiceIx] = rest;
      const pending = asks.get(requestId);
      if (!pending) {
        await tg.answerCallback(cb.id, "已經處理過了");
        return;
      }
      if (pending.botId !== PINNED_BOT_ID) {
        await tg.answerCallback(cb.id, "略過");
        return;
      }
      // Never approve a configuration card from here; the button is not even shown, this guards a forged callback.
      if (pending.ask.appOnly && action !== "deny") {
        await tg.answerCallback(cb.id, "請在 OpenMausBot 核准");
        return;
      }
      if (action === "prompt") {
        promptingAsk = requestId;
        await tg.answerCallback(cb.id, "請直接回覆答案");
        await tg.send(chatId, "✍️ 請輸入你的回答：");
        return;
      }
      if (!["allow", "deny", "choice"].includes(action)) {
        await tg.answerCallback(cb.id, "看不懂這個按鈕");
        return;
      }
      const body = action === "choice"
        ? { requestId, behavior: "answer", message: pending.ask.choices?.[Number(choiceIx)] ?? "" }
        : { requestId, behavior: action };
      try {
        await respondTo(pending, body);
      } catch (e) {
        console.error(`gateway respond: ${describeError(e)}`);
        if (/→ 403/.test(describeError(e))) {
          await tg.answerCallback(cb.id, "需要在 OpenMausBot 處理");
          const serverError = describeError(e).replace(/^.*→ 403\s*/, "");
          await tg.send(chatId, refusedHint(pinnedFromCache()?.name ?? "助理", labelFor(pending.threadId), serverError));
          return;
        }
        await tg.answerCallback(cb.id, "沒有送到，請再試一次");
        await tg.send(chatId, `⚠️ 你的回覆沒有送到 ${pending.ask.tool}：${describeError(e)}`);
        return;
      }
      await tg.answerCallback(cb.id, action === "deny" ? "已拒絕" : "已送出");
    }
  };

  const handleUpdate = async (u) => {
    const edited = u.edited_message;
    const msg = u.message ?? edited;
    const cb = u.callback_query;
    const chat = msg?.chat ?? cb?.message?.chat;
    const from = msg?.from ?? cb?.from;
    const chatId = chat?.id;
    if (!chatId) return;

    if (!isPrivateChat(chat) || !isAllowedUser(from)) {
      if (cb) await tg.answerCallback(cb.id, "沒有權限");
      if (msg && isPrivateChat(chat)) {
        const who = String(from?.username ?? "").replace(/^@/, "") || "(no username)";
        console.log(`telegram gateway: refused @${who} id ${from?.id ?? "?"}`);
        await refuse(chatId, "This gateway is private.");
      }
      return;
    }

    if (state.ownerChatId !== chatId) {
      state.ownerChatId = chatId;
      state.ownerUsername = from.username;
      saveState(state);
      console.log(`telegram gateway: bound to allowed account, chat ${chatId}`);
    }
    if (!pinnedFromCache()) await pinnedBot().catch((e) => console.error(`gateway bots: ${describeError(e)}`));

    if (cb) {
      await handleCallback(chatId, cb);
      return;
    }

    if (edited && (msg.location || msg.venue)) {
      const applied = applyLocation(state.liveLocation, msg);
      state.liveLocation = applied.state;
      saveState(state);
      rememberContext({ location: applied.state });
      if (applied.state?.stopped) await tg.send(chatId, "Live location stopped.");
      return;
    }

    if (edited) {
      const editedText = String(msg.text ?? "").trim();
      const command = parseCommand(editedText, tgUsername);
      if (command.name) {
        await dropHeld(chatId, msg.message_id);
        await runCommand(chatId, command, msg);
        return;
      }
      if (promptingAsk && editedText) {
        const removed = bursts.remove(chatId, msg.message_id);
        if (removed.payload) await enqueueDeliver(removed.payload);
        if (await answerPrompt(chatId, editedText)) return;
      }
      const plan = mediaPlan(msg);
      if (bursts.has(chatId, msg.message_id)) {
        const part = plan.length ? mediaPart(msg, plan) : textPart(msg);
        if (!part) {
          const removed = bursts.remove(chatId, msg.message_id);
          if (removed.payload) await enqueueDeliver(removed.payload);
          return;
        }
        Promise.resolve(part.ready).catch(() => {});
        const result = bursts.edit(chatId, msg.message_id, part);
        if (result.kind === "flush") await enqueueDeliver(result.payload);
        return;
      }
      const part = plan.length ? textPart(msg, msg.caption) : textPart(msg);
      if (part) await enqueueDeliver({ chatId, parts: [asEdited(part)] });
      return;
    }

    if (msg?.location || msg?.venue) {
      const applied = applyLocation(state.liveLocation, msg);
      state.liveLocation = applied.state;
      saveState(state);
      rememberContext({ location: applied.state });
      const note = applied.state?.active
        ? "Saved your live location. I'll only read it when you ask where you are."
        : "Saved this location. I'll use it when it's needed.";
      await tg.send(chatId, note);
      return;
    }

    const plan = mediaPlan(msg);
    if (plan.length) {
      if (msg.media_group_id) {
        queueAlbum(chatId, msg, plan);
        return;
      }
      hold(chatId, mediaPart(msg, plan));
      return;
    }

    const text = String(msg?.text ?? "").trim();
    if (!text) {
      const why = unsupportedMediaReason(msg);
      if (why) await tg.send(chatId, why);
      return;
    }

    const command = parseCommand(text, tgUsername);
    if (command.name) {
      await dropHeld(chatId, msg.message_id);
      await runCommand(chatId, command, msg);
      return;
    }
    if (promptingAsk) {
      await releasePending(chatId);
      if (await answerPrompt(chatId, text)) return;
    }
    hold(chatId, textPart(msg));
  };

  const consumeUpdates = async () => {
    let offset = 0;
    let failures = 0;
    for (;;) {
      try {
        const updates = await tg.updates(offset);
        if (failures) {
          console.log(`telegram gateway: polling recovered after ${failures} failed attempt(s)`);
          failures = 0;
        }
        for (const u of updates) {
          offset = Math.max(offset, u.update_id + 1);
          await handleUpdate(u).catch((e) => console.error("gateway update:", describeError(e)));
        }
      } catch (e) {
        failures += 1;
        if (failures <= 3 || failures % 10 === 0) {
          console.error(`gateway poll (attempt ${failures}): ${describeError(e)}`);
        }
        await new Promise((r) => setTimeout(r, backoffMs(failures)));
      }
    }
  };

  await api("/api/health");
  await tg.deleteWebhook().catch(() => {});
  const me = await tg.getMe();
  tgUsername = me.username ?? "";
  const bot = await pinnedBot();
  console.log(`telegram gateway: @${me.username} → ${SERVER} bot ${bot.name} (${bot.id}); allow ${describeRule(ALLOW)}`);
  rememberContext({ botName: bot.name });
  await tg.setCommands().catch((e) => console.error(`gateway commands: ${describeError(e)}`));
  await Promise.all([consumeEvents(), consumeUpdates()]);
}

/** Read-only self check: config, OpenMausBot reachability, the pinned bot, its threads and the event stream.
 * Sends nothing anywhere and never prints the token. */
export async function checkSetup({ withTelegram = true } = {}) {
  const report = [];
  const ok = (name, detail) => report.push({ name, ok: true, detail });
  const bad = (name, detail) => report.push({ name, ok: false, detail });
  try {
    requireIdentity();
    ok("identity", `bot ${PINNED_BOT_ID}; allow ${describeRule(ALLOW)}; server ${new URL(SERVER).host}`);
  } catch (e) {
    bad("identity", describeError(e));
  }
  try {
    await api("/api/health");
    ok("openmausbot", "health 200");
  } catch (e) {
    bad("openmausbot", describeError(e));
  }
  try {
    const bots = (await api("/api/bots?messages=0")).bots ?? [];
    const bot = bots.find((b) => b.id === PINNED_BOT_ID);
    if (!bot) throw new Error("pinned bot not found");
    const target = resolveTargetThread(bot, {});
    ok("pinned bot", `${bot.name}; ${(bot.tasks ?? []).length} threads; default thread ${target.threadId} (${target.via})`);
  } catch (e) {
    bad("pinned bot", describeError(e));
  }
  try {
    const controller = new AbortController();
    const res = await fetch(`${SERVER}${eventsRequest("").path}`, { signal: controller.signal });
    const reader = res.body.getReader();
    const first = await Promise.race([
      reader.read(),
      new Promise((r) => setTimeout(() => r({ timeout: true }), 4000)),
    ]);
    controller.abort();
    if (!res.ok) throw new Error(`events → ${res.status}`);
    ok("event stream", first.timeout ? "connected (no frame within 4s)" : "connected, first frame received");
  } catch (e) {
    bad("event stream", describeError(e));
  }
  if (withTelegram) {
    const tokenSet = Boolean(process.env.TELEGRAM_BOT_TOKEN);
    if (!tokenSet) bad("telegram token", "TELEGRAM_BOT_TOKEN is not set");
    else {
      try {
        const me = await telegram(process.env.TELEGRAM_BOT_TOKEN).getMe();
        ok("telegram token", `getMe ok: @${me.username}`);
      } catch (e) {
        bad("telegram token", describeError(e).replace(/bot\d+:[\w-]+/g, "bot***"));
      }
    }
  }
  return report;
}

const invoked = process.argv[1] && /telegram-gateway|gateway\.js$/.test(process.argv[1]);
if (invoked && process.argv.includes("--check")) {
  checkSetup({ withTelegram: !process.argv.includes("--no-telegram") }).then((report) => {
    for (const row of report) console.log(`${row.ok ? "OK  " : "FAIL"} ${row.name}: ${row.detail}`);
    process.exit(report.every((row) => row.ok) ? 0 : 2);
  }, (e) => {
    console.error(`check failed: ${describeError(e)}`);
    process.exit(2);
  });
} else if (invoked) {
  main().catch((e) => {
    console.error("telegram gateway:", e);
    process.exit(1);
  });
}
