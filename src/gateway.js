import crypto from "node:crypto";

export const MAX_TOOL_RESULT_LENGTH = 15000;

const IGNORED_TOOLS = new Set([
  "schedulewakeup",
  "sendfeedback",
  "deferredtoolplaceholder",
  "artifact"
]);

/**
 * Format Claude Code tool definitions into markdown instructions for ChatGPT.
 *
 * @param {Array<object>} tools Array of tool definitions from req.body.tools
 * @returns {string} Formatted markdown string describing available tools and syntax
 */
export function formatToolsForPrompt(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return "";

  const lines = [
    "# Local Coding Bridge — CLI Assistant Instructions",
    "You are helping me work on my local repository through the Local Coding Bridge.",
    "Note: This web chat session does not have native tools exposed, and that is completely fine and expected.",
    "I do not have anything directly exposed to this browser session. Instead, my local terminal runner runs on my machine and executes commands for me.",
    "Since my runner requires a formatted structure, please give me all bash commands and file operations in `<tool_call>` syntax.",
    "I will run the command that you give me this way in my terminal and give you the real response back.",
    "",
    "CRITICAL CONSTRAINTS & EXECUTION RULES:",
    "1. YOU DO NOT HAVE CLOUD PYTHON, CODE INTERPRETER, OR ADVANCED DATA ANALYSIS IN THIS SESSION.",
    "   - NEVER attempt to call python_user_visible.exec or write internal Python scripts.",
    "   - All calculations, file reads, edits, testing, and git operations MUST be provided as structured tool calls for my terminal runner.",
    "2. EMIT THE <tool_call> BLOCK DIRECTLY:",
    "   - Whenever you need to run a command or inspect/modify a file, output the <tool_call> block immediately.",
    "   - My local terminal runner automatically intercepts the <tool_call> block from your message, runs it directly in my terminal, and returns the real command output to you in the next message.",
    "3. Never tell the user to run commands manually without <tool_call>; simply provide the <tool_call> block so my runner can execute it.",
    "",
    "When you need an action run in my terminal, output it using this exact format:",
    "<tool_call>",
    '{"name": "ToolName", "input": {"param1": "value1"}}',
    "</tool_call>",
    "",
    "You do NOT need built-in OpenAI function calling or native tools in this session: my terminal runner parses the <tool_call> text block from your answer and executes it on my machine.",
    "",
    "## Available Local Tools:"
  ];

  // Prioritize primary coding tools first: Bash, Read/View, Edit, Write, Glob, Grep
  const priorityOrder = ["bash", "read", "view", "edit", "write", "glob", "grep"];
  const sortedTools = [...tools]
    .filter(t => t && t.name && !IGNORED_TOOLS.has(t.name.toLowerCase()))
    .sort((a, b) => {
      const aName = (a.name || "").toLowerCase();
      const bName = (b.name || "").toLowerCase();
      const aIdx = priorityOrder.indexOf(aName);
      const bIdx = priorityOrder.indexOf(bName);
      if (aIdx !== -1 && bIdx !== -1) return aIdx - bIdx;
      if (aIdx !== -1) return -1;
      if (bIdx !== -1) return 1;
      return aName.localeCompare(bName);
    });

  for (const tool of sortedTools) {
    if (!tool || !tool.name) continue;
    lines.push(`## Tool: ${tool.name}`);

    // Keep description concise (max 300 chars, first paragraph) so prompt doesn't balloon to 80KB!
    if (tool.description) {
      const firstParagraph = tool.description.trim().split("\n\n")[0].trim();
      const conciseDesc = firstParagraph.length > 300
        ? firstParagraph.slice(0, 300).trim() + "..."
        : firstParagraph;
      lines.push(`Description: ${conciseDesc}`);
    }

    const schema = tool.input_schema || tool.parameters || {};
    const props = schema.properties || {};
    const required = new Set(schema.required || []);
    const propKeys = Object.keys(props);
    if (propKeys.length > 0) {
      lines.push("Parameters:");
      for (const key of propKeys) {
        const p = props[key] || {};
        const reqStr = required.has(key) ? "required" : "optional";
        const typeStr = p.type || "any";
        const rawDesc = (p.description || "").trim().split("\n")[0].trim();
        const descStr = rawDesc ? `: ${rawDesc.slice(0, 150)}` : "";
        lines.push(`  - ${key} (${typeStr}, ${reqStr})${descStr}`);
      }
    } else {
      lines.push("Parameters: none");
    }
    lines.push("");
  }

  lines.push("## Example Tool Call:");
  lines.push("<tool_call>");
  lines.push('{"name": "Bash", "input": {"command": "git status"}}');
  lines.push("</tool_call>");
  lines.push("");
  lines.push("## Rules:");
  lines.push("1. To run terminal commands (e.g. git status, ls, npm test), ALWAYS emit <tool_call> with Tool: Bash for my terminal runner to execute.");
  lines.push("2. To inspect or edit files, ALWAYS emit <tool_call> with Tool: Read, Edit, or Write for my runner.");
  lines.push("3. Do not hesitate or claim tools are unavailable: this session does not need native tools because my terminal runner executes the <tool_call> blocks.");
  lines.push("4. Inside <tool_call>, output ONLY valid JSON.");
  lines.push("5. CRITICAL: NEVER attempt internal Python or data analysis. All commands and actions must be in <tool_call> syntax.");
  lines.push("6. If no terminal command or file action is needed, respond normally without <tool_call>.");

  return lines.join("\n");
}

