import { test } from "node:test";
import assert from "node:assert/strict";
import { eventsRequest, parseSseFrame, shouldCatchUp, unsentBotTexts } from "./events.js";

test("the event stream skips screen frames and resumes from the last id", () => {
  assert.deepEqual(eventsRequest(""), { path: "/api/events?screens=off", headers: {} });
  assert.deepEqual(eventsRequest("abc:12"), {
    path: "/api/events?screens=off",
    headers: { "last-event-id": "abc:12" },
  });
});

test("a frame keeps its id and joined data", () => {
  const frame = "id: abc:12\ndata: {\"kind\":\"runtime\"}\ndata: tail";
  assert.deepEqual(parseSseFrame(frame), { id: "abc:12", data: "{\"kind\":\"runtime\"}\ntail" });
  assert.deepEqual(parseSseFrame(": keepalive"), { id: "", data: "" });
  assert.deepEqual(parseSseFrame("data: {\"kind\":\"ping\"}"), { id: "", data: "{\"kind\":\"ping\"}" });
});

test("catch-up runs only when a resume cursor was refused", () => {
  assert.equal(shouldCatchUp({ kind: "hello", resumed: false }, ""), false);
  assert.equal(shouldCatchUp({ kind: "hello", resumed: true }, "abc:12"), false);
  assert.equal(shouldCatchUp({ kind: "hello", resumed: false }, "abc:12"), true);
  assert.equal(shouldCatchUp({ kind: "runtime" }, "abc:12"), false);
});

test("only bot replies after the last linked message are unsent", () => {
  const messages = [
    { id: "old", role: "bot", kind: "text", text: "舊回覆" },
    { id: "user", role: "user", kind: "text", text: "到李媽媽了" },
    { id: "reply", role: "bot", kind: "text", text: "太棒了" },
    { id: "note", role: "bot", kind: "activity", text: "working" },
  ];
  const links = [{ tg: 1, om: "user" }, { tg: 2, om: "old" }];
  assert.deepEqual(
    unsentBotTexts(messages, links, "").map((message) => message.id),
    ["reply"],
  );
  assert.deepEqual(unsentBotTexts(messages, links, "太棒了"), []);
  assert.deepEqual(
    unsentBotTexts(messages, [...links, { tg: 3, om: "reply" }], "").map((message) => message.id),
    [],
  );
});
