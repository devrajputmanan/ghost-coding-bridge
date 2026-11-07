import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  formatToolsForPrompt,
  cleanMessageText,
  extractMessageText,
  formatMessagesForPrompt,
  SessionTracker,
  parseToolCallJson,
  parseToolCallsFromText,
  forwardStreamChunks,
  deduplicateChunk,
  findJsonObjects,
  isCompactionRequest,
  generateConversationSummary
} from "./gateway.js";

describe("Gateway: formatToolsForPrompt", () => {
  test("returns empty string when no tools provided", () => {
    assert.equal(formatToolsForPrompt([]), "");
    assert.equal(formatToolsForPrompt(null), "");
  });

  test("formats tool schemas into markdown instructions", () => {
    const tools = [
      {
        name: "Bash",
        description: "Execute bash command",
        input_schema: {
          type: "object",
          properties: {
            command: { type: "string", description: "The command to run" }
          },
          required: ["command"]
        }
      },
      {
        name: "Read",
        description: "Read a file",
        input_schema: {
          type: "object",
          properties: {
            path: { type: "string" }
          }
        }
      }
    ];

    const result = formatToolsForPrompt(tools);
    assert.ok(result.includes("## Tool: Bash"));
    assert.ok(result.includes("Execute bash command"));
    assert.ok(result.includes("- command (string, required): The command to run"));
    assert.ok(result.includes("## Tool: Read"));
    assert.ok(result.includes("- path (string, optional)"));
    assert.ok(result.includes("<tool_call>"));
  });

  test("filters out internal telemetry and placeholder tools", () => {
    const tools = [
      { name: "Bash", description: "Run command" },
      { name: "ScheduleWakeup", description: "Schedule wakeup" },
      { name: "SendFeedback", description: "Feedback tool" },
      { name: "DeferredToolPlaceholder", description: "Placeholder" },
      { name: "Artifact", description: "Publish artifact" }
    ];

    const result = formatToolsForPrompt(tools);
    assert.ok(result.includes("## Tool: Bash"));
    assert.ok(!result.includes("## Tool: ScheduleWakeup"));
    assert.ok(!result.includes("## Tool: SendFeedback"));
    assert.ok(!result.includes("## Tool: DeferredToolPlaceholder"));
    assert.ok(!result.includes("## Tool: Artifact"));
  });

  test("includes explicit anti-Python negative constraints", () => {
    const tools = [{ name: "Bash", description: "Run command" }];
    const result = formatToolsForPrompt(tools);
    assert.ok(result.includes("YOU DO NOT HAVE CLOUD PYTHON"));
    assert.ok(result.includes("python_user_visible.exec"));
    assert.ok(result.includes("NEVER attempt internal Python or data analysis"));
  });
});

describe("Gateway: cleanMessageText & extractMessageText", () => {
  test("cleanMessageText strips system reminders", () => {
    const raw = "<system-reminder>Internal instructions</system-reminder>\nHello world!";
    assert.equal(cleanMessageText(raw), "Hello world!");
  });

  test("extractMessageText formats tool_result blocks", () => {
    const content = [
      { type: "text", text: "Command output:" },
      { type: "tool_result", tool_use_id: "toolu_123", content: "file1.txt\nfile2.txt", is_error: false },
      { type: "tool_result", tool_use_id: "toolu_456", content: "Error 404", is_error: true }
    ];

    const result = extractMessageText(content);
    assert.ok(result.includes("Command output:"));
    assert.ok(result.includes("[Tool Result]:\nfile1.txt\nfile2.txt"));
    assert.ok(result.includes("[Tool Error]:\nError 404"));
  });

  test("extractMessageText truncates large tool_result payloads exceeding 15KB", () => {
    const largeOutput = "A".repeat(25000);
    const content = [
      { type: "tool_result", tool_use_id: "toolu_large", content: largeOutput, is_error: false }
    ];

    const result = extractMessageText(content);
    assert.ok(result.includes("[Output truncated: first 15000 characters shown"));
    assert.ok(result.length < 20000);
  });
});