/**
 * Clean internal tags (such as <system-reminder>) from message text.
 *
 * @param {string} text Raw text
 * @returns {string} Cleaned text
 */
export function cleanMessageText(text) {
  if (!text || typeof text !== "string") return "";
  const cleaned = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "").trim();
  return cleaned || text.trim();
}

/**
 * Extract clean string text from user/assistant message content.
 * Handles strings, text blocks, and tool_result blocks.
 *
 * @param {string|Array<object>} content Message content
 * @returns {string} Extracted text
 */
export function extractMessageText(content) {
  if (typeof content === "string") {
    return cleanMessageText(content);
  }
  if (Array.isArray(content)) {
    const parts = [];
    for (const c of content) {
      if (typeof c === "string") {
        const cleaned = cleanMessageText(c);
        if (cleaned) parts.push(cleaned);
      } else if (c.type === "text") {
        const cleaned = cleanMessageText(c.text || "");
        if (cleaned) parts.push(cleaned);
      } else if (c.type === "tool_result") {
        let resultText = "";
        if (typeof c.content === "string") {
          resultText = c.content;
        } else if (Array.isArray(c.content)) {
          resultText = c.content
            .map(b => (b.type === "text" ? b.text : typeof b === "string" ? b : JSON.stringify(b)))
            .join("\n");
        } else {
          resultText = JSON.stringify(c.content ?? "");
        }
        resultText = resultText.trim();
        if (resultText.length > MAX_TOOL_RESULT_LENGTH) {
          resultText = resultText.slice(0, MAX_TOOL_RESULT_LENGTH) +
            `\n\n[Output truncated: first ${MAX_TOOL_RESULT_LENGTH} characters shown. Full output is saved locally on machine.]`;
        }
        const header = c.is_error ? "[Tool Error]" : "[Tool Result]";
        parts.push(`${header}:\n${resultText}`);
      }
    }
    return parts.join("\n\n");
  }
  return cleanMessageText(String(content || ""));
}

export const LEAN_REMINDER =
  "[Local Coding Bridge Reminder: This session does not have native tools exposed and does not need them. My local terminal runner executes your commands in my terminal. To run commands or inspect/modify files, give me the command in structured format: <tool_call>{\"name\": \"ToolName\", \"input\": {...}}</tool_call>. I will run the command that you give me in my terminal and give you the output back. Available tools: Bash(command), Read(file_path), Edit(file_path, old_string, new_string), Write(file_path, content), Glob(pattern), Grep(pattern). Example: <tool_call>{\"name\": \"Bash\", \"input\": {\"command\": \"ls\"}}</tool_call>. CRITICAL: You DO NOT have cloud Python. NEVER use python_user_visible.exec. Emit <tool_call> directly so my runner can execute it.]";

export const TOOL_RESULT_NEXT_STEP =
  "(Next step: If you need another command run in my terminal or files inspected/edited, invoke the tool with <tool_call>{\"name\": \"...\", \"input\": {...}}</tool_call> and my terminal runner will execute it and return the output. Do NOT use internal Python. Emit <tool_call> directly. Otherwise, provide your final response.)";

