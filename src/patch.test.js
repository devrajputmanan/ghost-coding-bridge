import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPatchWithFallback } from "./patch.js";

test("rejects replacement when the source lines have changed", () => {
  const current = [
    "function calculate() {",
    "  return price * 1.2;",
    "}",
    "",
  ].join("\n");

  const patch = [
    "--- a/file.js",
    "+++ b/file.js",
    "@@ -2,1 +2,1 @@",
    "-  return price * 1.1;",
    "+  return price * 1.3;",
    "",
  ].join("\n");

  const result = applyPatchWithFallback(current, patch);
  assert.equal(result.result, false);
});

test("rejects a patch when the target code no longer exists", () => {
  const current = "function alpha() {\n  return 10;\n}\n";
  const patch = [
    "--- a/file.js",
    "+++ b/file.js",
    "@@ -2,1 +2,1 @@",
    "-  return 20;",
    "+  return 30;",
    "",
  ].join("\n");

  const result = applyPatchWithFallback(current, patch);
  assert.equal(result.result, false);
});

test("does not apply a patch when its matching block is ambiguous", () => {
  const current = [
    "function first() {",
    "  return value;",
    "}",
    "",
    "function second() {",
    "  return value;",
    "}",
    "",
  ].join("\n");

  const patch = [
    "--- a/file.js",
    "+++ b/file.js",
    "@@ -2,1 +2,1 @@",
    "-  return value;",
    "+  return updated;",
    "",
  ].join("\n");

  const result = applyPatchWithFallback(current, patch);
  assert.equal(result.result, false);
});

test("reports a successful patch as a changed result", () => {
  const current = "const answer = 42;\n";
  const patch = [
    "--- a/file.js",
    "+++ b/file.js",
    "@@ -1,1 +1,1 @@",
    "-const answer = 42;",
    "+const answer = 43;",
    "",
  ].join("\n");

  const result = applyPatchWithFallback(current, patch);
  assert.notEqual(result.result, false);
  assert.match(result.result, /answer = 43/);
});

test("rejects a patch that would not change the file", () => {
  const current = "const answer = 42;\n";
  const patch = [
    "--- a/file.js",
    "+++ b/file.js",
    "@@ -1,1 +1,1 @@",
    "-const answer = 42;",
    "+const answer = 42;",
    "",
  ].join("\n");

  const result = applyPatchWithFallback(current, patch);
  assert.equal(result.result, false);
});

test("rejects an anchor match when even one old line differs", () => {
  const current = [
    "function update() {",
    "  const first = 1;",
    "  const second = changed;",
    "  const third = 3;",
    "  return first + second + third;",
    "}"
  ].join("\n");

  const patch = [
    "--- a/file.js",
    "+++ b/file.js",
    "@@ -100,5 +100,5 @@",
    " function update() {",
    "   const first = 1;",
    "-  const second = 2;",
    "+  const second = 20;",
    "   const third = 3;",
    "   return first + second + third;",
    " }"
  ].join("\n");

  const result = applyPatchWithFallback(current, patch);
  assert.equal(result.result, false);
});

test("applies a patch with wrong line numbers using Intent Engine", () => {
  const current = "Line 1\nLine 2\nLine 3\nLine 4\nLine 5";
  const patch = [
    "--- a/file.js",
    "+++ b/file.js",
    "@@ -1,1 +1,1 @@",
    "-Line 3\n+Line 3 MOD",
  ].join("\n");

  const result = applyPatchWithFallback(current, patch);
  assert.notEqual(result.result, false);
  assert.ok(result.result.includes("Line 3 MOD"));
});

test("applies a patch with whitespace differences", () => {
  const current = "    const x = 10;";
  const patch = [
    "--- a/file.js",
    "+++ b/file.js",
    "@@ -1,1 +1,1 @@",
    "-\tconst x = 10;",
    "+    const x = 20;",
  ].join("\n");

  const result = applyPatchWithFallback(current, patch);
  assert.notEqual(result.result, false);
  assert.strictEqual(result.result, "    const x = 20;");
});
