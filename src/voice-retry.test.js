import test from "node:test";
import assert from "node:assert/strict";
import { VOICE_RETRY_MAX, VOICE_RETRY_TTL_MS, VoiceTranscriptionError, createVoiceRetries, voiceFailureText, voiceRetryKeyboard } from "./voice-retry.js";

test("a claimed entry cannot be claimed twice and is gone once delivered", () => {
  const r = createVoiceRetries({ makeId: () => "id1" });
  const id = r.add({ item: { fileId: "f" } });
  const first = r.claim(id, "retry");
  assert.ok(first.entry);
  assert.match(r.claim(id, "retry").refused, /處理中/);
  r.release(id, true);
  assert.match(r.claim(id, "retry").refused, /已處理或已過期/);
});

test("retries are capped but sending the raw audio stays possible", () => {
  const r = createVoiceRetries({ makeId: () => "id2" });
  const id = r.add({});
  for (let i = 1; i < VOICE_RETRY_MAX; i++) {
    assert.ok(r.claim(id, "retry").entry);
    r.release(id, false);
  }
  assert.match(r.claim(id, "retry").refused, /已重試/);
  assert.ok(r.claim(id, "raw").entry);
});

test("entries expire", () => {
  let t = 0;
  const r = createVoiceRetries({ now: () => t, makeId: () => "id3" });
  const id = r.add({});
  t = VOICE_RETRY_TTL_MS + 1;
  assert.ok(r.claim(id, "retry").refused);
});

test("keyboard drops retry at the cap and fits callback_data limits", () => {
  assert.equal(voiceRetryKeyboard("abc", 1).length, 3);
  assert.equal(voiceRetryKeyboard("abc", VOICE_RETRY_MAX).length, 2);
  for (const row of voiceRetryKeyboard("a".repeat(12), 1)) assert.ok(Buffer.byteLength(row[0].callback_data) <= 64);
});

test("failure text carries the reason", () => {
  const e = new VoiceTranscriptionError(new Error("venv missing"), {}, {});
  assert.match(voiceFailureText(e, 2), /第 2 次.*venv missing/);
});