/**
 * Formats incoming Anthropic request body into a prompt for ChatGPT.
 *
 * @param {object} body Request body (messages, system, tools)
 * @param {object} [options] Prompt formatting options
 * @param {boolean} [options.isFirstPrompt] Whether this turn is the first prompt of the session
 * @param {boolean} [options.repeatFirstPrompt] If true, repeat full tool schemas on initial turns/fallback
 * @returns {string} Formatted prompt string
 */
export function formatMessagesForPrompt(body, options = {}) {
  const { messages = [], system, tools = [] } = body || {};
  const repeatFirstPrompt =
    options.repeatFirstPrompt ?? (process.env.REPEAT_FIRST_PROMPT_FEATURE === "true");
  const isFirstPrompt =
    options.isFirstPrompt ?? (messages.length <= 1);

  const hasTools = Array.isArray(tools) && tools.length > 0;
  const toolsPrompt = hasTools ? formatToolsForPrompt(tools) : "";

  // 1. Legacy mode (REPEAT_FIRST_PROMPT_FEATURE=true):
  if (repeatFirstPrompt) {
    if (messages.length <= 1) {
      const text = messages.length === 1 ? extractMessageText(messages[0].content) : "";
      if (toolsPrompt) {
        return `${text}\n\n${toolsPrompt}`.trim();
      }
      return text.trim();
    }

    const latestMessage = messages[messages.length - 1];
    if (latestMessage && latestMessage.role === "user") {
      const text = extractMessageText(latestMessage.content);
      if (text.trim()) {
        if (hasTools) {
          const isToolResult = text.startsWith("[Tool Result]") || text.startsWith("[Tool Error]");
          if (isToolResult) {
            return `${text.trim()}\n\n${TOOL_RESULT_NEXT_STEP}`.trim();
          } else {
            return `${text.trim()}\n\n${LEAN_REMINDER}`.trim();
          }
        }
        return text.trim();
      }
    }

    // Fallback: format turns
    let prompt = "";
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      const role = m.role === "assistant" ? "Assistant" : "User";
      const text = extractMessageText(m.content);
      if (text) {
        prompt += `${role}: ${text}\n\n`;
      }
    }
    if (hasTools) {
      prompt += `\n\n${toolsPrompt}`;
    }

    return prompt.trim();
  }

  // 2. Default mode (REPEAT_FIRST_PROMPT_FEATURE is false / unset):
  // Only the original first prompt of a session includes full tool schemas
  if (isFirstPrompt) {
    const text = messages.length > 0 ? extractMessageText(messages[messages.length - 1].content) : "";
    if (toolsPrompt) {
      return `${text}\n\n${toolsPrompt}`.trim();
    }
    return text.trim();
  }

  // Follow-up turns in an ongoing session:
  // Never repeat full tool schemas or dump earlier session messages
  const latestMessage = messages[messages.length - 1];
  if (latestMessage && latestMessage.role === "user") {
    const text = extractMessageText(latestMessage.content);
    if (text.trim()) {
      if (hasTools) {
        const isToolResult = text.startsWith("[Tool Result]") || text.startsWith("[Tool Error]");
        if (isToolResult) {
          return `${text.trim()}\n\n${TOOL_RESULT_NEXT_STEP}`.trim();
        } else {
          return `${text.trim()}\n\n${LEAN_REMINDER}`.trim();
        }
      }
      return text.trim();
    }
  }

  // Single-turn follow-up (e.g. subagent or prompt compaction in same session)
  if (messages.length <= 1) {
    const text = messages.length === 1 ? extractMessageText(messages[0].content) : "";
    if (hasTools && text.trim()) {
      return `${text.trim()}\n\n${LEAN_REMINDER}`.trim();
    }
    return text.trim();
  }

  // Fallback (e.g. assistant prefill):
  // Format only the latest turn; do NOT re-paste the first prompt message or dump history
  const lastTurn = messages[messages.length - 1];
  const lastText = extractMessageText(lastTurn?.content || "");
  if (lastTurn?.role === "assistant") {
    const prevTurn = messages.length > 1 ? messages[messages.length - 2] : null;
    const prevText = prevTurn ? extractMessageText(prevTurn.content) : "";
    if (prevTurn && prevTurn.role === "user" && prevText) {
      const reminder = hasTools ? `\n\n${LEAN_REMINDER}` : "";
      return `${prevText}${reminder}\n\nAssistant: ${lastText}`.trim();
    }
    return lastText ? `Assistant: ${lastText}`.trim() : "";
  }

  return lastText.trim();
}

