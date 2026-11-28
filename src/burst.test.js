import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BURST_WINDOW_MS,
  EDIT_MARKER,
  createBurstCoalescer,
  joinBurstTexts,
  markEditedValue,
} from "./burst.js";

test("a forward burst waits 0.3s, which is too short to finish an edit", () => {
  assert.equal(BURST_WINDOW_MS, 300);
});

function harness() {
  const armed = [];
  const coalescer = createBurstCoalescer({
    schedule: (fire) => {
      const id = armed.length;
      armed.push(fire);
      return id;
    },
    cancel: (id) => {
      armed[id] = null;
    },
  });
  return {
    coalescer,
    fire() {
      const live = armed.filter((fire) => typeof fire === "function");
      assert.equal(live.length, 1);
      return live[0]();
    },
  };
}

test("two texts in one quiet window become one body, in arrival order", () => {
  assert.equal(
    joinBurstTexts(["  幫我存一下這專案  ", "", "轉發自 @gnehs\nhttps://github.com/xangin/TaiSEIA_ESPhome_samples"]),
    "幫我存一下這專案\n\n轉發自 @gnehs\nhttps://github.com/xangin/TaiSEIA_ESPhome_samples",
  );
});

test("a second message cancels the first timer and both parts flush together", () => {
  const { coalescer, fire } = harness();
  coalescer.push(7, { messageId: 1, text: "附註" });
  coalescer.push(7, { messageId: 2, text: "轉發" });
  const payload = fire();
  assert.deepEqual(payload.parts.map((part) => part.text), ["附註", "轉發"]);
  assert.equal(coalescer.flush(7), null);
});

test("editing a waiting message replaces it and flushes immediately", () => {
  const { coalescer } = harness();
  coalescer.push(7, { messageId: 1, text: "舊附註" });
  coalescer.push(7, { messageId: 2, text: "轉發" });
  const result = coalescer.edit(7, 1, { messageId: 1, text: "改過的附註" });
  assert.equal(result.kind, "flush");
  assert.deepEqual(result.payload.parts.map((part) => part.text), ["改過的附註", "轉發"]);
  assert.equal(coalescer.flush(7), null);
});

test("editing a message that already left the window is not part of the burst", () => {
  const { coalescer } = harness();
  assert.deepEqual(coalescer.edit(7, 9, { messageId: 9, text: "補一句" }), { kind: "immediate" });
});

test("removing a waiting command sends the other waiting parts", () => {
  const { coalescer } = harness();
  coalescer.push(7, { messageId: 1, text: "先記著" });
  coalescer.push(7, { messageId: 2, text: "/stop" });
  const removed = coalescer.remove(7, 2);
  assert.equal(removed.removed, true);
  assert.deepEqual(removed.payload.parts.map((part) => part.text), ["先記著"]);
  assert.equal(coalescer.flush(7), null);
});

test("an edit marker is only on the first piece", () => {
  assert.equal(markEditedValue("改成這樣"), `${EDIT_MARKER}\n改成這樣`);
  assert.deepEqual(markEditedValue(["說明", "第二批"]), [`${EDIT_MARKER}\n說明`, "第二批"]);
  assert.equal(markEditedValue("   "), "");
});