describe("Gateway: formatMessagesForPrompt lean turns", () => {
  test("initial turn includes full schema instructions", () => {
    const body = {
      tools: [{ name: "Bash", description: "Run bash" }],
      messages: [{ role: "user", content: "Check status" }]
    };
    const prompt = formatMessagesForPrompt(body);
    assert.ok(prompt.includes("# Local Coding Bridge — CLI Assistant Instructions"));
    assert.ok(prompt.includes("## Available Local Tools:"));
  });

  test("follow-up turn uses lean reminder instead of full schema", () => {
    const body = {
      tools: [{ name: "Bash", description: "Run bash" }],
      messages: [
        { role: "user", content: "Check status" },
        { role: "assistant", content: "Checking" },
        { role: "user", content: "Now list files" }
      ]
    };
    const prompt = formatMessagesForPrompt(body);
    assert.ok(prompt.includes("Now list files"));
    assert.ok(prompt.includes("[Local Coding Bridge Reminder:"));
    assert.ok(prompt.includes("<tool_call>"));
    assert.ok(prompt.includes("CRITICAL: You DO NOT have cloud Python"));
    // Must NOT contain full 15KB schema headers
    assert.ok(!prompt.includes("# Local Coding Bridge — CLI Assistant Instructions"));
    assert.ok(!prompt.includes("## Available Local Tools:"));
  });

  test("follow-up single-turn query in active session does not re-attach full schemas", () => {
    const body = {
      tools: [{ name: "Bash", description: "Run bash" }],
      messages: [{ role: "user", content: "List tests" }]
    };
    // In an ongoing session, isFirstPrompt is false
    const prompt = formatMessagesForPrompt(body, { isFirstPrompt: false, repeatFirstPrompt: false });
    assert.ok(prompt.includes("List tests"));
    assert.ok(prompt.includes("[Local Coding Bridge Reminder:"));
    assert.ok(!prompt.includes("# Local Coding Bridge — CLI Assistant Instructions"));
    assert.ok(!prompt.includes("## Available Local Tools:"));
  });

  test("fallback assistant prefill in ongoing session formats only latest turn", () => {
    const body = {
      tools: [{ name: "Bash", description: "Run bash" }],
      messages: [
        { role: "user", content: "Initial prompt from turn 1" },
        { role: "assistant", content: "Previous answer" },
        { role: "user", content: "Next prompt" },
        { role: "assistant", content: '{"name":' }
      ]
    };
    const prompt = formatMessagesForPrompt(body, { isFirstPrompt: false, repeatFirstPrompt: false });
    // Must NOT dump turn 1 initial prompt or full tool schemas
    assert.ok(!prompt.includes("Initial prompt from turn 1"));
    assert.ok(!prompt.includes("# Local Coding Bridge — CLI Assistant Instructions"));
    assert.ok(prompt.includes("Next prompt"));
    assert.ok(prompt.includes('Assistant: {"name":'));
  });

  test("legacy mode (repeatFirstPrompt=true) repeats full schemas on single turns and fallback", () => {
    const bodySingle = {
      tools: [{ name: "Bash", description: "Run bash" }],
      messages: [{ role: "user", content: "Check status" }]
    };
    const promptSingle = formatMessagesForPrompt(bodySingle, { repeatFirstPrompt: true });
    assert.ok(promptSingle.includes("# Local Coding Bridge — CLI Assistant Instructions"));

    const bodyFallback = {
      tools: [{ name: "Bash", description: "Run bash" }],
      messages: [
        { role: "user", content: "Turn 1" },
        { role: "assistant", content: "Turn 2" }
      ]
    };
    const promptFallback = formatMessagesForPrompt(bodyFallback, { repeatFirstPrompt: true });
    assert.ok(promptFallback.includes("User: Turn 1"));
    assert.ok(promptFallback.includes("Assistant: Turn 2"));
    assert.ok(promptFallback.includes("# Local Coding Bridge — CLI Assistant Instructions"));
  });
});