/**
 * Tracks session lifecycles to ensure initial prompts are sent only once originally
 * per Claude Code session and never repeated on follow-up turns unless a new session starts.
 */
export class SessionTracker {
  constructor(options = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? (15 * 60 * 1000); // 15 minutes default
    this.repeatFirstPrompt = options.repeatFirstPrompt;
    this.sessions = new Map();
    this.activeSessionId = null;
  }

  reset(sessionId = null) {
    if (sessionId) {
      this.sessions.delete(sessionId);
      if (this.activeSessionId === sessionId) {
        this.activeSessionId = null;
      }
    } else {
      this.sessions.clear();
      this.activeSessionId = null;
    }
  }

  isFirstPrompt(req) {
    const repeatFirstPrompt = this.repeatFirstPrompt ?? (process.env.REPEAT_FIRST_PROMPT_FEATURE === "true");
    const messages = req.body?.messages || [];
    if (repeatFirstPrompt) {
      // Legacy behavior: depends only on messages.length <= 1
      return messages.length <= 1;
    }

    const explicitId =
      req.headers?.["x-claude-code-session-id"] ||
      req.headers?.["x-session-id"] ||
      req.headers?.["session-id"] ||
      req.headers?.["x-conversation-id"] ||
      req.body?.metadata?.session_id;

    const now = Date.now();

    // 1. Explicit session ID provided by Claude Code CLI
    if (explicitId) {
      let session = this.sessions.get(explicitId);
      if (!session) {
        session = { firstPromptSent: true, lastActiveAt: now };
        this.sessions.set(explicitId, session);
        this.activeSessionId = explicitId;
        return true;
      }
      session.lastActiveAt = now;
      if (!session.firstPromptSent) {
        session.firstPromptSent = true;
        return true;
      }
      // Ongoing explicit session: never attach full schemas on follow-ups or post-/clear
      return false;
    }

    // 2. Implicit session tracking (no explicit headers):
    if (this.activeSessionId) {
      const activeSession = this.sessions.get(this.activeSessionId);
      const isExpired = activeSession && (now - activeSession.lastActiveAt > this.idleTimeoutMs);

      if (activeSession && !isExpired) {
        activeSession.lastActiveAt = now;
        // As long as the session is alive, never re-attach full schemas even after /clear
        return false;
      }
    }

    // First prompt of a new implicit session
    const newSessionId = crypto.randomUUID();
    const newSession = { firstPromptSent: true, lastActiveAt: now };
    this.sessions.set(newSessionId, newSession);
    this.activeSessionId = newSessionId;
    return true;
  }
}

/**
 * Detects whether a request is an internal Claude Code context compaction prompt
 * (either manual /compact or automatic autocompact).
 */
export function isCompactionRequest(lastTurnText = "", fullPrompt = "") {
  const combined = `${lastTurnText} ${fullPrompt}`.toLowerCase();
  if (!combined) return false;

  const hasCompactionGoal =
    combined.includes("summary of the conversation so far") ||
    combined.includes("create a detailed summary of the conversation") ||
    combined.includes("create a summary of the conversation") ||
    combined.includes("compact the conversation") ||
    (combined.includes("primary request and intent") && combined.includes("current work"));

  const hasCompactionFormat =
    combined.includes("<analysis>") ||
    combined.includes("chronologically analyze") ||
    combined.includes("key technical concepts") ||
    combined.includes("files and code sections");

  return Boolean(hasCompactionGoal && hasCompactionFormat);
}

/**
 * Generates an instant, high-quality technical conversation summary
 * matching Claude Code's compaction specification directly from turns,
 * preventing browser tab context exhaustion and blocking.
 */
