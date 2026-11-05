import fs from "node:fs";
import path from "node:path";
import assert from "node:assert";
import { applyPatchWithIntent } from "./patch.js";

const TEST_DIR = path.resolve(process.cwd(), "test_intent");
if (!fs.existsSync(TEST_DIR)) fs.mkdirSync(TEST_DIR);

function createTestFile(name, content) {
  const filePath = path.join(TEST_DIR, name);
  fs.writeFileSync(filePath, content);
  return filePath;
}

async function runTest(name, testFn) {
  console.log(`Running ${name}...`);
  try {
    await testFn();
    console.log(`✅ ${name} PASSED`);
  } catch (e) {
    console.error(`❌ ${name} FAILED: ${e.message}`);
    process.exit(1);
  }
}

async function main() {
  console.log("Starting Intent-Based Reliability Tests\n");

  // 1. The Whitespace Healer
  await runTest("Whitespace Healer", async () => {
    const content = "    const x = 10;"; // 4 spaces
    const patch = "--- test.txt\n+++ test.txt\n@@ -1,1 +1,1 @@\n-\tconst x = 10;\n+    const x = 20;"; // Tab in old, space in new

    const res = applyPatchWithIntent(content, patch);
    if (!res.result) throw new Error(`Should have healed whitespace: ${res.reason || res.error}`);
    assert.strictEqual(res.result, "    const x = 20;");
  });

  // 2. The Line-Shift Healer
  await runTest("Line-Shift Healer", async () => {
    const content = "Line 1\nLine 2\nLine 3\nLine 4\nLine 5";
    // Intent: Change "Line 3" to "Line 3 MOD".
    // But AI says it's at line 1.
    const patch = "--- test.txt\n+++ test.txt\n@@ -1,1 +1,1 @@\n-Line 3\n+Line 3 MOD";

    const res = applyPatchWithIntent(content, patch);
    if (!res.result) throw new Error(`Should have healed line offset: ${res.reason || res.error}`);
    assert.ok(res.result.includes("Line 3 MOD"));
  });

  // 3. The Ambiguity Guard
  await runTest("Ambiguity Guard", async () => {
    const content = "const a = 1;\nconst a = 1;\nconst a = 1;";
    const patch = "--- test.txt\n+++ test.txt\n@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;";

    const res = applyPatchWithIntent(content, patch);
    if (res.result !== false) throw new Error("Should have rejected ambiguous intent");
    assert.strictEqual(res.error, "PATCH_AMBIGUOUS");
  });

  // 4. Line-Ending Preservation
  await runTest("Line-Ending Preservation", async () => {
    const content = "Line 1\r\nLine 2\r\nLine 3";
    const patch = "--- test.txt\n+++ test.txt\n@@ -2,1 +2,1 @@\n-Line 2\n+Line 2 MOD";

    const res = applyPatchWithIntent(content, patch, { lineEnding: "CRLF" });
    if (!res.result) throw new Error(`Should have applied to CRLF: ${res.reason || res.error}`);
    assert.ok(res.result.includes("\r\n"), "Should preserve CRLF");
  });

  console.log("\n✨ ALL INTENT TESTS PASSED. System is Intuitive and Reliable. ✨");
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
