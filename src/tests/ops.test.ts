import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, before, describe, it } from "node:test";
import { acquireInstanceLock } from "../runtime/instance-lock.js";

const execFileAsync = promisify(execFile);

describe("Gemini Workspace Lite v1.0.0 ops utilities", () => {
  let tmpDir = "";

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gw-lite-ops-"));
  });

  after(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("cleans stale instance lock from dead PID and blocks live duplicate PID", () => {
    // Write a stale lock pointing to a non-existent PID
    const lockFile = join(tmpDir, ".lite.lock");
    writeFileSync(
      lockFile,
      JSON.stringify({ pid: 999999, consolePort: 17890, mcpPort: 7676, startedAt: new Date().toISOString() }),
      "utf8",
    );

    const first = acquireInstanceLock(tmpDir, { consolePort: 17890, mcpPort: 7676 });
    assert.equal(first.acquired, true, "Should reclaim stale lock from dead PID");

    // Simulate another live PID (use parent PID if available, else test lock file content)
    if (process.ppid && process.ppid !== process.pid) {
      writeFileSync(
        lockFile,
        JSON.stringify({ pid: process.ppid, consolePort: 17890, mcpPort: 7676, startedAt: new Date().toISOString() }),
        "utf8",
      );
      const dup = acquireInstanceLock(tmpDir, { consolePort: 17891, mcpPort: 7678 });
      assert.equal(dup.acquired, false, "Should reject duplicate instance when PID is alive");
      if (!dup.acquired) {
        assert.equal(dup.existing.pid, process.ppid);
      }
      // Restore our own PID so release() cleans it up safely
      writeFileSync(
        lockFile,
        JSON.stringify({ pid: process.pid, consolePort: 17890, mcpPort: 7676, startedAt: new Date().toISOString() }),
        "utf8",
      );
    }

    if (first.acquired) first.release();
  });

  it("setup-tunnel-slots.mjs --dry-run previews ws6-ws10 safely without modifying file", async () => {
    const fakeYaml = [
      "tunnel: 00000000-0000-0000-0000-000000000000",
      "credentials-file: C:\\fake\\secret-tunnel.json",
      "ingress:",
      "  - hostname: ws5.example.com",
      "    service: http://127.0.0.1:7676",
      "  - service: http_status:404",
      "",
    ].join("\n");
    const yamlPath = join(tmpDir, "fake-gemini.yml");
    writeFileSync(yamlPath, fakeYaml, "utf8");

    const scriptPath = join(process.cwd(), "scripts", "setup-tunnel-slots.mjs");
    const { stdout } = await execFileAsync(process.execPath, [scriptPath, "--config", yamlPath, "--dry-run"], {
      windowsHide: true,
    });
    assert.ok(stdout.includes("ws6.example.com"));
    assert.ok(stdout.includes("ws10.example.com"));
    assert.ok(!stdout.includes("secret-tunnel.json"), "Must never leak credentials-file path");
    assert.equal(readFileSync(yamlPath, "utf8"), fakeYaml, "--dry-run must not modify YAML");
  });
});
