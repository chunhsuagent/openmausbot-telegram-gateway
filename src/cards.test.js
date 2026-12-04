import test from "node:test";
import assert from "node:assert/strict";
import { askDisposition, askHeader, findCard, keyboardFor, needsAppApproval, refusedHint, safeAppUrl } from "./cards.js";

test("needsAppApproval flags configuration cards only", () => {
  assert.equal(needsAppApproval({ requestId: "r", teamSetupRequest: { x: 1 } }), true);
  assert.equal(needsAppApproval({ requestId: "r", mcpRequest: {} }), true);
  assert.equal(needsAppApproval({ requestId: "r", someFutureRequest: true }), true);
  assert.equal(needsAppApproval({ requestId: "r", tool: "Bash" }), false);
  assert.equal(needsAppApproval({ requestId: "r", mcpRequest: null }), false);
  assert.equal(needsAppApproval(undefined), false);
});

test("findCard picks the card with the matching request id", () => {
  const messages = [{ card: { requestId: "a" } }, { text: "x" }, { card: { requestId: "b", mcpRequest: {} } }];
  assert.deepEqual(findCard(messages, "b"), { requestId: "b", mcpRequest: {} });
  assert.equal(findCard(messages, "z"), undefined);
});

test("app-only cards offer deny and an optional https link, never allow", () => {
  const rows = keyboardFor({ requestId: "r1", requestType: "permission", appOnly: true, appUrl: "https://app.example/" });
  const flat = rows.flat();
  assert.ok(flat.every((b) => !String(b.callback_data ?? "").endsWith(":allow")));
  assert.equal(flat[0].url, "https://app.example/");
  assert.equal(flat[1].callback_data, "req:r1:deny");
  assert.equal(keyboardFor({ requestId: "r1", appOnly: true }).flat().length, 1);
});

test("permission and question keyboards", () => {
  assert.deepEqual(keyboardFor({ requestId: "r", requestType: "permission" })[0].map((b) => b.callback_data), ["req:r:allow", "req:r:deny"]);
  assert.equal(keyboardFor({ requestId: "r", requestType: "question" })[0][0].callback_data, "req:r:prompt");
  assert.equal(keyboardFor({ requestId: "r", requestType: "question", choices: ["a", "b"] })[1][0].callback_data, "req:r:choice:1");
});

test("askHeader names the thread and explains app-only cards", () => {
  const plain = askHeader("beebee", { requestType: "permission", tool: "Bash", summary: "ls" }, "研究");
  assert.match(plain, /^〔研究〕\n🔐 beebee 想使用 Bash/);
  const app = askHeader("beebee", { requestType: "permission", tool: "x", summary: "", appOnly: true }, "研究");
  assert.match(app, /要在 OpenMausBot 裡核准/);
  assert.match(refusedHint("beebee", "研究", "Owner review required"), /Owner review required/);
});

test("safeAppUrl only keeps https", () => {
  assert.equal(safeAppUrl("https://x.example/a"), "https://x.example/a");
  assert.equal(safeAppUrl("http://127.0.0.1:8799"), "");
  assert.equal(safeAppUrl("javascript:alert(1)"), "");
  assert.equal(safeAppUrl(""), "");
});

test("askDisposition stays quiet when OpenMausBot answered the request itself", () => {
  // Full access: the request was broadcast, then approved without a stored card.
  assert.equal(askDisposition({ requestType: "permission", lookup: { ok: true, card: null } }), "answered");
  // Answered in the app before the gateway looked.
  assert.equal(askDisposition({ requestType: "permission", lookup: { ok: true, card: { requestId: "r", answered: "allow" } } }), "answered");
  assert.equal(askDisposition({ requestType: "question", lookup: { ok: true, card: { requestId: "r", answered: "answer" } } }), "answered");
});

test("askDisposition forwards cards that wait on a person, questions, and failed lookups", () => {
  assert.equal(askDisposition({ requestType: "permission", lookup: { ok: true, card: { requestId: "r", tool: "Bash" } } }), "forward");
  assert.equal(askDisposition({ requestType: "permission", lookup: { ok: true, card: { requestId: "r", mcpRequest: {} } } }), "forward");
  // A question is never answered for the person, so it always reaches Telegram.
  assert.equal(askDisposition({ requestType: "question", lookup: { ok: true, card: null } }), "forward");
  // The lookup failed: better a stale card than a hidden approval.
  assert.equal(askDisposition({ requestType: "permission", lookup: { ok: false, card: null } }), "forward");
  assert.equal(askDisposition({ requestType: "permission" }), "forward");
  assert.equal(askDisposition(), "forward");
});
