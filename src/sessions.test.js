import test from "node:test";
import assert from "node:assert/strict";
import {
  cleanTitle, listableTasks, parseCommand, resolveTargetThread, sessionsKeyboard, stopKeyboard, stopTarget,
  taskTitle, threadBelongs, threadPrefix,
} from "./sessions.js";

const bot = {
  id: "b1",
  mainThreadId: "main-1",
  threadId: "t-ui",
  tasks: [
    { threadId: "main-1", title: "", updatedAt: 1 },
    { threadId: "t-ui", title: "UI 選的", updatedAt: 5 },
    { threadId: "t-a", title: "研究 A", updatedAt: 9, busy: true },
    { threadId: "t-old", title: "封存", updatedAt: 10, archivedAt: 11 },
    { threadId: "t-peer", title: "隊友交辦", updatedAt: 12, openedBy: "x", busy: true },
  ],
};

test("parseCommand understands /new with a name and /cmd@bot", () => {
  assert.deepEqual(parseCommand("/new 旅遊 計畫"), { name: "new", arg: "旅遊 計畫" });
  assert.deepEqual(parseCommand("/sessions@MyBot", "mybot"), { name: "sessions", arg: "" });
  assert.equal(parseCommand("/sessions@Other", "mybot").name, "");
  assert.equal(parseCommand("/stop").name, "stop");
  assert.equal(parseCommand("/start").name, "menu");
  assert.equal(parseCommand("hello /new").name, "");
  assert.equal(parseCommand("/unknown").name, "");
});

test("cleanTitle strips control characters and caps length", () => {
  assert.equal(cleanTitle(" a\nb\u0007c "), "a b c");
  assert.equal(cleanTitle("x".repeat(200)).length, 80);
});

test("listableTasks hides archived and teammate threads, main first", () => {
  assert.deepEqual(listableTasks(bot).map((t) => t.threadId), ["main-1", "t-a", "t-ui"]);
});

test("taskTitle falls back to 主對話 for an untitled main thread", () => {
  assert.equal(taskTitle(bot, "main-1"), "主對話");
  assert.equal(taskTitle(bot, "t-a"), "研究 A");
  assert.equal(taskTitle(bot, "nope"), "");
});

test("threadBelongs rejects foreign and malformed ids", () => {
  assert.equal(threadBelongs(bot, "t-a"), true);
  assert.equal(threadBelongs(bot, "other"), false);
  assert.equal(threadBelongs(bot, "../x"), false);
  assert.equal(threadBelongs(undefined, "t-a"), false);
});

test("resolveTargetThread: reply, then active, then main", () => {
  assert.deepEqual(resolveTargetThread(bot, { replyThreadId: "t-a", activeThreadId: "t-ui" }), { threadId: "t-a", via: "reply" });
  assert.deepEqual(resolveTargetThread(bot, { replyThreadId: "gone", activeThreadId: "t-ui" }), { threadId: "t-ui", via: "active" });
  assert.deepEqual(resolveTargetThread(bot, { activeThreadId: "gone" }), { threadId: "main-1", via: "default" });
});

test("sessionsKeyboard marks the active thread and keeps callback_data under 64 bytes", () => {
  const rows = sessionsKeyboard(bot, "t-a");
  assert.match(rows[1][0].text, /^✅ 研究 A ⏳$/);
  assert.match(rows[0][0].text, /^🏠/);
  assert.equal(rows.at(-1)[0].callback_data, "ses:new");
  const long = { ...bot, tasks: [{ threadId: "f".repeat(36), title: "t" }] };
  for (const row of sessionsKeyboard(long, "")) assert.ok(Buffer.byteLength(row[0].callback_data) <= 64);
});

test("stopTarget prefers the reply thread, then the running active thread, else asks", () => {
  assert.deepEqual(stopTarget(bot, { replyThreadId: "t-ui" }), { threadId: "t-ui" });
  assert.deepEqual(stopTarget(bot, { activeThreadId: "t-a" }), { threadId: "t-a" });
  assert.deepEqual(stopTarget(bot, { activeThreadId: "t-ui" }), { threadId: "t-a" });
  const two = { ...bot, tasks: [...bot.tasks, { threadId: "t-b", title: "B", busy: true }] };
  assert.deepEqual(stopTarget(two, { activeThreadId: "t-ui" }), { choose: true });
  assert.deepEqual(stopKeyboard(two).map((r) => r[0].callback_data), ["stop:t-a", "stop:t-b"]);
  const idle = { ...bot, tasks: bot.tasks.map((t) => ({ ...t, busy: false })) };
  assert.deepEqual(stopTarget(idle, { activeThreadId: "t-ui" }), { threadId: "t-ui", idle: true });
});

test("threadPrefix labels only inactive threads", () => {
  assert.equal(threadPrefix("研究 A", true), "");
  assert.equal(threadPrefix("研究 A", false), "〔研究 A〕\n");
});