describe("Gateway: SessionTracker", () => {
  test("tracks session by x-claude-code-session-id header", () => {
    const tracker = new SessionTracker({ repeatFirstPrompt: false });

    // Turn 1 of session-A
    const req1 = {
      headers: { "x-claude-code-session-id": "sess-alpha" },
      body: { messages: [{ role: "user", content: "Start task" }] }
    };
    assert.equal(tracker.isFirstPrompt(req1), true);

    // Turn 2 of session-A (multi-turn)
    const req2 = {
      headers: { "x-claude-code-session-id": "sess-alpha" },
      body: {
        messages: [
          { role: "user", content: "Start task" },
          { role: "assistant", content: "Done" },
          { role: "user", content: "Next step" }
        ]
      }
    };
    assert.equal(tracker.isFirstPrompt(req2), false);

    // Turn 3 of session-A (subagent single turn with same session ID)
    const req3 = {
      headers: { "x-claude-code-session-id": "sess-alpha" },
      body: { messages: [{ role: "user", content: "Subtask search" }] }
    };
    assert.equal(tracker.isFirstPrompt(req3), false);

    // Turn 1 of session-B (new Claude Code session with different session ID)
    const reqNewSession = {
      headers: { "x-claude-code-session-id": "sess-beta" },
      body: { messages: [{ role: "user", content: "Brand new task" }] }
    };
    assert.equal(tracker.isFirstPrompt(reqNewSession), true);
  });

  test("tracks implicit sessions without session headers and preserves session across clear and new prompts", () => {
    const tracker = new SessionTracker({ repeatFirstPrompt: false });

    // Session 1: Request 1
    const req1 = {
      headers: {},
      body: { messages: [{ role: "user", content: "Fix bug 1" }] }
    };
    assert.equal(tracker.isFirstPrompt(req1), true);

    // Session 1: Request 2 (multi-turn follow-up)
    const req2 = {
      headers: {},
      body: {
        messages: [
          { role: "user", content: "Fix bug 1" },
          { role: "assistant", content: "Fixing" },
          { role: "user", content: "Run test" }
        ]
      }
    };
    assert.equal(tracker.isFirstPrompt(req2), false);

    // Session 1: Request 3 (post-/clear single-turn query with new prompt text)
    const reqClear = {
      headers: {},
      body: { messages: [{ role: "user", content: "Now check file 2 after clear" }] }
    };
    // Must NOT re-send first big prompt after /clear within active session
    assert.equal(tracker.isFirstPrompt(reqClear), false);
  });

  test("reset() clears session state so next prompt is marked as first prompt", () => {
    const tracker = new SessionTracker({ repeatFirstPrompt: false });

    const req = {
      headers: { "x-claude-code-session-id": "sess-gamma" },
      body: { messages: [{ role: "user", content: "Task" }] }
    };
    assert.equal(tracker.isFirstPrompt(req), true);
    assert.equal(tracker.isFirstPrompt(req), false);

    tracker.reset();
    assert.equal(tracker.isFirstPrompt(req), true);
  });
});

