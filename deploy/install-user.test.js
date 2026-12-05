import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const run = (cmd, home) => spawnSync("sh", [join(home, "run.sh"), cmd], { encoding: "utf8" });

function install() {
  const home = mkdtempSync(join(tmpdir(), "tg-install-"));
  const r = spawnSync("sh", [join(here, "install-user.sh")], {
    encoding: "utf8",
    env: { ...process.env, OMB_TG_HOME: home, OMB_NODE_BIN: process.execPath },
  });
  assert.equal(r.status, 0, r.stderr);
  return home;
}

test("run.sh reports a gateway that another supervisor holds the lock for", async () => {
  const home = install();
  const lock = join(home, "gateway.lock");
  writeFileSync(lock, "");
  // A stale pid file from an earlier "start" must not hide the real state.
  writeFileSync(join(home, "gateway.pid"), "999999\n");
  try {
    assert.match(run("status", home).stdout, /^not running/);

    const holder = spawn("flock", ["-o", lock, "sleep", "30"], { stdio: "ignore" });
    try {
      for (let i = 0; i < 50 && !/supervisor/.test(run("status", home).stdout); i++) await new Promise((r) => setTimeout(r, 50));
      assert.match(run("status", home).stdout, /running under another supervisor/);

      const start = run("start", home);
      assert.equal(start.status, 0);
      assert.match(start.stdout, /already running under another supervisor/);
      assert.equal(existsSync(join(home, "gateway.pid")), false, "start must not write a pid for a process it did not start");

      const stop = run("stop", home);
      assert.equal(stop.status, 1);
      assert.match(stop.stderr, /another supervisor/);
    } finally {
      holder.kill();
      await new Promise((r) => holder.once("exit", r));
    }
    assert.match(run("status", home).stdout, /^not running/);
    assert.match(run("stop", home).stdout, /^not running/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("run.sh start without a token refuses and leaves no pid", () => {
  const home = install();
  try {
    const r = run("start", home);
    assert.equal(r.status, 3);
    assert.match(r.stderr, /TELEGRAM_BOT_TOKEN is empty/);
    assert.equal(existsSync(join(home, "gateway.pid")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
