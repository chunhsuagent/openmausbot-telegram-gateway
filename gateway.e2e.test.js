/** Isolated end-to-end run: the real gateway process against a mock Telegram API and a mock OpenMausBot, both on
 * loopback. Nothing here reaches Telegram or a real OpenMausBot. */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER = { id: 4242, username: "owner_test", is_bot: false, first_name: "O" };
const STRANGER = { id: 999, username: "stranger", is_bot: false, first_name: "S" };
const CHAT = { id: 4242, type: "private" };
const BOT_ID = "bot-1";
const MAIN = "thread-main";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function mockTelegram() {
  const calls = [];
  const queue = [];
  let nextId = 1000;
  let updateId = 1;
  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    const method = req.url.split("/").pop();
    const json = (result) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, result }));
    };
    if (req.url.includes("/file/bot")) {
      res.end(Buffer.from("OggS-fake-voice"));
      return;
    }
    const isJson = String(req.headers["content-type"] ?? "").includes("json");
    const body = isJson ? JSON.parse(raw.toString() || "{}") : { multipart: raw.toString("latin1") };
    if (method === "getUpdates") {
      if (!queue.length) await sleep(80);
      json(queue.splice(0).map((u) => ({ update_id: updateId++, ...u })));
      return;
    }
    calls.push({ method, body });
    if (method === "getMe") return json({ id: 1, is_bot: true, username: "gw_test_bot" });
    if (method === "getFile") return json({ file_id: body.file_id, file_path: "voice/file.oga", file_size: 15 });
    if (/^(send|copy)/.test(method)) return json({ message_id: nextId++, chat: CHAT });
    return json(true);
  });
  return {
    server,
    calls,
    push: (update) => queue.push(update),
    sent: () => calls.filter((c) => /^send(Message|RichMessage)$/.test(c.method)),
    textOf: (c) => JSON.stringify(c.body),
  };
}