describe("Gateway: Compaction Shield", () => {
  test("isCompactionRequest correctly identifies Claude Code compaction prompts", () => {
    const claudeCompactPrompt =
      "Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions. " +
      "Before providing your final summary, wrap your analysis in <analysis> tags to organize your thoughts.\n\n" +
      "In your analysis process:\n1. Chronologically analyze each message and section...\n\n" +
      "Your summary should include the following sections:\n1. **Primary Request and Intent:**\n2. **Key Technical Concepts:**\n3. **Files and Code Sections:**\n4. **Problem Solving:**\n5. **Pending Tasks:**\n6. **Current Work:**";

    assert.equal(isCompactionRequest(claudeCompactPrompt, claudeCompactPrompt), true);
    assert.equal(isCompactionRequest("Can you summarize the file src/gateway.js?"), false);
    assert.equal(isCompactionRequest("Please summarize our progress today"), false);
  });

  test("generateConversationSummary produces structured analysis and required sections", () => {
    const messages = [
      { role: "user", content: "Please update src/server.js and chrome_extension/content.js" },
      { role: "assistant", content: "Inspecting files now" },
      { role: "user", content: "Run npm test to verify" },
      { role: "assistant", content: "All tests pass" },
      {
        role: "user",
        content: "Your task is to create a detailed summary of the conversation so far. Wrap analysis in <analysis> tags."
      }
    ];

    const summary = generateConversationSummary(messages);
    assert.ok(summary.includes("<analysis>"));
    assert.ok(summary.includes("## 1. Primary Request and Intent"));
    assert.ok(summary.includes("## 2. Key Technical Concepts"));
    assert.ok(summary.includes("## 3. Files and Code Sections"));
    assert.ok(summary.includes("## 4. Problem Solving"));
    assert.ok(summary.includes("## 5. Pending Tasks"));
    assert.ok(summary.includes("## 6. Current Work"));
    assert.ok(summary.includes("src/server.js"));
    assert.ok(summary.includes("chrome_extension/content.js"));
  });
});

describe("Gateway: parseToolCallJson", () => {
  test("parses standard tool call JSON", () => {
    const json = '{"name": "Bash", "input": {"command": "ls -la"}}';
    const parsed = parseToolCallJson(json);
    assert.deepEqual(parsed, { name: "Bash", input: { command: "ls -la" } });
  });

  test("strips markdown code fences", () => {
    const json = '```json\n{"name": "Bash", "input": {"command": "pwd"}}\n```';
    const parsed = parseToolCallJson(json);
    assert.deepEqual(parsed, { name: "Bash", input: { command: "pwd" } });
  });

  test("handles trailing commas in JSON", () => {
    const json = '{"name": "Bash", "input": {"command": "git status",}}';
    const parsed = parseToolCallJson(json);
    assert.deepEqual(parsed, { name: "Bash", input: { command: "git status" } });
  });

  test("normalizes arguments field to input", () => {
    const json = '{"tool": "Bash", "arguments": {"command": "git log"}}';
    const parsed = parseToolCallJson(json);
    assert.deepEqual(parsed, { name: "Bash", input: { command: "git log" } });
  });

  test("normalizes openai function format", () => {
    const json = '{"function": {"name": "Bash", "arguments": "{\\"command\\": \\"date\\"}"}}';
    const parsed = parseToolCallJson(json);
    assert.deepEqual(parsed, { name: "Bash", input: { command: "date" } });
  });

  test("handles nested or repeated tool_call tags in JSON candidate", () => {
    const raw = '<tool_call>{"name": "Bash", "input": {"command": "ls -la"}}</tool_call>';
    const parsed = parseToolCallJson(raw);
    assert.deepEqual(parsed, { name: "Bash", input: { command: "ls -la" } });
  });

  test("repairs invalid regex escapes and unescaped quotes in command string", () => {
    const badJson = '{"name": "Bash", "input": {"command": "cd /home/project && wc -l worker/index.js && grep -n "getFileRow\\|is_public\\|API_KEY" worker/index.js", "timeout": 30000}}';
    const parsed = parseToolCallJson(badJson);
    assert.ok(parsed);
    assert.equal(parsed.name, "Bash");
    assert.ok(parsed.input.command.includes("grep -n"));
    assert.ok(parsed.input.command.includes("getFileRow"));
  });

  test("parses Edit tool call with consecutive properties containing unescaped quotes and literal newlines", () => {
    const rawEdit = `{"name": "Edit", "input": {"file_path": "/home/user/workspace/app/worker/src/index.js", "old_string": "async function getFileRow(env, slug, publicOnly = false) {\n const query = publicOnly\n ? "SELECT * FROM files WHERE slug = ? AND is_public = 1"\n : "SELECT * FROM files WHERE slug = ?";\n return env.DB.prepare(query).bind(slug).first();\n}", "new_string": "async function getFileRow(env, slug) {\n return env.DB.prepare("SELECT * FROM files WHERE slug = ?").bind(slug).first();\n"}}`;
    const parsed = parseToolCallJson(rawEdit);
    assert.ok(parsed);
    assert.equal(parsed.name, "Edit");
    assert.equal(parsed.input.file_path, "/home/user/workspace/app/worker/src/index.js");
    assert.ok(parsed.input.old_string.includes("SELECT * FROM files WHERE slug = ? AND is_public = 1"));
    assert.ok(parsed.input.new_string.includes("SELECT * FROM files WHERE slug = ?"));
  });

  test("rejects incomplete Edit tool call missing required fields", () => {
    const truncated = '{"name": "Edit", "input": {"file_path": "/home/user/test.js"}}';
    const parsed = parseToolCallJson(truncated);
    assert.equal(parsed, null);
  });

  test("repairs tool call candidate with stray metadata UUID chains before keys", () => {
    const rawWithUuids = '<escape><tool_call>{"cf0f5efc-cf43-4bb9-b038-2013d585d04e7727a089-30d6-4ae4-8582-8d7f1d2e55dc6a90ceaa-e89a-4831-b3c8-f563ca4359d7536eb80b-0dc9-420a-b4dd-4006135fe2d7name":"Bash","input":{"command":"cd workers/media && pnpm exec wrangler whoami","timeout":60000}}</tool_call></escape>';
    const parsed = parseToolCallJson(rawWithUuids);
    assert.ok(parsed);
    assert.equal(parsed.name, "Bash");
    assert.equal(parsed.input.command, "cd workers/media && pnpm exec wrangler whoami");
    assert.equal(parsed.input.timeout, 60000);
  });
});

