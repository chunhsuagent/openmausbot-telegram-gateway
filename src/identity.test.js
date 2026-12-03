import test from "node:test";
import assert from "node:assert/strict";
import { allowRule, describeRule, isAllowedUser, isLoopbackUrl } from "./identity.js";

test("allowRule normalises username and rejects a non-numeric id", () => {
  assert.deepEqual(allowRule({ OMB_TELEGRAM_ALLOW_USERNAME: "@Alice" }), { username: "alice", userId: "" });
  assert.throws(() => allowRule({ OMB_TELEGRAM_ALLOW_USER_ID: "abc" }));
});

test("every configured condition must hold", () => {
  const both = allowRule({ OMB_TELEGRAM_ALLOW_USERNAME: "alice", OMB_TELEGRAM_ALLOW_USER_ID: "42" });
  assert.equal(isAllowedUser({ id: 42, username: "Alice" }, both), true);
  assert.equal(isAllowedUser({ id: 43, username: "alice" }, both), false);
  assert.equal(isAllowedUser({ id: 42, username: "mallory" }, both), false);
  assert.equal(isAllowedUser({ id: 42, username: "alice", is_bot: true }, both), false);
  assert.equal(isAllowedUser({ id: 42 }, allowRule({})), false);
  assert.equal(describeRule(both), "id 42 + @alice");
});

test("isLoopbackUrl", () => {
  assert.equal(isLoopbackUrl("http://127.0.0.1:8799"), true);
  assert.equal(isLoopbackUrl("http://localhost:1"), true);
  assert.equal(isLoopbackUrl("http://[::1]:1"), true);
  assert.equal(isLoopbackUrl("http://10.0.0.2:8799"), false);
  assert.equal(isLoopbackUrl("http://127.0.0.1.evil.com"), false);
  assert.equal(isLoopbackUrl("file:///etc"), false);
});