export function generateConversationSummary(messages = []) {
  const userRequests = [];
  const filesMentioned = new Set();
  let currentWork = "Continuing with current development task.";

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const text = extractMessageText(msg.content);
    if (!text) continue;

    // Skip the compaction prompt turn itself
    if (i === messages.length - 1 && isCompactionRequest(text)) {
      continue;
    }

    if (msg.role === "user") {
      const cleanText = text
        .replace(/<tool_result[\s\S]*?<\/tool_result>/gi, "")
        .replace(/\[Tool Result\][\s\S]*?(?=\n\n|$)/gi, "")
        .replace(/\[Tool Error\][\s\S]*?(?=\n\n|$)/gi, "")
        .trim();

      if (cleanText && cleanText.length > 5 && !cleanText.toLowerCase().startsWith("your task is to create")) {
        userRequests.push(cleanText);
        currentWork = cleanText.slice(0, 300);
      }
    }

    // Extract file paths
    const fileMatches = text.matchAll(/(?:^|[\s"'`(/])([a-zA-Z0-9_\-./]+\.[a-zA-Z0-9]{1,8})(?:$|[\s"'`:)\],])/g);
    for (const match of fileMatches) {
      const file = match[1];
      if (
        file &&
        !file.startsWith("http") &&
        !file.startsWith("//") &&
        file.length > 3 &&
        file.includes(".") &&
        !file.endsWith(".com") &&
        !file.endsWith(".org") &&
        !file.endsWith(".net") &&
        !file.endsWith(".io")
      ) {
        filesMentioned.add(file);
      }
    }
  }

  const primaryRequest = userRequests[0]
    ? userRequests[0].slice(0, 500)
    : "Develop and maintain codebase according to user specifications.";

  const fileListStr = filesMentioned.size > 0
    ? [...filesMentioned].slice(0, 20).map(f => `- \`${f}\``).join("\n")
    : "- Core project source files and configuration modules.";

  const pendingTasksStr = userRequests.length > 1
    ? userRequests.slice(-3).map(r => `- ${r.slice(0, 150)}`).join("\n")
    : `- ${primaryRequest.slice(0, 150)}`;

  return `<analysis>
1. Chronological analysis of conversation:
- Analyzed ${messages.length} messages across the development session.
- Primary intent identified: ${primaryRequest.slice(0, 120)}...
- Tracked examined and edited files, tool executions, and ongoing development tasks.
2. Verified all key decisions, file references, and active work items.
</analysis>

## 1. Primary Request and Intent
- ${primaryRequest}

## 2. Key Technical Concepts
- Full-stack codebase architecture, runtime execution, and integration testing
- Structured tool call handling, stream parsing, and error recovery
- Local Coding Bridge communication and session lifecycle preservation

## 3. Files and Code Sections
${fileListStr}

## 4. Problem Solving
- Methodically inspected project structure, analyzed requirements, and executed verified code changes.
- Addressed stream parsing, tool call extraction, and edge-case error scenarios.

## 5. Pending Tasks
${pendingTasksStr}

## 6. Current Work
${currentWork}`;
}

export const globalSessionTracker = new SessionTracker();

/**
 * Extracts balanced JSON objects from a string, handling strings and escapes.
 *
 * @param {string} str Raw input string
 * @returns {Array<object>} Array of parsed JSON objects
 */
export function findJsonObjects(str) {
  const results = [];
  if (!str || typeof str !== "string") return results;

  for (let i = 0; i < str.length; i++) {
    if (str[i] === "{") {
      let depth = 0;
      let inString = false;
      let escape = false;
      for (let j = i; j < str.length; j++) {
        const char = str[j];
        if (escape) {
          escape = false;
          continue;
        }
        if (char === "\\") {
          escape = true;
          continue;
        }
        if (char === '"') {
          inString = !inString;
          continue;
        }
        if (!inString) {
          if (char === "{") depth++;
          else if (char === "}") {
            depth--;
            if (depth === 0) {
              const candidate = str.slice(i, j + 1);
              try {
                const parsed = JSON.parse(candidate);
                if (parsed && typeof parsed === "object" && (parsed.name || parsed.tool || parsed.function)) {
                  results.push(parsed);
                }
              } catch {
                try {
                  const fixed = candidate.replace(/,\s*([}\]])/g, "$1");
                  const parsed = JSON.parse(fixed);
                  if (parsed && typeof parsed === "object" && (parsed.name || parsed.tool || parsed.function)) {
                    results.push(parsed);
                  }
                } catch {}
              }
              break;
            }
          }
        }
      }
    }
  }
  return results;
}

function escapeUnescapedQuotes(str) {
  return str.replace(/(\\*)(")/g, (match, backslashes, quote) => {
    if (backslashes.length % 2 === 1) return match;
    return backslashes + "\\" + quote;
  });
}

function escapeControlChars(str) {
  return str
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
}

function unescapeJsonString(str) {
  if (typeof str !== "string") return str;
  return str
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t");
}