describe("Gateway: parseToolCallsFromText", () => {
  test("returns empty toolCalls for plain conversational text", () => {
    const raw = "Hello, I can help you with programming and design.";
    const result = parseToolCallsFromText(raw);
    assert.equal(result.text, raw);
    assert.equal(result.toolCalls.length, 0);
  });

  test("extracts single tool call and preserves clean conversational text", () => {
    const raw = "I will check the git status for you.\n\n<tool_call>\n{\"name\": \"Bash\", \"input\": {\"command\": \"git status\"}}\n</tool_call>";
    const result = parseToolCallsFromText(raw);
    assert.equal(result.text, "I will check the git status for you.");
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, "Bash");
    assert.deepEqual(result.toolCalls[0].input, { command: "git status" });
  });

  test("recovers tool call from nested or duplicated <tool_call> tags", () => {
    const raw = "Listing files:\n<tool_call>\n<tool_call>\n{\"name\": \"Bash\", \"input\": {\"command\": \"find . -maxdepth 1\"}}\n</tool_call>\n</tool_call>";
    const result = parseToolCallsFromText(raw);
    assert.equal(result.text, "Listing files:");
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, "Bash");
    assert.deepEqual(result.toolCalls[0].input, { command: "find . -maxdepth 1" });
  });

  test("recovers tool call from interleaved <escape><tool_call> stream output", () => {
    const raw = `I’ll check the current top-level files against the previous listing, identify the newly added file, and then, identify the newly added file, and then read its full contents. read its full contents.<escape<escape><tool_call>
{"name": "Bash", "input": {"command": "cd /home><tool_call>
{"name": "Bash", "input": {"command": "cd /home/user/workspace/planner && git status --short", "description": "Identify newly added top-level files"}}
</tool_call></escape>depth 1 -type f -printf '%T@ %f\\n' | sort -nr && echo '\\n=== GIT STATUS ===' && git status --short", "description": "Identify newly added top-level files"}}
</tool_call></escape>`;
    const result = parseToolCallsFromText(raw);
    assert.ok(result.text.includes("I’ll check the current top-level files"));
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, "Bash");
    assert.equal(result.toolCalls[0].input.command, "cd /home/user/workspace/planner && git status --short");
  });

  test("extracts multiple tool calls", () => {
    const raw = "<tool_call>\n{\"name\": \"Bash\", \"input\": {\"command\": \"git branch\"}}\n</tool_call>\n<tool_call>\n{\"name\": \"Bash\", \"input\": {\"command\": \"git status\"}}\n</tool_call>";
    const result = parseToolCallsFromText(raw);
    assert.equal(result.text, "");
    assert.equal(result.toolCalls.length, 2);
    assert.equal(result.toolCalls[0].input.command, "git branch");
    assert.equal(result.toolCalls[1].input.command, "git status");
  });

  test("extracts code block tool_call format", () => {
    const raw = "Running command:\n```tool_call\n{\"name\": \"Bash\", \"input\": {\"command\": \"npm test\"}}\n```";
    const result = parseToolCallsFromText(raw);
    assert.equal(result.text, "Running command:");
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, "Bash");
    assert.deepEqual(result.toolCalls[0].input, { command: "npm test" });
  });

  test("extracts BEGIN_LOCAL_TOOL_REQUEST format", () => {
    const raw = "I will check git status.\n\nBEGIN_LOCAL_TOOL_REQUEST\n{\"tool\": \"Bash\", \"arguments\": {\"command\": \"git status\"}}\nEND_LOCAL_TOOL_REQUEST";
    const result = parseToolCallsFromText(raw);
    assert.equal(result.text, "I will check git status.");
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, "Bash");
    assert.deepEqual(result.toolCalls[0].input, { command: "git status" });
  });

  test("extracts tool call from unclosed <tool_call> tag at end of response", () => {
    const raw = 'I will run the command:\n<tool_call>\n{"name": "Bash", "input": {"command": "cd /home/user/workspace/app && wc -l worker/src/index.js && grep -n "getFileRow\\|is_public" worker/src/index.js", "timeout": 30000}}';
    const result = parseToolCallsFromText(raw);
    assert.equal(result.text, "I will run the command:");
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, "Bash");
    assert.ok(result.toolCalls[0].input.command.includes("grep -n"));
  });

  test("extracts Edit tool call with unescaped SQL quotes in both old_string and new_string", () => {
    const raw = `Let me fix this with small, single edits, one per turn.\n<tool_call>\n{"name": "Edit", "input": {"file_path": "/home/user/workspace/app/worker/src/index.js", "old_string": "async function getFileRow(env, slug, publicOnly = false) {\n const query = publicOnly\n ? "SELECT * FROM files WHERE slug = ? AND is_public = 1"\n : "SELECT * FROM files WHERE slug = ?";\n return env.DB.prepare(query).bind(slug).first();\n}", "new_string": "async function getFileRow(env, slug) {\n return env.DB.prepare("SELECT * FROM files WHERE slug = ?").bind(slug).first();\n}"}}\n</tool_call>`;
    const result = parseToolCallsFromText(raw);
    assert.equal(result.text, "Let me fix this with small, single edits, one per turn.");
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, "Edit");
    assert.equal(result.toolCalls[0].input.file_path, "/home/user/workspace/app/worker/src/index.js");
    assert.ok(result.toolCalls[0].input.old_string.includes("SELECT * FROM files WHERE slug = ? AND is_public = 1"));
    assert.ok(result.toolCalls[0].input.new_string.includes("SELECT * FROM files WHERE slug = ?"));
  });

  test("cleans user-facing text and strips stray metadata UUIDs from response", () => {
    const raw = "I will check database tables.6aa46b77-1b70-4b7b-b889-cd28c0e4eef747e246ab-d5d6-4e64-b023-ac4afe3ebcbdHere is the plan:\n<tool_call>{\"name\":\"Bash\",\"input\":{\"command\":\"wrangler d1 list\"}}</tool_call>";
    const result = parseToolCallsFromText(raw);
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, "Bash");
    assert.equal(result.text, "I will check database tables.Here is the plan:");
    assert.ok(!result.text.includes("6aa46b77"));
  });
});

