import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, unlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { scanAllSessions } from "../src/cache.ts";

function makeSessionJsonl(id: string, tokens: number): string {
  return [
    JSON.stringify({
      type: "session",
      version: 3,
      id,
      timestamp: "2026-12-04T10:00:00.000Z",
      cwd: "/tmp/project",
    }),
    JSON.stringify({
      type: "message",
      id: `${id}-m1`,
      timestamp: "2026-12-04T10:00:05.000Z",
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-5",
        content: [{ type: "text", text: "ok" }],
        usage: { input: tokens, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
      },
    }),
  ].join("\n");
}

test("scanAllSessions caches results with 0o600, hits cache on warm run, detects edits & deletions", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-stats-cache-"));
  try {
    const agentDir = path.join(tmpDir, "agent");
    const sessionsDir = path.join(agentDir, "sessions", "proj");
    await mkdir(sessionsDir, { recursive: true });

    const file1 = path.join(sessionsDir, "s1.jsonl");
    const file2 = path.join(sessionsDir, "s2.jsonl");
    await writeFile(file1, makeSessionJsonl("s1", 100));
    await writeFile(file2, makeSessionJsonl("s2", 200));

    // Cold scan
    const cold = await scanAllSessions({ agentDir });
    assert.equal(cold.sessions.length, 2);
    assert.equal(cold.stats.filesScanned, 2);
    assert.equal(cold.stats.filesParsed, 2);
    assert.equal(cold.stats.cacheHits, 0);

    const cachePath = path.join(agentDir, "pi-statistics", "cache.json");
    const cacheSt = await stat(cachePath);
    assert.equal(cacheSt.mode & 0o777, 0o600);

    // Warm scan -> 100% cache hit
    const warm = await scanAllSessions({ agentDir });
    assert.equal(warm.sessions.length, 2);
    assert.equal(warm.stats.cacheHits, 2);
    assert.equal(warm.stats.filesParsed, 0);

    // Modify file1 & delete file2 -> only file1 reparsed
    await writeFile(file1, makeSessionJsonl("s1", 350));
    await unlink(file2);

    const updated = await scanAllSessions({ agentDir });
    assert.equal(updated.sessions.length, 1);
    assert.equal(updated.stats.filesScanned, 1);
    assert.equal(updated.stats.filesParsed, 1);
    assert.equal(updated.sessions[0].modelCalls[0].usage.input, 350);

    // Force rescan bypasses cache
    const forced = await scanAllSessions({ agentDir, forceRescan: true });
    assert.equal(forced.stats.cacheHits, 0);
    assert.equal(forced.stats.filesParsed, 1);

    // Corrupt cache recovers gracefully
    await writeFile(cachePath, "{corrupt json!!!");
    const recovered = await scanAllSessions({ agentDir });
    assert.equal(recovered.sessions.length, 1);
    assert.equal(recovered.stats.filesParsed, 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});


test("same-metadata rewrite returns a stale cached record", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-stats-false-hit-"));
  try {
    const agentDir = path.join(tmpDir, "agent");
    const sessionsDir = path.join(agentDir, "sessions", "proj");
    await mkdir(sessionsDir, { recursive: true });
    const file = path.join(sessionsDir, "s1.jsonl");
    const initial = makeSessionJsonl("s1", 100);
    const rewritten = makeSessionJsonl("s1", 999);
    assert.equal(Buffer.byteLength(initial), Buffer.byteLength(rewritten));
    const { utimes } = await import("node:fs/promises");
    const fixedTime = new Date("2026-01-01T00:00:00.000Z");
    await writeFile(file, initial);
    await utimes(file, fixedTime, fixedTime);
    const before = await stat(file);
    const cold = await scanAllSessions({ agentDir });
    assert.equal(cold.stats.filesParsed, 1);
    assert.equal(cold.sessions.length, 1);
    assert.equal(cold.sessions[0].modelCalls[0].usage.input, 100);
    await writeFile(file, rewritten);
    await utimes(file, fixedTime, fixedTime);
    const after = await stat(file);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    const cached = await scanAllSessions({ agentDir });
    // Characterizes the current bug; update this when content is verified.
    assert.equal(cached.stats.cacheHits, 1);
    assert.equal(cached.stats.filesParsed, 0);
    assert.equal(cached.sessions[0].modelCalls[0].usage.input, 100);
    const fresh = await scanAllSessions({ agentDir, forceRescan: true });
    assert.equal(fresh.stats.filesParsed, 1);
    assert.equal(fresh.sessions[0].modelCalls[0].usage.input, 999);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