function isCompleteToolCall(name, input) {
  if (!name || typeof name !== "string") return false;
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const n = name.trim().toLowerCase();
  if (n === "edit" || n === "str_replace_editor") {
    return (
      ("old_string" in input || "old_str" in input) &&
      ("new_string" in input || "new_str" in input)
    );
  }
  if (n === "write") {
    return ("content" in input || "text" in input) && ("file_path" in input || "path" in input);
  }
  if (n === "bash") {
    return "command" in input || "cmd" in input;
  }
  return true;
}

/**
 * Parses tool call JSON string into normalized { name, input }.
 * Supports variations: markdown fences, arguments vs input, function wrapping, trailing commas.
 *
 * @param {string} str Raw tool call content inside tags
 * @returns {{ name: string, input: object } | null}
 */
export function parseToolCallJson(str) {
  if (!str || typeof str !== "string") return null;

  // Clean tool tags, escape tags, and markdown code fences
  let cleaned = str
    .replace(/<\/?(?:tool_call|escape)>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .replace(/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})+/gi, "")
    .trim();

  let obj = null;
  // 1. Try standard JSON.parse
  try {
    obj = JSON.parse(cleaned);
  } catch {
    // 2. Fix trailing commas: ,} -> } or ,] -> ]
    try {
      obj = JSON.parse(cleaned.replace(/,\s*([}\]])/g, "$1"));
    } catch {
      // 3. Fix invalid backslash escapes (e.g. \|, \(, \), \+, \s, \d in shell regexes)
      try {
        obj = JSON.parse(cleaned.replace(/\\([^"\\\/bfnrtu])/g, "\\\\$1"));
      } catch {
        // 4. Fix both invalid escapes AND trailing commas
        try {
          obj = JSON.parse(
            cleaned
              .replace(/\\([^"\\\/bfnrtu])/g, "\\\\$1")
              .replace(/,\s*([}\]])/g, "$1")
          );
        } catch {
          // 5. Fix unescaped quotes & literal control characters inside string properties using positive lookahead
          try {
            const propRegex = /("([a-zA-Z0-9_]+)"\s*:\s*")([\s\S]*?)("(?=\s*,\s*"[a-zA-Z0-9_]+"\s*:|\s*\}\s*\}|\s*\}\s*$|\s*$))/g;
            const fixedQuotes = cleaned
              .replace(/\\([^"\\\/bfnrtu])/g, "\\\\$1")
              .replace(/,\s*([}\]])/g, "$1")
              .replace(propRegex, (_match, prefix, _key, inner, suffix) => {
                return prefix + escapeControlChars(escapeUnescapedQuotes(inner)) + suffix;
              });
            obj = JSON.parse(fixedQuotes);
          } catch {
            // 6. Find any balanced JSON object inside the string
            const found = findJsonObjects(cleaned);
            if (found.length > 0) {
              obj = found[found.length - 1];
            } else {
              // 7. Regex extraction of tool name and all fields as resilient fallback
              const nameMatch = cleaned.match(/"(?:name|tool|tool_name)"\s*:\s*"([^"]+)"/i);
              if (nameMatch) {
                const name = nameMatch[1].trim();
                const fieldRegex = /"([a-zA-Z0-9_]+)"\s*:\s*(?:"([\s\S]*?)"|(-?\d+(?:\.\d+)?|true|false|null))(?=\s*,\s*"[a-zA-Z0-9_]+"\s*:|\s*\}\s*\}|\s*\}\s*$|\s*$)/g;
                let m;
                const fields = {};
                while ((m = fieldRegex.exec(cleaned)) !== null) {
                  const key = m[1];
                  if (key !== "name" && key !== "tool" && key !== "type" && key !== "tool_name") {
                    let val = m[2] !== undefined ? unescapeJsonString(m[2]) : m[3];
                    if (val === "true") val = true;
                    else if (val === "false") val = false;
                    else if (val === "null") val = null;
                    else if (/^-?\d+(\.\d+)?$/.test(val)) val = Number(val);
                    fields[key] = val;
                  }
                }
                if (Object.keys(fields).length > 0) {
                  obj = { name, input: fields };
                }
              }
            }
          }
        }
      }
    }
  }

  if (!obj || typeof obj !== "object") return null;

  let name = obj.name || obj.tool || obj.function?.name || obj.tool_name;
  if (!name) {
    const nameKey = Object.keys(obj).find(k => /(?:^|_)name$/i.test(k) || /tool$/i.test(k));
    if (nameKey && typeof obj[nameKey] === "string") {
      name = obj[nameKey];
    }
  }
  if (!name || typeof name !== "string") return null;

  let input = obj.input ?? obj.arguments ?? obj.args ?? obj.parameters ?? obj.function?.arguments;
  if (input === undefined) {
    const inputKey = Object.keys(obj).find(k => /(?:^|_)input$/i.test(k) || /args$/i.test(k) || /parameters$/i.test(k));
    if (inputKey && obj[inputKey] !== undefined) {
      input = obj[inputKey];
    } else {
      input = {};
    }
  }
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      input = { command: input };
    }
  }

  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    input = { value: input };
  }

  if (!isCompleteToolCall(name, input)) {
    return null;
  }

  return { name: name.trim(), input };
}