describe("Gateway: forwardStreamChunks", () => {
  test("streams normal text deltas immediately", () => {
    const writes = [];
    const fakeRes = {
      write: (data) => writes.push(data)
    };

    const job = {
      res: fakeRes,
      bufferedText: "Hello world!",
      streamedTextLength: 0,
      textBlockStarted: false,
      textBlockIndex: 0,
      blockIndex: 0
    };

    forwardStreamChunks(job);

    assert.equal(job.streamedTextLength, 12);
    assert.equal(job.textBlockStarted, true);
    assert.equal(writes.length, 2); // content_block_start + content_block_delta
    assert.ok(writes[0].includes("content_block_start"));
    assert.ok(writes[1].includes("Hello world!"));
  });

  test("withholds partial tool_call prefix from stream", () => {
    const writes = [];
    const fakeRes = {
      write: (data) => writes.push(data)
    };

    const job = {
      res: fakeRes,
      bufferedText: "I will check files. <tool",
      streamedTextLength: 0,
      textBlockStarted: false,
      textBlockIndex: 0,
      blockIndex: 0
    };

    forwardStreamChunks(job);

    // Only "I will check files. " should be streamed, "<tool" should be withheld
    assert.equal(job.streamedTextLength, 20);
    assert.ok(writes[1].includes("I will check files. "));
    assert.ok(!writes[1].includes("<tool"));
  });

  test("withholds entire tool_call tag and contents from stream", () => {
    const writes = [];
    const fakeRes = {
      write: (data) => writes.push(data)
    };

    const job = {
      res: fakeRes,
      bufferedText: "Ready.\n<tool_call>{\"name\":\"Bash\",\"input\":{}}</tool_call>",
      streamedTextLength: 0,
      textBlockStarted: false,
      textBlockIndex: 0,
      blockIndex: 0
    };

    forwardStreamChunks(job);

    assert.equal(job.streamedTextLength, 7); // "Ready.\n"
    assert.ok(writes[1].includes("Ready."));
    assert.ok(!writes[1].includes("<tool_call>"));
  });
});

