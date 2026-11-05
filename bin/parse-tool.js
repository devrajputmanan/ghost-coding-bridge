#!/usr/bin/env node

import fs from "node:fs";
import { parseToolCallsFromText, parseToolCallJson } from "../src/gateway.js";

async function readInput() {
  const args = process.argv.slice(2);
  if (args.length > 0) {
    const candidate = args.join(" ");
    // If it points to an existing file, read it
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return fs.readFileSync(candidate, "utf8");
    }
    return candidate;
  }

  // If piped input is available (e.g. cat file.txt | npm run parse)
  if (!process.stdin.isTTY) {
    return fs.readFileSync(0, "utf8");
  }

  // Interactive mode
  console.log("Paste the raw model response below, then press Ctrl+D (EOF):\n---");
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
  });
}

async function main() {
  const raw = await readInput();
  if (!raw || !raw.trim()) {
    console.log("⚠️ No input provided.");
    process.exit(0);
  }

  console.log("\n==================================================");
  console.log("         GHOST CODING BRIDGE TOOL PARSER          ");
  console.log("==================================================");
  console.log(`Input Length: ${raw.length} characters`);

  const hasToolMarker = /<tool_call|<escape|BEGIN_LOCAL_TOOL_REQUEST|```(?:tool_call|tool)/i.test(raw);
  console.log(`Tool Marker Detected: ${hasToolMarker ? "YES" : "NO"}`);

  const result = parseToolCallsFromText(raw);

  console.log("\n--- [Clean Conversational Text] ---");
  if (result.text) {
    console.log(result.text);
  } else {
    console.log("(None)");
  }

  console.log(`\n--- [Parsed Tool Calls (${result.toolCalls.length})] ---`);
  if (result.toolCalls.length === 0) {
    if (hasToolMarker) {
      console.log("⚠️ Tool marker found, but 0 tool calls were successfully parsed!");
      console.log("\nDiagnosing raw tool tags:");
      const tagMatch = raw.match(/<tool_call[^>]*>([\s\S]*?)(?:<\/tool_call>|$)/i);
      if (tagMatch) {
        console.log("Raw tag content preview:\n", tagMatch[1].slice(0, 300));
        const testParse = parseToolCallJson(tagMatch[1]);
        console.log("parseToolCallJson result:", testParse);
      }
    } else {
      console.log("No tool calls found (plain conversational text).");
    }
  } else {
    result.toolCalls.forEach((tc, idx) => {
      console.log(`\nTool #${idx + 1}: [${tc.name}]`);
      console.log("Input Parameters:");
      console.log(JSON.stringify(tc.input, null, 2));

      // Validation
      const n = tc.name.toLowerCase();
      if (n === "edit" || n === "str_replace_editor") {
        const hasOld = "old_string" in tc.input || "old_str" in tc.input;
        const hasNew = "new_string" in tc.input || "new_str" in tc.input;
        const hasPath = "file_path" in tc.input || "path" in tc.input;
        const valid = hasOld && hasNew && hasPath;
        console.log(`Status: ${valid ? "✅ VALID" : "❌ INCOMPLETE"} (file_path=${hasPath}, old_string=${hasOld}, new_string=${hasNew})`);
      } else if (n === "bash") {
        const hasCmd = "command" in tc.input || "cmd" in tc.input;
        console.log(`Status: ${hasCmd ? "✅ VALID" : "❌ INCOMPLETE"} (command=${hasCmd})`);
      } else if (n === "write") {
        const hasContent = "content" in tc.input || "text" in tc.input;
        const hasPath = "file_path" in tc.input || "path" in tc.input;
        const valid = hasContent && hasPath;
        console.log(`Status: ${valid ? "✅ VALID" : "❌ INCOMPLETE"} (file_path=${hasPath}, content=${hasContent})`);
      } else {
        console.log("Status: ✅ VALID");
      }
    });
  }
  console.log("\n==================================================\n");
}

main().catch((err) => {
  console.error("Error running parser:", err);
  process.exit(1);
});