function mockOpenMaus() {
  const posts = [];
  const sse = new Set();
  const bot = {
    id: BOT_ID,
    name: "beebee",
    threadId: MAIN,
    mainThreadId: MAIN,
    tasks: [{ threadId: MAIN, title: "", updatedAt: 1, busy: false }],
  };
  const threadMessages = new Map();
  let created = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const raw = await readBody(req);
    const body = String(req.headers["content-type"] ?? "").includes("json") && raw.length ? JSON.parse(raw.toString()) : null;
    const json = (status, value) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ kind: "hello" })}\n\n`);
      sse.add(res);
      req.on("close", () => sse.delete(res));
      return;
    }
    posts.push({ method: req.method, path: url.pathname, body, origin: req.headers.origin });
    if (url.pathname === "/api/health") return json(200, { ok: true });
    if (url.pathname === "/api/bots") return json(200, { bots: [bot] });
    if (url.pathname === `/api/bots/${BOT_ID}/tasks`) {
      created += 1;
      const task = { threadId: `thread-new-${created}`, title: body?.title ?? "", updatedAt: 100 + created, busy: false };
      bot.tasks.push(task);
      return json(201, { bot, task });
    }
    if (url.pathname === `/api/bots/${BOT_ID}/messages`) return json(200, { message: { id: `om-${posts.length}` } });
    if (url.pathname === `/api/bots/${BOT_ID}/interrupt`) return json(200, { ok: true });
    if (url.pathname === `/api/bots/${BOT_ID}/respond`) return json(200, { ok: true });
    if (url.pathname === "/api/files") return json(200, { path: "/data/voice.ogg", name: "voice.ogg" });
    const file = /^\/api\/threads\/([^/]+)\/messages\/([^/]+)\/file$/.exec(url.pathname);
    if (file) {
      res.setHeader("content-type", "image/png");
      res.end(Buffer.from("\x89PNG fake"));
      return;
    }
    const list = /^\/api\/threads\/([^/]+)\/messages$/.exec(url.pathname);
    if (list) return json(200, { messages: threadMessages.get(list[1]) ?? [] });
    return json(404, { error: "not found" });
  });
  return {
    server,
    bot,
    posts,
    threadMessages,
    emit: (payload) => {
      for (const res of sse) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    },
    connected: () => sse.size > 0,
  };
}

async function until(check, what, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(30);
  }
}

test("gateway end to end against mock Telegram and mock OpenMausBot", { timeout: 60_000 }, async (t) => {
  const tg = mockTelegram();
  const om = mockOpenMaus();
  const tgPort = await listen(tg.server);
  const omPort = await listen(om.server);
  const dataDir = mkdtempSync(join(tmpdir(), "tgw-e2e-"));
  const child = spawn(process.execPath, [join(HERE, "gateway.js")], {
    cwd: HERE,
    env: {
      PATH: process.env.PATH,
      HOME: dataDir,
      TELEGRAM_BOT_TOKEN: "123:TEST",
      OMB_TELEGRAM_API_BASE: `http://127.0.0.1:${tgPort}`,
      OMB_SERVER_URL: `http://127.0.0.1:${omPort}`,
      OMB_DATA_DIR: dataDir,
      OMB_TELEGRAM_BOT_ID: BOT_ID,
      OMB_TELEGRAM_ALLOW_USER_ID: String(OWNER.id),
      OMB_TELEGRAM_ALLOW_USERNAME: OWNER.username,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  t.after(() => {
    child.kill();
    tg.server.closeAllConnections?.();
    om.server.closeAllConnections?.();
    tg.server.close();
    om.server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  let mid = 1;
  const say = (text, extra = {}) => tg.push({ message: { message_id: mid++, chat: CHAT, from: OWNER, date: 0, text, ...extra } });
  const messagePosts = () => om.posts.filter((p) => p.path === `/api/bots/${BOT_ID}/messages`);

  try {
    await until(() => om.connected() && tg.calls.some((c) => c.method === "setMyCommands"), "startup");
    assert.match(log, /allow id 4242 \+ @owner_test/);

    // A stranger is refused and nothing reaches OpenMausBot.
    tg.push({ message: { message_id: mid++, chat: { id: 999, type: "private" }, from: STRANGER, date: 0, text: "hi" } });
    await until(() => tg.sent().some((c) => c.body.chat_id === 999 && /private/.test(tg.textOf(c))), "refusal");
    assert.equal(messagePosts().length, 0);

    // /new 研究 opens a separate thread without changing the UI selection, and becomes active.
    say("/new 研究");
    await until(() => tg.sent().some((c) => /已開新對話「研究」/.test(tg.textOf(c))), "/new confirmation");
    const create = om.posts.find((p) => p.path === `/api/bots/${BOT_ID}/tasks`);
    assert.deepEqual(create.body, { select: false, title: "研究" });
    const research = "thread-new-1";

    // Plain text goes to the active (new) thread.
    say("第一個問題");
    await until(() => messagePosts().length === 1, "post to research");
    assert.equal(messagePosts()[0].body.threadId, research);
    assert.equal(messagePosts()[0].body.origin, "telegram");
    assert.equal(messagePosts()[0].origin, undefined, "the gateway never fakes an Origin header");

    // Two conversations stream at the same time into separate bubbles; the inactive one is labelled.
    const before = tg.sent().length;
    om.emit({ kind: "runtime", event: { threadId: research, type: "turn.started" } });
    om.emit({ kind: "runtime", event: { threadId: MAIN, type: "turn.started" } });
    om.emit({ kind: "runtime", event: { threadId: research, type: "content.delta", streamKind: "assistant_text", delta: "研究回覆" } });
    om.emit({ kind: "runtime", event: { threadId: MAIN, type: "content.delta", streamKind: "assistant_text", delta: "主對話回覆" } });
    om.emit({ kind: "runtime", event: { threadId: research, type: "item.completed", itemType: "assistant_text", text: "研究回覆完成" } });
    om.emit({ kind: "runtime", event: { threadId: MAIN, type: "item.completed", itemType: "assistant_text", text: "主對話回覆完成" } });
    om.emit({ kind: "runtime", event: { threadId: research, type: "turn.completed", ok: true } });
    om.emit({ kind: "runtime", event: { threadId: MAIN, type: "turn.completed", ok: true } });
    const bubbles = await until(() => {
      const fresh = tg.sent().slice(before);
      return fresh.length >= 2 ? fresh : null;
    }, "two bubbles");
    const researchBubble = bubbles.find((c) => /研究回覆/.test(tg.textOf(c)));
    const mainBubble = bubbles.find((c) => /主對話回覆/.test(tg.textOf(c)));
    assert.ok(researchBubble && mainBubble, "each thread has its own bubble");
    assert.notEqual(researchBubble, mainBubble);
    assert.ok(!/〔/.test(tg.textOf(researchBubble)), "active thread has no label");
    assert.match(tg.textOf(mainBubble), /〔主對話〕/);
    await sleep(200);

    // Replying to the main-thread bubble goes back to the main thread even though 研究 is active.
    const mainBubbleId = 1000 + tg.calls.filter((c) => /^send/.test(c.method)).indexOf(mainBubble);
    say("補充主對話", { reply_to_message: { message_id: mainBubbleId, text: "主對話回覆完成", from: { id: 1, is_bot: true } } });
    await until(() => messagePosts().length === 2, "reply post");
    assert.equal(messagePosts()[1].body.threadId, MAIN);

    // /sessions shows buttons; choosing main switches and is saved.
    say("/sessions");
    const menu = await until(() => tg.sent().find((c) => /選一個 beebee 的對話/.test(tg.textOf(c))), "sessions menu");
    const buttons = menu.body.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some((b) => b.callback_data === `ses:${MAIN}`));
    assert.ok(buttons.some((b) => b.callback_data === `ses:${research}` && b.text.startsWith("✅")));
    tg.push({ callback_query: { id: "cb1", from: OWNER, data: `ses:${MAIN}`, message: { message_id: 1, chat: CHAT } } });
    await until(() => tg.sent().some((c) => /已切換到「主對話」/.test(tg.textOf(c))), "switch");
    say("回主對話");
    await until(() => messagePosts().length === 3, "post after switch");
    assert.equal(messagePosts()[2].body.threadId, MAIN);
    // A forged switch to a thread of another bot is refused.
    tg.push({ callback_query: { id: "cb2", from: OWNER, data: "ses:thread-of-someone-else", message: { message_id: 1, chat: CHAT } } });
    await until(() => tg.calls.some((c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === "cb2"), "forged switch answer");
    assert.equal(tg.calls.find((c) => c.body.callback_query_id === "cb2").body.text, "這個對話已不存在");

    // /stop targets the running thread, not the active idle one.
    om.bot.tasks.find((x) => x.threadId === research).busy = true;
    say("/stop");
    const stop = await until(() => om.posts.find((p) => p.path === `/api/bots/${BOT_ID}/interrupt`), "interrupt");
    assert.deepEqual(stop.body, { threadId: research });
    om.bot.tasks.find((x) => x.threadId === research).busy = false;

    // A configuration card cannot be approved from Telegram, even with a forged callback.
    om.threadMessages.set(research, [{ id: "m-card", card: { requestId: "req-mcp", mcpRequest: { name: "x" } } }]);
    om.emit({ kind: "runtime", event: { threadId: research, type: "request.opened", requestId: "req-mcp", requestType: "permission", tool: "mcp_server", summary: "add server" } });
    const appCard = await until(() => tg.sent().find((c) => /要在 OpenMausBot 裡核准/.test(tg.textOf(c))), "app-only card");
    assert.ok(appCard.body.reply_markup.inline_keyboard.flat().every((b) => !/:allow$/.test(b.callback_data ?? "")));
    assert.match(appCard.body.text, /〔研究〕/);
    tg.push({ callback_query: { id: "cb3", from: OWNER, data: "req:req-mcp:allow", message: { message_id: 2, chat: CHAT } } });
    await until(() => tg.calls.some((c) => c.body.callback_query_id === "cb3"), "forged allow answer");
    assert.equal(om.posts.filter((p) => p.path.endsWith("/respond")).length, 0);

    // Full access: OpenMausBot broadcasts the request, approves it itself and stores no card. Telegram stays quiet.
    const sentBeforeAuto = tg.sent().length;
    om.emit({ kind: "runtime", event: { threadId: research, type: "request.opened", requestId: "req-auto", requestType: "permission", tool: "other", summary: "Run mcp_agents_coordinate_bots" } });
    om.emit({ kind: "runtime", event: { threadId: research, type: "request.resolved", requestId: "req-auto", behavior: "allow", source: "user" } });
    // A card already answered in the app is not sent either.
    om.threadMessages.set(research, [
      { id: "m-card", card: { requestId: "req-mcp", mcpRequest: { name: "x" } } },
      { id: "m-done", card: { requestId: "req-done", tool: "Read", answered: "allow" } },
    ]);
    om.emit({ kind: "runtime", event: { threadId: research, type: "request.opened", requestId: "req-done", requestType: "permission", tool: "read", summary: "File notes.md" } });

    // An ordinary permission card that waits on a person is answered with its thread.
    om.threadMessages.set(research, [
      { id: "m-card", card: { requestId: "req-mcp", mcpRequest: { name: "x" } } },
      { id: "m-bash", card: { requestId: "req-bash", tool: "Bash" } },
    ]);
    om.emit({ kind: "runtime", event: { threadId: research, type: "request.opened", requestId: "req-bash", requestType: "permission", tool: "Bash", summary: "ls" } });
    await until(() => tg.sent().some((c) => /想使用 Bash/.test(tg.textOf(c))), "permission card");
    // Events are handled in order, so the two quiet requests were already decided.
    const sinceAuto = tg.sent().slice(sentBeforeAuto).map((c) => tg.textOf(c));
    assert.equal(sinceAuto.filter((text) => /mcp_agents_coordinate_bots|notes\.md|已在別處處理/.test(text)).length, 0, sinceAuto.join("\n"));
    assert.equal(sinceAuto.length, 1, sinceAuto.join("\n"));
    assert.match(log, /skipped permission \(other\): OpenMausBot answered it/);
    tg.push({ callback_query: { id: "cb4", from: OWNER, data: "req:req-bash:allow", message: { message_id: 3, chat: CHAT } } });
    const respond = await until(() => om.posts.find((p) => p.path.endsWith("/respond")), "respond");
    assert.deepEqual(respond.body, { requestId: "req-bash", behavior: "allow", threadId: research });
    // A stranger's callback is ignored.
    tg.push({ callback_query: { id: "cb5", from: STRANGER, data: "req:req-bash:deny", message: { message_id: 3, chat: CHAT } } });
    await until(() => tg.calls.some((c) => c.body.callback_query_id === "cb5"), "stranger callback");
    assert.equal(om.posts.filter((p) => p.path.endsWith("/respond")).length, 1);

    // Images the bot attaches show up as Telegram photos.
    om.emit({ kind: "message", threadId: MAIN, message: { id: "m-img", role: "bot", kind: "text", text: "圖來了", attachments: [{ kind: "image", path: "/data/a.png", name: "a.png" }] } });
    const photo = await until(() => tg.calls.find((c) => c.method === "sendPhoto"), "sendPhoto");
    assert.match(photo.body.multipart, /filename="a\.png"/);
    const fileFetch = om.posts.find((p) => p.path === `/api/threads/${MAIN}/messages/m-img/file`);
    assert.deepEqual(fileFetch.body, { path: "/data/a.png" });

    // A long voice note whose transcription fails offers a safe retry; sending the raw audio delivers it once.
    tg.push({ message: { message_id: mid++, chat: CHAT, from: OWNER, date: 0, voice: { file_id: "v1", duration: 40, mime_type: "audio/ogg" } } });
    const failure = await until(() => tg.sent().find((c) => /語音轉文字失敗/.test(tg.textOf(c))), "voice failure notice");
    const keys = failure.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(keys.some((k) => /^stt:\w+:retry$/.test(k)));
    const raw = keys.find((k) => k.endsWith(":raw"));
    const postsBefore = messagePosts().length;
    tg.push({ callback_query: { id: "cb6", from: OWNER, data: raw, message: { message_id: 4, chat: CHAT } } });
    tg.push({ callback_query: { id: "cb7", from: OWNER, data: raw, message: { message_id: 4, chat: CHAT } } });
    await until(() => messagePosts().length === postsBefore + 1, "raw voice post");
    await sleep(300);
    assert.equal(messagePosts().length, postsBefore + 1, "a double tap posts once");
    assert.match(messagePosts().at(-1).body.text, /attached-file path="\/data\/voice\.ogg"/);
    assert.equal(messagePosts().at(-1).body.threadId, MAIN);
  } catch (error) {
    error.message += `\n--- gateway log ---\n${log}`;
    throw error;
  }
});