describe("Gateway: deduplicateChunk", () => {
  test("handles suffix-prefix overlap between interleaved streams", () => {
    let buf = "I will check the files, identify the new file, and then";
    const chunk1 = "identify the new file, and then read its full contents.";
    const clean1 = deduplicateChunk(buf, chunk1);
    assert.equal(clean1, " read its full contents.");
    buf += clean1;

    // Exact repeat
    const clean2 = deduplicateChunk(buf, " read its full contents.");
    assert.equal(clean2, "");

    // Stale prefix
    const clean3 = deduplicateChunk(buf, "I will check the files");
    assert.equal(clean3, "");
  });

  test("deduplicates full cumulative snapshot", () => {
    const buf = "Hello";
    const chunk = "Hello world";
    assert.equal(deduplicateChunk(buf, chunk), " world");
  });

  test("recovers from slightly updated snapshot using dominant common prefix", () => {
    const buf = "You're right that you previously shared Cloudflare credentials.";
    const chunk = "You're right that you previously shared Cloudflare credentials! And here are the steps.";
    // buf and chunk share 63 of 64 chars (>75%)
    const clean = deduplicateChunk(buf, chunk);
    assert.equal(clean, "! And here are the steps.");
  });
});

describe("Gateway: findJsonObjects", () => {
  test("finds balanced JSON objects in text with extra wrappers", () => {
    const text = '<escape>{"name": "Bash", "input": {"command": "ls -l"}}</escape>';
    const found = findJsonObjects(text);
    assert.equal(found.length, 1);
    assert.equal(found[0].name, "Bash");
    assert.equal(found[0].input.command, "ls -l");
  });
});
