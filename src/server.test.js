/**
 * Integration tests for the Local Coding Bridge server.
 *
 * Spawns the real server on port 4318 with an isolated temp SQLite DB,
 * exercises the full HTTP API, and verifies file-system side effects.
 *
 * Run with:  node --test src/server.test.js
 *       or:  npm test
 */
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

const PORT = 4318;
const BASE = `http://127.0.0.1:${PORT}`;

// ── shared state ──────────────────────────────────────────────────────────────
let token = "";
let projectId = "";
let tmpProject = "";
let serverProcess;
let testDataDir = "";

// ── helpers ───────────────────────────────────────────────────────────────────

async function api(path, options = {}) {
  const res = await fetch(`${BASE}/api${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "Authorization": `Bearer ${token}` } : {}),
      ...(options.headers ?? {})
    }
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

function resetHello(content = "Hello, world!\nLine 2\nLine 3\n") {
  writeFileSync(join(tmpProject, "hello.txt"), content);
}

// ── lifecycle ─────────────────────────────────────────────────────────────────

before(async () => {
  // Isolated temp dirs so tests never touch data/bridge.sqlite
  testDataDir = mkdtempSync(join(tmpdir(), "lcb-test-data-"));
  tmpProject = mkdtempSync(join(tmpdir(), "lcb-test-project-"));

  resetHello();

  // Spawn the real server on the test port with the isolated data directory.
  serverProcess = spawn("node", [join(ROOT, "src/server.js")], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: testDataDir, REPEAT_FIRST_PROMPT_FEATURE: "false" },
    stdio: ["ignore", "pipe", "pipe"],
    cwd: ROOT
  });

  // Capture stderr for debugging if a test fails.
  serverProcess.stderr.on("data", chunk => {
    // Only log when running with --test-reporter=spec or similar verbose mode.
    if (process.env.LCB_TEST_VERBOSE) process.stderr.write(chunk);
  });

  // Wait until the server logs its "running at" line.
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(
      () => reject(new Error("Server did not start within 10 s")),
      10_000
    );
    serverProcess.stdout.on("data", chunk => {
      if (process.env.LCB_TEST_VERBOSE) process.stdout.write(chunk);
      if (String(chunk).includes("running at")) {
        clearTimeout(deadline);
        resolve();
      }
    });
    serverProcess.on("error", err => { clearTimeout(deadline); reject(err); });
    serverProcess.on("close", code => {
      clearTimeout(deadline);
      reject(new Error(`Server exited early with code ${code}`));
    });
  });

  // Fetch the local bootstrap token (same mechanism the dashboard uses).
  const boot = await fetch(`${BASE}/api/bootstrap`).then(r => r.json());
  token = boot.token;
});

after(() => {
  serverProcess?.kill("SIGTERM");
  // Give the server a moment to flush WAL before we delete the DB dir.
  rmSync(testDataDir, { recursive: true, force: true });
  rmSync(tmpProject, { recursive: true, force: true });
});

// ── test suites ───────────────────────────────────────────────────────────────

describe("Auth", () => {
  test("GET /api/health requires no token", async () => {
    const res = await fetch(`${BASE}/api/health`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
  });

  test("missing Authorization header → 401", async () => {
    const res = await fetch(`${BASE}/api/projects`, {
      headers: { "Content-Type": "application/json" }
    });
    assert.equal(res.status, 401);
  });

  test("wrong token → 401", async () => {
    const res = await fetch(`${BASE}/api/projects`, {
      headers: { "Authorization": "Bearer wrong-token-definitely" }
    });
    assert.equal(res.status, 401);
  });
});

describe("Projects", () => {
  test("registers a new project", async () => {
    const { status, body } = await api("/projects", {
      method: "POST",
      body: JSON.stringify({ name: "Test Project", rootPath: tmpProject })
    });
    assert.equal(status, 201, JSON.stringify(body));
    assert.ok(body.project?.id, "response should include project.id");
    assert.equal(body.project.rootPath, tmpProject);
    projectId = body.project.id;
  });

  test("rejects a duplicate rootPath", async () => {
    const { status, body } = await api("/projects", {
      method: "POST",
      body: JSON.stringify({ rootPath: tmpProject })
    });
    assert.equal(status, 400, JSON.stringify(body));
  });

  test("rejects a non-absolute path", async () => {
    const { status } = await api("/projects", {
      method: "POST",
      body: JSON.stringify({ rootPath: "relative/path" })
    });
    assert.equal(status, 400);
  });

  test("lists the registered project", async () => {
    const { body } = await api("/projects");
    assert.ok(Array.isArray(body.projects));
    assert.ok(body.projects.some(p => p.id === projectId));
  });
});

describe("File tree", () => {
  test("returns hello.txt in the tree", async () => {
    const { body } = await api(`/projects/${projectId}/tree`);
    assert.ok(body.entries.some(e => e.path === "hello.txt" && e.type === "file"));
  });

  test("rejects path traversal (..)", async () => {
    const { status } = await api(`/projects/${projectId}/tree?path=../etc`);
    assert.equal(status, 400);
  });

  test("accepts valid sub-path", async () => {
    const { status, body } = await api(`/projects/${projectId}/tree?path=.`);
    assert.equal(status, 200, JSON.stringify(body));
  });
});

describe("File read", () => {
  test("reads hello.txt", async () => {
    resetHello();
    const { status, body } = await api(`/projects/${projectId}/read`, {
      method: "POST",
      body: JSON.stringify({ path: "hello.txt" })
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.ok(body.content.includes("Hello, world!"));
  });

  test("blocks reading .env files", async () => {
    writeFileSync(join(tmpProject, ".env"), "SECRET=abc");
    const { status } = await api(`/projects/${projectId}/read`, {
      method: "POST",
      body: JSON.stringify({ path: ".env" })
    });
    assert.equal(status, 400);
  });

  test("blocks reading .env through a harmless-looking symlink", async () => {
    writeFileSync(join(tmpProject, ".env"), "SECRET=abc");
    symlinkSync(".env", join(tmpProject, "innocent.txt"));

    const { status, body } = await api(`/projects/${projectId}/read`, {
      method: "POST",
      body: JSON.stringify({ path: "innocent.txt" })
    });

    assert.equal(status, 400, JSON.stringify(body));
    assert.match(body.error, /sensitive|protected/i);
    assert.equal(body.content, undefined, "the response must not expose file contents");
  });

  test("blocks path traversal on read", async () => {
    const { status } = await api(`/projects/${projectId}/read`, {
      method: "POST",
      body: JSON.stringify({ path: "../etc/passwd" })
    });
    assert.equal(status, 400);
  });

  test("rejects reading a non-existent file", async () => {
    const { status } = await api(`/projects/${projectId}/read`, {
      method: "POST",
      body: JSON.stringify({ path: "does-not-exist.txt" })
    });
    assert.equal(status, 400);
  });
});

describe("Search files", () => {
  test("finds matching lines across files", async () => {
    const { status, body } = await api(`/projects/${projectId}/search`, {
      method: "POST",
      body: JSON.stringify({ query: "Hello" })
    });
    assert.equal(status, 200);
    assert.ok(body.matches.length > 0);
    assert.ok(body.matches.some(m => m.path === "hello.txt" && m.content.includes("Hello")));
  });

  test("rejects empty query", async () => {
    const { status } = await api(`/projects/${projectId}/search`, {
      method: "POST",
      body: JSON.stringify({ query: "" })
    });
    assert.equal(status, 400);
  });

  test("does not expose sensitive files in search", async () => {
    writeFileSync(join(tmpProject, ".env"), "MY_SECRET_KEY=12345");
    const { status, body } = await api(`/projects/${projectId}/search`, {
      method: "POST",
      body: JSON.stringify({ query: "MY_SECRET_KEY" })
    });
    assert.equal(status, 200);
    assert.equal(body.matches.length, 0);
  });
});

describe("Patch — happy paths", () => {
  test("accepts and queues a correctly-counted patch", async () => {
    resetHello();
    const patch = [
      "--- hello.txt",
      "+++ hello.txt",
      "@@ -1,2 +1,2 @@",
      "-Hello, world!",
      "+Hello, bridge!",
      " Line 2",
    ].join("\n") + "\n";

    const { status, body } = await api(`/projects/${projectId}/operations/patch`, {
      method: "POST",
      body: JSON.stringify({ path: "hello.txt", patch, reason: "correct patch" })
    });
    assert.equal(status, 202, JSON.stringify(body));
    assert.ok(body.operation?.id, "should return an operation id");
    assert.equal(body.operation.status, "pending");
    // File must NOT be changed yet — only queued for approval.
    const disk = readFileSync(join(tmpProject, "hello.txt"), "utf8");
    assert.ok(disk.includes("Hello, world!"), "file must not change before approval");
  });

  test("auto-normalizes and queues a patch with wrong hunk counts", async () => {
    resetHello();
    // Correct: @@ -1,2 +1,2 @@  — AI wrote @@ -1,3 +1,3 @@ (off by one)
    const badCounts = [
      "--- hello.txt",
      "+++ hello.txt",
      "@@ -1,3 +1,3 @@",   // ← deliberately wrong counts
      "-Hello, world!",
      "+Hello, normalized!",
      " Line 2",
    ].join("\n") + "\n";

    const { status, body } = await api(`/projects/${projectId}/operations/patch`, {
      method: "POST",
      body: JSON.stringify({ path: "hello.txt", patch: badCounts, reason: "normalization test" })
    });
    assert.equal(
      status, 202,
      `Expected 202 after hunk normalization, got ${status}: ${JSON.stringify(body)}`
    );
    assert.equal(body.operation.status, "pending");
  });

  test("auto-normalizes a multi-hunk patch with inflated counts", async () => {
    resetHello("alpha\nbeta\ngamma\ndelta\nepsilon\n");
    const bad = [
      "--- hello.txt",
      "+++ hello.txt",
      "@@ -1,99 +1,99 @@",  // first hunk: wrong
      "-alpha",
      "+ALPHA",
      " beta",
      "@@ -4,99 +4,99 @@",  // second hunk: wrong
      " delta",
      "-epsilon",
      "+EPSILON",
    ].join("\n") + "\n";

    const { status, body } = await api(`/projects/${projectId}/operations/patch`, {
      method: "POST",
      body: JSON.stringify({ path: "hello.txt", patch: bad, reason: "multi-hunk normalization" })
    });
    assert.equal(status, 202, JSON.stringify(body));
  });
});

describe("Patch — rejection cases", () => {
  test("rejects a patch whose removed lines don't match the file (422)", async () => {
    resetHello();
    const wrongContent = [
      "--- hello.txt",
      "+++ hello.txt",
      "@@ -1,2 +1,2 @@",
      "-This line does not exist in the file at all",
      "+New line",
      " Line 2",
    ].join("\n") + "\n";

    const { status } = await api(`/projects/${projectId}/operations/patch`, {
      method: "POST",
      body: JSON.stringify({ path: "hello.txt", patch: wrongContent, reason: "rejection test" })
    });
    assert.equal(status, 422);
  });

  test("rejects a patch against a non-existent file (404)", async () => {
    const patch = [
      "--- missing.txt",
      "+++ missing.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n") + "\n";

    const { status } = await api(`/projects/${projectId}/operations/patch`, {
      method: "POST",
      body: JSON.stringify({ path: "missing.txt", patch, reason: "missing file test" })
    });
    assert.equal(status, 404);
  });

  test("rejects an empty patch string (400)", async () => {
    const { status } = await api(`/projects/${projectId}/operations/patch`, {
      method: "POST",
      body: JSON.stringify({ path: "hello.txt", patch: "   ", reason: "empty" })
    });
    assert.equal(status, 400);
  });


  test("rejects an ambiguous patch through the HTTP endpoint (422)", async () => {
    resetHello("repeat\nmiddle\nrepeat\n");

    const patch = [
      "--- hello.txt",
      "+++ hello.txt",
      "@@ -1 +1 @@",
      "-repeat",
      "+replaced",
    ].join("\n") + "\n";

    const { status } = await api(
      `/projects/${projectId}/operations/patch`,
      {
        method: "POST",
        body: JSON.stringify({
          path: "hello.txt",
          patch,
          reason: "ambiguous patch integration test",
        }),
      }
    );

    assert.equal(status, 422);
    assert.equal(
      readFileSync(join(tmpProject, "hello.txt"), "utf8"),
      "repeat\nmiddle\nrepeat\n"
    );
  });

});

describe("Create file", () => {
  test("queues creation of a new file", async () => {
    const { status, body } = await api(`/projects/${projectId}/operations/create-file`, {
      method: "POST",
      body: JSON.stringify({
        path: "brand-new.txt",
        content: "created by test\n",
        reason: "create-file test"
      })
    });
    assert.equal(status, 202, JSON.stringify(body));
    assert.equal(body.operation.status, "pending");
    // Must not exist on disk yet
    assert.equal(existsSync(join(tmpProject, "brand-new.txt")), false);
  });

  test("rejects create-file for an already-existing file (409)", async () => {
    resetHello();
    const { status } = await api(`/projects/${projectId}/operations/create-file`, {
      method: "POST",
      body: JSON.stringify({ path: "hello.txt", content: "conflict\n", reason: "conflict test" })
    });
    assert.equal(status, 409);
  });
});

describe("Approve / Reject", () => {
  test("approved edit is written to disk and status becomes 'completed'", async () => {
    resetHello("before approval\n");

    // Queue the edit
    const { body: q } = await api(`/projects/${projectId}/operations/edit`, {
      method: "POST",
      body: JSON.stringify({
        path: "hello.txt",
        content: "after approval\n",
        reason: "approve integration test"
      })
    });
    const opId = q.operation.id;
    assert.equal(q.operation.status, "pending");

    // Approve it
    const { status: approveStatus, body: approved } = await api(
      `/operations/${opId}/approve`,
      { method: "POST", body: "{}" }
    );
    assert.equal(approveStatus, 200, JSON.stringify(approved));
    assert.equal(approved.operation.status, "completed");

    // Verify the change landed on disk
    const disk = readFileSync(join(tmpProject, "hello.txt"), "utf8");
    assert.equal(disk, "after approval\n");
  });

  test("rejected edit leaves the file unchanged and status becomes 'rejected'", async () => {
    resetHello("should stay\n");

    const { body: q } = await api(`/projects/${projectId}/operations/edit`, {
      method: "POST",
      body: JSON.stringify({
        path: "hello.txt",
        content: "should NOT land\n",
        reason: "reject integration test"
      })
    });
    const opId = q.operation.id;

    await api(`/operations/${opId}/reject`, {
      method: "POST",
      body: JSON.stringify({ reason: "automated test rejection" })
    });

    const { body } = await api(`/operations/${opId}`);
    assert.equal(body.operation.status, "rejected");

    const disk = readFileSync(join(tmpProject, "hello.txt"), "utf8");
    assert.equal(disk, "should stay\n", "file must be unchanged after rejection");
  });

  test("cannot approve an already-rejected operation (409)", async () => {
    resetHello("stable\n");

    const { body: q } = await api(`/projects/${projectId}/operations/edit`, {
      method: "POST",
      body: JSON.stringify({ path: "hello.txt", content: "changed\n", reason: "double-action test" })
    });
    const opId = q.operation.id;

    await api(`/operations/${opId}/reject`, { method: "POST", body: "{}" });

    const { status } = await api(`/operations/${opId}/approve`, { method: "POST", body: "{}" });
    assert.equal(status, 409);
  });

  test("optimistic locking: rejects approve when file changed since proposal", async () => {
    resetHello("original\n");

    const { body: q } = await api(`/projects/${projectId}/operations/edit`, {
      method: "POST",
      body: JSON.stringify({ path: "hello.txt", content: "proposed\n", reason: "stale test" })
    });
    const opId = q.operation.id;

    // Simulate another agent or user changing the file between proposal and approval
    writeFileSync(join(tmpProject, "hello.txt"), "changed by someone else\n");

    const { status, body: approveBody } = await api(
      `/operations/${opId}/approve`,
      { method: "POST", body: "{}" }
    );
    assert.equal(status, 409, JSON.stringify(approveBody));

    // File must still hold the "someone else" content — not the proposed content
    const disk = readFileSync(join(tmpProject, "hello.txt"), "utf8");
    assert.equal(disk, "changed by someone else\n");
  });

  test("approved patch edit lands correct content on disk", async () => {
    resetHello("Hello, world!\nLine 2\nLine 3\n");

    const patch = [
      "--- hello.txt",
      "+++ hello.txt",
      "@@ -1,2 +1,2 @@",
      "-Hello, world!",
      "+Hello, patched!",
      " Line 2",
    ].join("\n") + "\n";

    // Queue via patch endpoint
    const { body: patchBody } = await api(`/projects/${projectId}/operations/patch`, {
      method: "POST",
      body: JSON.stringify({ path: "hello.txt", patch, reason: "patch→approve test" })
    });
    const opId = patchBody.operation.id;

    // Approve
    await api(`/operations/${opId}/approve`, { method: "POST", body: "{}" });

    const disk = readFileSync(join(tmpProject, "hello.txt"), "utf8");
    assert.ok(disk.includes("Hello, patched!"), `Expected patched content, got:\n${disk}`);
    assert.ok(!disk.includes("Hello, world!"));
  });


  test("optimistic locking: rejects a patch if file changes after proposal", async () => {
    resetHello("original line\nkeep this line\n");

    const patch = [
      "--- hello.txt",
      "+++ hello.txt",
      "@@ -1,2 +1,2 @@",
      "-original line",
      "+proposed line",
      " keep this line",
    ].join("\n") + "\n";

    const { status: queueStatus, body: queued } = await api(
      `/projects/${projectId}/operations/patch`,
      {
        method: "POST",
        body: JSON.stringify({
          path: "hello.txt",
          patch,
          reason: "stale patch integration test",
        }),
      }
    );

    assert.equal(queueStatus, 202, JSON.stringify(queued));
    const opId = queued.operation.id;

    // Simulate a concurrent change after proposal but before approval.
    writeFileSync(
      join(tmpProject, "hello.txt"),
      "changed externally\nkeep this line\n"
    );

    const { status: approveStatus } = await api(
      `/operations/${opId}/approve`,
      { method: "POST", body: "{}" }
    );

    assert.equal(approveStatus, 409);
    assert.equal(
      readFileSync(join(tmpProject, "hello.txt"), "utf8"),
      "changed externally\nkeep this line\n"
    );
  });

});

describe("Operations list", () => {
  test("GET /api/operations returns an array", async () => {
    const { status, body } = await api("/operations");
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.operations));
  });

  test("filter by status=pending", async () => {
    const { body } = await api("/operations?status=pending");
    assert.ok(body.operations.every(op => op.status === "pending"));
  });
});

describe("AI Provider Gateway (/v1)", () => {
  test("GET /v1/models returns model list without auth", async () => {
    const res = await fetch(`${BASE}/v1/models`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.object, "list");
    assert.ok(body.data.some(m => m.id.includes("claude")));
    assert.ok(body.data.some(m => m.id.includes("deepseek")));
  });

  test("POST /v1/messages returns 503 when no browser is connected", async () => {
    const res = await fetch(`${BASE}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-3-5-sonnet-20241022",
        messages: [{ role: "user", content: "Hello" }]
      })
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.ok(body.error.message.includes("No connected browser tab"));
  });

  test("POST /v1/messages streams response when browser tab is connected", async () => {
    const WebSocket = (await import("ws")).default;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);

    await new Promise((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("error", reject);
    });

    // Handle prompt from server and simulate streaming chunks
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        ws.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "Hello " }));
        ws.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "world!" }));
        ws.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    const res = await fetch(`${BASE}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-3-5-sonnet-20241022",
        stream: true,
        messages: [{ role: "user", content: "Say hello" }]
      })
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }

    assert.ok(text.includes("event: message_start"));
    assert.ok(text.includes("event: content_block_delta"));
    assert.ok(text.includes("Hello "));
    assert.ok(text.includes("world!"));
    assert.ok(text.includes("event: message_stop"));

    ws.close();
  });

  test("POST /v1/messages deduplicates cumulative snapshots without repeating text", async () => {
    const WebSocket = (await import("ws")).default;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);

    await new Promise((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("error", reject);
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        ws.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "Sure. I will list files" }));
        // Cumulative snapshot extending previous text
        ws.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "Sure. I will list files in dynamic-planner." }));
        // Stale/duplicate snapshot
        ws.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "Sure. I will list files in dynamic-planner." }));
        ws.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    const res = await fetch(`${BASE}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-3-5-sonnet-20241022",
        stream: true,
        messages: [{ role: "user", content: "List files" }]
      })
    });

    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }

    // Must not contain duplicate "Sure. I will list filesSure."
    assert.ok(!text.includes("filesSure"));
    assert.ok(text.includes("Sure. I will list files"));
    assert.ok(text.includes(" in dynamic-planner."));

    ws.close();
  });

  test("POST /v1/messages streams tool call with Anthropic tool_use events", async () => {
    const WebSocket = (await import("ws")).default;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);

    await new Promise((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("error", reject);
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        ws.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "I will check status.\n<tool" }));
        ws.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: '_call>\n{"name": "Bash", "input": {"command": "git status"}}\n</tool_call>' }));
        ws.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    const res = await fetch(`${BASE}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: true,
        tools: [
          {
            name: "Bash",
            description: "Run a bash command",
            input_schema: {
              type: "object",
              properties: { command: { type: "string" } },
              required: ["command"]
            }
          }
        ],
        messages: [{ role: "user", content: "Check git status" }]
      })
    });

    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }

    assert.ok(text.includes('"type":"text_delta","text":"I will check status.\\n"'));
    assert.ok(!text.includes('"type":"text_delta","text":"<tool_call>"'));
    assert.ok(text.includes('"type":"tool_use"'));
    assert.ok(text.includes('"name":"Bash"'));
    assert.ok(text.includes('"type":"input_json_delta"'));
    assert.ok(text.includes('"stop_reason":"tool_use"'));
    assert.ok(text.includes("event: message_stop"));

    ws.close();
  });

  test("POST /v1/messages returns tool_use in non-streaming mode", async () => {
    const WebSocket = (await import("ws")).default;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);

    await new Promise((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("error", reject);
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        ws.send(JSON.stringify({
          type: "STREAM_CHUNK",
          id: msg.id,
          text: 'Checking files...\n<tool_call>\n{"name": "Bash", "input": {"command": "ls"}}\n</tool_call>'
        }));
        ws.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    const res = await fetch(`${BASE}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: false,
        tools: [{ name: "Bash", description: "Execute command" }],
        messages: [{ role: "user", content: "List files" }]
      })
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.stop_reason, "tool_use");
    assert.ok(Array.isArray(body.content));
    assert.equal(body.content[0].type, "text");
    assert.equal(body.content[0].text, "Checking files...");
    assert.equal(body.content[1].type, "tool_use");
    assert.equal(body.content[1].name, "Bash");
    assert.deepEqual(body.content[1].input, { command: "ls" });

    ws.close();
  });

  test("POST /v1/messages forwards tool_result in follow-up turn prompt", async () => {
    const WebSocket = (await import("ws")).default;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);

    await new Promise((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("error", reject);
    });

    let receivedPrompt = "";
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        receivedPrompt = msg.prompt;
        ws.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "All clean!" }));
        ws.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    const res = await fetch(`${BASE}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: false,
        tools: [{ name: "Bash", description: "Execute command" }],
        messages: [
          { role: "user", content: "Check git status" },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Checking status" },
              { type: "tool_use", id: "toolu_abc", name: "Bash", input: { command: "git status" } }
            ]
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_abc", content: "nothing to commit, working tree clean", is_error: false }
            ]
          }
        ]
      })
    });

    assert.equal(res.status, 200);
    assert.ok(receivedPrompt.includes("[Tool Result]:"));
    assert.ok(receivedPrompt.includes("nothing to commit, working tree clean"));
    assert.ok(receivedPrompt.includes("<tool_call>"));

    ws.close();
  });

  test("POST /v1/messages shields truncation when browser emits broken <tool_call>", async () => {
    const WebSocket = (await import("ws")).default;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);

    await new Promise((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("error", reject);
    });

    ws.send(JSON.stringify({
      type: "CLIENT_HELLO",
      version: "0.3.0",
      provider: "claude",
      url: "https://claude.ai/chat/abc",
      title: "Claude"
    }));

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        // Simulate browser truncating mid-JSON inside <tool_call>
        ws.send(JSON.stringify({
          type: "STREAM_CHUNK",
          id: msg.id,
          text: '<tool_call>\n{"name":"Edit","input":{"file_path":"/home/user/workspace/app/TODO.md'
        }));
        ws.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    const res = await fetch(`${BASE}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: true,
        tools: [{ name: "Edit", description: "Edit file" }],
        messages: [{ role: "user", content: "Update TODO.md" }]
      })
    });

    assert.equal(res.status, 200);
    const text = await res.text();
    // Raw broken XML tag must NEVER be leaked to the terminal!
    assert.ok(!text.includes("<tool_call>"));
    assert.ok(!text.includes("TODO.md"));
    assert.ok(text.includes("truncated prematurely"));

    ws.close();
  });

  test("POST /v1/messages routes to matched provider tab or active tab", async () => {
    const WebSocket = (await import("ws")).default;

    // Connect tab 1: chatgpt
    const wsGpt = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);
    await new Promise(r => wsGpt.on("open", r));
    wsGpt.send(JSON.stringify({ type: "CLIENT_HELLO", version: "0.3.0", provider: "chatgpt", url: "https://chatgpt.com" }));

    // Connect tab 2: claude
    const wsClaude = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);
    await new Promise(r => wsClaude.on("open", r));
    wsClaude.send(JSON.stringify({ type: "CLIENT_HELLO", version: "0.3.0", provider: "claude", url: "https://claude.ai" }));

    let routedToClaude = false;
    let routedToGpt = false;

    wsClaude.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        routedToClaude = true;
        wsClaude.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "Hello from Claude" }));
        wsClaude.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    wsGpt.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        routedToGpt = true;
        wsGpt.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "Hello from ChatGPT" }));
        wsGpt.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    // Request specifying claude model
    const res = await fetch(`${BASE}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: false,
        messages: [{ role: "user", content: "Hi" }]
      })
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.content[0].text, "Hello from Claude");
    assert.equal(routedToClaude, true);
    assert.equal(routedToGpt, false);

    wsGpt.close();
    wsClaude.close();
  });

  test("POST /v1/messages routes to gemini tab when model is google/gemma or gemini", async () => {
    const WebSocket = (await import("ws")).default;

    // Connect tab 1: chatgpt
    const wsGpt = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);
    await new Promise(r => wsGpt.on("open", r));
    wsGpt.send(JSON.stringify({ type: "CLIENT_HELLO", version: "0.3.0", provider: "chatgpt", url: "https://chatgpt.com" }));

    // Connect tab 2: gemini
    const wsGemini = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);
    await new Promise(r => wsGemini.on("open", r));
    wsGemini.send(JSON.stringify({ type: "CLIENT_HELLO", version: "0.3.0", provider: "gemini", url: "https://gemini.google.com" }));

    let routedToGemini = false;
    let routedToGpt = false;

    wsGemini.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        routedToGemini = true;
        wsGemini.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "Hello from Gemini" }));
        wsGemini.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    wsGpt.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        routedToGpt = true;
        wsGpt.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "Hello from ChatGPT" }));
        wsGpt.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    // Request specifying google/gemma model
    const res = await fetch(`${BASE}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "google/gemma-4-31b-it:free",
        stream: false,
        messages: [{ role: "user", content: "Hi" }]
      })
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.content[0].text, "Hello from Gemini");
    assert.equal(routedToGemini, true);
    assert.equal(routedToGpt, false);

    wsGpt.close();
    wsGemini.close();
  });

  test("POST /v1/messages routes to deepseek tab when model is deepseek-chat or deepseek-r1", async () => {
    const WebSocket = (await import("ws")).default;

    // Connect tab 1: chatgpt
    const wsGpt = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);
    await new Promise(r => wsGpt.on("open", r));
    wsGpt.send(JSON.stringify({ type: "CLIENT_HELLO", version: "0.3.0", provider: "chatgpt", url: "https://chatgpt.com" }));

    // Connect tab 2: deepseek
    const wsDeepSeek = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);
    await new Promise(r => wsDeepSeek.on("open", r));
    wsDeepSeek.send(JSON.stringify({ type: "CLIENT_HELLO", version: "0.3.0", provider: "deepseek", url: "https://chat.deepseek.com" }));

    let routedToDeepSeek = false;
    let routedToGpt = false;

    wsDeepSeek.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        routedToDeepSeek = true;
        wsDeepSeek.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "Hello from DeepSeek" }));
        wsDeepSeek.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    wsGpt.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        routedToGpt = true;
        wsGpt.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "Hello from ChatGPT" }));
        wsGpt.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    // Request specifying deepseek-chat model
    const res = await fetch(`${BASE}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-chat",
        stream: false,
        messages: [{ role: "user", content: "Hi" }]
      })
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.content[0].text, "Hello from DeepSeek");
    assert.equal(routedToDeepSeek, true);
    assert.equal(routedToGpt, false);

    wsGpt.close();
    wsDeepSeek.close();
  });

  test("POST /v1/session/reset clears session state", async () => {
    const res = await fetch(`${BASE}/v1/session/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.message, "Session reset");
  });

  test("POST /v1/messages omits full tools schemas on follow-up turns in same session", async () => {
    const WebSocket = (await import("ws")).default;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/bridge`);
    await new Promise(r => ws.on("open", r));

    const sessionId = "test-session-isolation-uuid";
    const prompts = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "GENERATE_PROMPT") {
        prompts.push(msg.prompt);
        ws.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "Ok" }));
        ws.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
      }
    });

    // 1. First turn of session
    const res1 = await fetch(`${BASE}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-claude-code-session-id": sessionId
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: false,
        tools: [{ name: "Bash", description: "Run bash" }],
        messages: [{ role: "user", content: "Initial prompt in session" }]
      })
    });
    assert.equal(res1.status, 200);

    // 2. Second turn (single-turn subagent query in same session)
    const res2 = await fetch(`${BASE}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-claude-code-session-id": sessionId
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: false,
        tools: [{ name: "Bash", description: "Run bash" }],
        messages: [{ role: "user", content: "Subagent query in same session" }]
      })
    });
    assert.equal(res2.status, 200);

    assert.equal(prompts.length, 2);
    // First prompt must have full tools schema
    assert.ok(prompts[0].includes("# Local Coding Bridge — CLI Assistant Instructions"));
    assert.ok(prompts[0].includes("## Available Local Tools:"));

    // Second prompt in same session must NEVER repeat the full schema
    assert.ok(!prompts[1].includes("# Local Coding Bridge — CLI Assistant Instructions"));
    assert.ok(!prompts[1].includes("## Available Local Tools:"));
    assert.ok(prompts[1].includes("Subagent query in same session"));
    assert.ok(prompts[1].includes("[Local Coding Bridge Reminder:"));

    ws.close();
  });

  test("POST /v1/messages fast-paths conversation compaction without browser connection", async () => {
    const compactPrompt =
      "Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions.\n" +
      "Before providing your final summary, wrap your analysis in <analysis> tags.\n" +
      "In your analysis process:\n1. Chronologically analyze each message...\n" +
      "Your summary should include the following sections:\n1. **Primary Request and Intent:**\n2. **Key Technical Concepts:**\n3. **Files and Code Sections:**\n4. **Problem Solving:**\n5. **Pending Tasks:**\n6. **Current Work:**";

    const res = await fetch(`http://127.0.0.1:${PORT}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: false,
        messages: [
          { role: "user", content: "Implement feature X in src/server.js" },
          { role: "assistant", content: "Done" },
          { role: "user", content: compactPrompt }
        ]
      })
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.stop_reason, "end_turn");
    const text = body.content[0].text;
    assert.ok(text.includes("<analysis>"));
    assert.ok(text.includes("## 1. Primary Request and Intent"));
    assert.ok(text.includes("Implement feature X in src/server.js"));
    assert.ok(text.includes("## 3. Files and Code Sections"));
    assert.ok(text.includes("src/server.js"));
    assert.ok(text.includes("## 6. Current Work"));
  });

  test("REPEAT_FIRST_PROMPT_FEATURE=true preserves legacy behavior of repeating full schema", async () => {
    const legacyPort = 4319;
    const legacyBase = `http://127.0.0.1:${legacyPort}`;
    const legacyDataDir = mkdtempSync(join(tmpdir(), "lcb-legacy-test-data-"));

    const legacyProc = spawn("node", [join(ROOT, "src/server.js")], {
      env: { ...process.env, PORT: String(legacyPort), DATA_DIR: legacyDataDir, REPEAT_FIRST_PROMPT_FEATURE: "true" },
      stdio: ["ignore", "pipe", "pipe"],
      cwd: ROOT
    });

    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Legacy server spawn timed out")), 5000);
        legacyProc.stdout.on("data", chunk => {
          if (chunk.toString().includes("Local Coding Bridge running at")) {
            clearTimeout(timeout);
            resolve();
          }
        });
        legacyProc.on("error", reject);
      });

      const WebSocket = (await import("ws")).default;
      const ws = new WebSocket(`ws://127.0.0.1:${legacyPort}/ws/bridge`);
      await new Promise(r => ws.on("open", r));

      const legacyPrompts = [];
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "GENERATE_PROMPT") {
          legacyPrompts.push(msg.prompt);
          ws.send(JSON.stringify({ type: "STREAM_CHUNK", id: msg.id, text: "Ok" }));
          ws.send(JSON.stringify({ type: "STREAM_DONE", id: msg.id }));
        }
      });

      const res = await fetch(`${legacyBase}/v1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          stream: false,
          tools: [{ name: "Bash", description: "Run bash" }],
          messages: [{ role: "user", content: "Repeat prompt check" }]
        })
      });
      assert.equal(res.status, 200);
      assert.equal(legacyPrompts.length, 1);
      assert.ok(legacyPrompts[0].includes("# Local Coding Bridge — CLI Assistant Instructions"));
      assert.ok(legacyPrompts[0].includes("## Available Local Tools:"));

      ws.close();
    } finally {
      legacyProc.kill("SIGTERM");
      rmSync(legacyDataDir, { recursive: true, force: true });
    }
  });
});