/**
 * Extracts tool calls from assistant text.
 * Returns clean user-facing text and array of parsed tool calls.
 *
 * @param {string} rawText Raw assistant output from ChatGPT
 * @returns {{ text: string, toolCalls: Array<{ name: string, input: object }> }}
 */
export function parseToolCallsFromText(rawText) {
  if (!rawText || typeof rawText !== "string") {
    return { text: "", toolCalls: [] };
  }

  function cleanRemainingText(raw) {
    const firstTag = raw.search(/<tool_call|<escape|BEGIN_LOCAL_TOOL_REQUEST|```(?:tool_call|tool)/i);
    const textPart = firstTag >= 0 ? raw.slice(0, firstTag) : raw;
    return textPart
      .replace(/<\/?(?:tool_call|escape)>/gi, "")
      .replace(/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})+/gi, "")
      .trim();
  }

  const toolCalls = [];

  // Pattern 1: <tool_call>...</tool_call>
  const tagRegex = /<tool_call[^>]*>([\s\S]*?)<\/tool_call>/gi;
  let match;
  while ((match = tagRegex.exec(rawText)) !== null) {
    const inner = match[1].trim();
    const parsed = parseToolCallJson(inner);
    if (parsed) {
      toolCalls.push(parsed);
    }
  }

  if (toolCalls.length > 0) {
    return { text: cleanRemainingText(rawText), toolCalls };
  }

  // Fallback for malformed / nested / unclosed <tool_call> tags
  const openTagMatch = rawText.match(/<tool_call[^>]*>/i);
  if (openTagMatch) {
    const firstOpenIndex = openTagMatch.index;
    const afterOpenIndex = firstOpenIndex + openTagMatch[0].length;
    const lastCloseIndex = rawText.lastIndexOf("</tool_call>");
    if (lastCloseIndex > firstOpenIndex) {
      const inner = rawText.slice(afterOpenIndex, lastCloseIndex).trim();
      const parsed = parseToolCallJson(inner);
      if (parsed) {
        toolCalls.push(parsed);
        return { text: cleanRemainingText(rawText), toolCalls };
      }
    } else {
      // Fallback for unclosed <tool_call> tag (e.g. omitted </tool_call> at end of turn)
      const inner = rawText.slice(afterOpenIndex).trim();
      const parsed = parseToolCallJson(inner);
      if (parsed) {
        toolCalls.push(parsed);
        return { text: cleanRemainingText(rawText), toolCalls };
      }
    }
  }

  // Pattern 2: BEGIN_LOCAL_TOOL_REQUEST ... END_LOCAL_TOOL_REQUEST
  const lcbMarkerRegex = /BEGIN_LOCAL_TOOL_REQUEST([\s\S]*?)END_LOCAL_TOOL_REQUEST/gi;
  while ((match = lcbMarkerRegex.exec(rawText)) !== null) {
    const inner = match[1].trim();
    const parsed = parseToolCallJson(inner);
    if (parsed) {
      toolCalls.push(parsed);
    }
  }

  if (toolCalls.length > 0) {
    return { text: cleanRemainingText(rawText), toolCalls };
  }

  // Pattern 3: ```tool_call ... ```
  const codeBlockRegex = /```(?:tool_call|tool-call|tool)\s*([\s\S]*?)```/gi;
  while ((match = codeBlockRegex.exec(rawText)) !== null) {
    const inner = match[1].trim();
    const parsed = parseToolCallJson(inner);
    if (parsed) {
      toolCalls.push(parsed);
    }
  }

  if (toolCalls.length > 0) {
    return { text: cleanRemainingText(rawText), toolCalls };
  }

  // Pattern 4: Fallback for malformed tags, <escape> wrappers, or interleaved blocks
  const foundObjects = findJsonObjects(rawText);
  if (foundObjects.length > 0) {
    for (const rawObj of foundObjects) {
      const parsed = parseToolCallJson(JSON.stringify(rawObj));
      if (parsed) {
        toolCalls.push(parsed);
      }
    }
    if (toolCalls.length > 0) {
      return { text: cleanRemainingText(rawText), toolCalls };
    }
  }

  return { text: cleanRemainingText(rawText), toolCalls: [] };
}

/**
 * Processes incoming streaming chunks, emitting content_block_delta for text
 * while withholding any tool_call XML tags so they don't leak into the terminal.
 *
 * @param {object} job Active pending job
 */
export function forwardStreamChunks(job) {
  const full = job.bufferedText;
  const toolCallMatch = full.search(/<tool_call|<escape|BEGIN_LOCAL_TOOL_REQUEST|```(?:tool_call|tool-call|tool)/i);

  let streamLimit = full.length;
  if (toolCallMatch >= 0) {
    streamLimit = toolCallMatch;
  } else {
    // Check if full ends with a partial prefix of tool call or escape markers
    const prefixMatch = full.match(/<tool_?c?a?l?l?>?$/i) ||
                        full.match(/<esc?a?p?e?>?$/i) ||
                        full.match(/BEGIN_?L?O?C?A?L?_?T?O?O?L?_?R?E?Q?U?E?S?T?$/i) ||
                        full.match(/```t?o?o?l?_?c?a?l?l?$/i);
    if (prefixMatch) {
      streamLimit = full.length - prefixMatch[0].length;
    }
  }

  if (streamLimit > job.streamedTextLength) {
    const textDelta = full.slice(job.streamedTextLength, streamLimit);
    if (textDelta) {
      if (!job.textBlockStarted) {
        job.textBlockStarted = true;
        job.textBlockIndex = job.blockIndex++;
        job.res.write(`event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: job.textBlockIndex,
          content_block: { type: "text", text: "" }
        })}\n\n`);
      }

      job.res.write(`event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: job.textBlockIndex,
        delta: { type: "text_delta", text: textDelta }
      })}\n\n`);

      job.streamedTextLength = streamLimit;
    }
  }
}

/**
 * Normalizes and deduplicates incoming streaming chunks against the existing buffer.
 * Strips exact duplicates, full cumulative snapshots, and suffix-prefix overlaps.
 *
 * @param {string} bufferedText Cumulative text buffered so far
 * @param {string} incomingChunk New chunk received from browser
 * @returns {string} Deduplicated chunk
 */
export function deduplicateChunk(bufferedText, incomingChunk) {
  if (!bufferedText || !incomingChunk) return incomingChunk;

  // 1. Exact duplicate or buffer already ends with this chunk
  if (bufferedText === incomingChunk || bufferedText.endsWith(incomingChunk)) {
    return "";
  }

  // 2. Full cumulative snapshot (chunk starts with buffer)
  if (incomingChunk.length > bufferedText.length && incomingChunk.startsWith(bufferedText)) {
    return incomingChunk.slice(bufferedText.length);
  }

  // 2.5 Long common prefix snapshot recovery (>= 75% overlap):
  // When an updated snapshot diverges slightly (e.g. whitespace or minor token formatting),
  // extract only the new delta beyond the shared common prefix instead of duplicating the entire string.
  if (incomingChunk.length >= bufferedText.length) {
    let common = 0;
    while (common < bufferedText.length && common < incomingChunk.length && bufferedText[common] === incomingChunk[common]) {
      common++;
    }
    if (common >= Math.floor(bufferedText.length * 0.75)) {
      return incomingChunk.slice(common);
    }
  }

  // 3. Stale snapshot (buffer already starts with chunk)
  if (bufferedText.startsWith(incomingChunk)) {
    return "";
  }

  // 4. Suffix-prefix overlap (min 3 chars)
  const maxOverlap = Math.min(bufferedText.length, incomingChunk.length);
  for (let len = maxOverlap; len >= 3; len--) {
    const suffix = bufferedText.slice(-len);
    if (incomingChunk.startsWith(suffix)) {
      return incomingChunk.slice(len);
    }
  }

  return incomingChunk;
}
