import express from "express";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";
import { WebSocketServer } from "ws";
import { createTwoFilesPatch } from "diff";
import { applyPatchWithFallback } from "./patch.js";
import {
  formatToolsForPrompt,
  cleanMessageText,
  extractMessageText,
  formatMessagesForPrompt,
  globalSessionTracker,
  parseToolCallsFromText,
  forwardStreamChunks,
  deduplicateChunk,
  isCompactionRequest,
  generateConversationSummary
} from "./gateway.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = path.join(DATA_DIR, "bridge.sqlite");
const TOKEN_PATH = path.join(DATA_DIR, "extension-token.txt");
if (!fs.existsSync(TOKEN_PATH)) {
  fs.writeFileSync(TOKEN_PATH, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
}
try { fs.chmodSync(TOKEN_PATH, 0o600); } catch { }

const token = fs.readFileSync(TOKEN_PATH, "utf8").trim();
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS operations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK(kind IN ('command','edit')),
  status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','running','completed','failed')),
  payload_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`);

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(ROOT, "public"), { index: "index.html" }));

const now = () => new Date().toISOString();
const id = () => crypto.randomUUID();
const apiError = (res, status, message) => res.status(status).json({ error: message });


function decodeBase64Utf8(value, fieldName) {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }

  const buffer = Buffer.from(value, "base64");

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new Error(`${fieldName} must contain valid UTF-8 text`);
  }
}

function getTextPayload(body, plainField, base64Field) {
  const hasPlain = Object.hasOwn(body, plainField);
  const hasBase64 = Object.hasOwn(body, base64Field);

  if (hasPlain && hasBase64) {
    throw new Error(`Provide either ${plainField} or ${base64Field}, not both`);
  }

  if (hasBase64) {
    return decodeBase64Utf8(body[base64Field], base64Field);
  }

  return body[plainField];
}


function auth(req, res, next) {
  if (req.path === "/health" || req.path === "/bootstrap") return next();
  const header = req.get("authorization") || "";
  const provided = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(provided);
  const b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return apiError(res, 401, "Missing or invalid local bridge token");
  }
  next();
}
app.use("/api", auth);

function getProject(projectId) {
  return db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
}
function resolveProjectPath(project, relativePath = ".") {
  if (!project) throw new Error("Project not found");
  if (typeof relativePath !== "string" || relativePath.includes("\0")) throw new Error("Invalid path");
  if (path.isAbsolute(relativePath)) throw new Error("Use a project-relative path");
  const root = fs.realpathSync(project.root_path);
  const resolved = path.resolve(root, relativePath);
  const rel = path.relative(root, resolved);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error("Path escapes the selected project");
  }
  // Resolve existing targets to stop symlink escapes.
  let cursor = resolved;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const realCursor = fs.realpathSync(cursor);
  const realRel = path.relative(root, realCursor);
  if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
    throw new Error("Path resolves outside the selected project");
  }
  return resolved;
}
function toProjectRelative(project, absolutePath) {
  return path.relative(fs.realpathSync(project.root_path), absolutePath) || ".";
}
function safeRead(project, relPath) {
  const full = resolveProjectPath(project, relPath);

  const root = fs.realpathSync(project.root_path);
  // Apply protection rules to the real target as well as the requested path:
  // a harmless-looking symlink must not bypass sensitive-file restrictions.
  const realFull = fs.realpathSync(full);
  const realRelative = path.relative(root, realFull);
  if (realRelative === ".." || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
    throw new Error("Path resolves outside the selected project");
  }
  const relative = path.relative(root, full);
  const segments = [...relative.split(path.sep), ...realRelative.split(path.sep)].map(s => s.toLowerCase());
  const baseName = path.basename(realFull).toLowerCase();

  const protectedDirectories = new Set([
    ".git", ".ssh", ".aws", ".gnupg"
  ]);

  if (segments.some(segment => protectedDirectories.has(segment))) {
    throw new Error("Reading files from protected directories is blocked.");
  }

  const safeEnvExamples = new Set([
    ".env.example", ".env.sample", ".env.template"
  ]);

  const isEnvironmentFile =
    /^\.env(?:$|\.)/.test(baseName) &&
    !safeEnvExamples.has(baseName);

  const isSensitiveFile =
    isEnvironmentFile ||
    [".npmrc", ".pypirc", "credentials", "credentials.json",
      "id_rsa", "id_ed25519", "id_ecdsa", "authorized_keys",
      "known_hosts"].includes(baseName) ||
    /\.(pem|key|p12|pfx)$/.test(baseName) ||
    /^secrets?\./.test(baseName);

  if (isSensitiveFile) {
    throw new Error("Reading this potentially sensitive file is blocked.");
  }

  const stat = fs.statSync(realFull);
  if (!stat.isFile()) throw new Error("Requested path is not a file");
  if (stat.size > 512 * 1024) throw new Error("File exceeds 512 KB read limit");

  const data = fs.readFileSync(realFull);

  // Strict UTF-8 validation
  let content;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch (e) {
    throw new Error("File contains invalid UTF-8 sequences and cannot be read reliably.");
  }

  // Detect line endings
  let lineEnding = "LF";
  if (content.includes("\r\n")) {
    lineEnding = "CRLF";
  } else if (content.includes("\r")) {
    lineEnding = "CR";
  }

  // Handle UTF-8 BOM (EF BB BF)
  const hasBOM = data[0] === 0xEF && data[1] === 0xBB && data[2] === 0xBF;
  const strippedContent = hasBOM ? content.slice(1) : content;

  return {
    path: toProjectRelative(project, full),
    content: strippedContent,
    bytes: stat.size,
    lineEnding,
    hasBOM
  };
}
function listTree(project, relPath = ".", depth = 3) {
  const root = resolveProjectPath(project, relPath);
  const ignored = new Set([".git", "node_modules", ".next", "dist", "build", "coverage", ".turbo"]);
  const results = [];
  const maxEntries = 1500;
  function walk(dir, level, prefix) {
    if (results.length >= maxEntries) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch { return; }
    for (const entry of entries) {
      if (results.length >= maxEntries) break;
      if (entry.name.startsWith(".") && [".env", ".ssh"].includes(entry.name)) continue;
      if (ignored.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = toProjectRelative(project, full);
      let isDirectory = entry.isDirectory();
      // Don't follow symlinks.
      if (entry.isSymbolicLink()) {
        results.push({ path: rel, type: "symlink" });
        continue;
      }
      results.push({ path: rel, type: isDirectory ? "directory" : "file" });
      if (isDirectory && level < depth) walk(full, level + 1, `${prefix}${entry.name}/`);
    }
  }
  if (fs.statSync(root).isFile()) return [{ path: toProjectRelative(project, root), type: "file" }];
  walk(root, 0, "");
  return results;
}
function searchProject(project, query, relPath = ".", filePattern = "") {
  const root = resolveProjectPath(project, relPath);
  const ignored = new Set([".git", "node_modules", ".next", "dist", "build", "coverage", ".turbo", ".venv", "venv", "__pycache__"]);
  const matches = [];
  const maxMatches = 50;
  const lowerQuery = query.toLowerCase();

  let regex = null;
  if (query.startsWith("/") && query.lastIndexOf("/") > 0) {
    try {
      const lastSlash = query.lastIndexOf("/");
      const pattern = query.slice(1, lastSlash);
      const flags = query.slice(lastSlash + 1) || "i";
      regex = new RegExp(pattern, flags);
    } catch {
      regex = null;
    }
  }

  function fileMatchesPattern(filename) {
    if (!filePattern) return true;
    if (filePattern.startsWith("*.")) {
      return filename.endsWith(filePattern.slice(1));
    }
    return filename.includes(filePattern);
  }

  function walk(dir, depth) {
    if (matches.length >= maxMatches || depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }

    for (const entry of entries) {
      if (matches.length >= maxMatches) break;
      if (entry.name.startsWith(".") && [".env", ".ssh", ".git"].some(s => entry.name.startsWith(s))) continue;
      if (ignored.has(entry.name)) continue;

      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        if (!fileMatchesPattern(entry.name)) continue;
        try {
          const rel = toProjectRelative(project, full);
          const stat = fs.statSync(full);
          if (stat.size > 512 * 1024) continue;

          const fd = fs.openSync(full, "r");
          const buf = Buffer.alloc(Math.min(512, stat.size));
          fs.readSync(fd, buf, 0, buf.length, 0);
          fs.closeSync(fd);
          if (buf.includes(0)) continue;

          const fileContent = safeRead(project, rel).content;
          const lines = fileContent.split("\n");
          for (let i = 0; i < lines.length; i++) {
            if (matches.length >= maxMatches) break;
            const line = lines[i];
            const isMatch = regex ? regex.test(line) : line.toLowerCase().includes(lowerQuery);
            if (isMatch) {
              matches.push({
                path: rel,
                line: i + 1,
                content: line.trim().slice(0, 200)
              });
            }
          }
        } catch {
          // ignore unreadable/sensitive files
        }
      }
    }
  }

  const stat = fs.statSync(root);
  if (stat.isFile()) {
    try {
      const rel = toProjectRelative(project, root);
      const fileContent = safeRead(project, rel).content;
      const lines = fileContent.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (matches.length >= maxMatches) break;
        const line = lines[i];
        const isMatch = regex ? regex.test(line) : line.toLowerCase().includes(lowerQuery);
        if (isMatch) {
          matches.push({
            path: rel,
            line: i + 1,
            content: line.trim().slice(0, 200)
          });
        }
      }
    } catch {}
  } else {
    walk(root, 0);
  }

  return {
    matches,
    totalMatches: matches.length,
    truncated: matches.length >= maxMatches
  };
}
function createOperation({ projectId, kind, payload, reason }) {
  const project = getProject(projectId);
  if (!project) throw new Error("Project not found");
  const operationId = id();
  const stamp = now();
  db.prepare(`INSERT INTO operations
    (id, project_id, kind, status, payload_json, reason, created_at, updated_at)
    VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)`)
    .run(operationId, projectId, kind, JSON.stringify(payload), reason, stamp, stamp);
  return getOperation(operationId);
}
function getOperation(operationId) {
  const op = db.prepare("SELECT * FROM operations WHERE id = ?").get(operationId);
  if (!op) return null;
  return {
    id: op.id, projectId: op.project_id, kind: op.kind, status: op.status,
    payload: JSON.parse(op.payload_json), reason: op.reason,
    diff: op.kind === "edit" ? createTwoFilesPatch(
      op.payload_json ? (JSON.parse(op.payload_json).path || "file") : "file",
      op.payload_json ? (JSON.parse(op.payload_json).path || "file") : "file",
      JSON.parse(op.payload_json).expectedOldContent ?? "",
      JSON.parse(op.payload_json).content ?? "",
      "current",
      "proposed"
    ) : null,
    result: op.result_json ? JSON.parse(op.result_json) : null,
    createdAt: op.created_at, updatedAt: op.updated_at
  };
}
function setOperation(opId, status, result = null) {
  db.prepare("UPDATE operations SET status=?, result_json=?, updated_at=? WHERE id=?")
    .run(status, result === null ? null : JSON.stringify(result), now(), opId);
}
function executeCommand(command, cwd) {
  return new Promise((resolve) => {
    // Shell is intentional for npm/pnpm scripts. User must approve exact command.
    const child = spawn("/bin/bash", ["-lc", command], {
      cwd, env: { ...process.env, CI: "1" }, timeout: 120_000,
      stdio: ["ignore", "pipe", "pipe"], detached: false
    });
    let stdout = "", stderr = "", truncated = false;
    const limit = 100_000;
    child.stdout.on("data", (chunk) => {
      if (stdout.length < limit) stdout += chunk.toString().slice(0, limit - stdout.length);
      else truncated = true;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < limit) stderr += chunk.toString().slice(0, limit - stderr.length);
      else truncated = true;
    });
    child.on("error", (err) => resolve({ exitCode: -1, stdout, stderr: `${stderr}\n${err.message}`, truncated }));
    child.on("close", (code, signal) => resolve({ exitCode: code ?? -1, signal, stdout, stderr, truncated }));
  });
}

app.get("/api/health", (_req, res) => res.json({ ok: true, version: "0.1.0" }));
app.get("/api/bootstrap", (_req, res) => res.json({ token, version: "0.1.0" }));

app.get("/api/projects", (_req, res) => {
  const projects = db.prepare("SELECT id, name, root_path AS rootPath, created_at AS createdAt FROM projects ORDER BY created_at DESC").all();
  res.json({ projects });
});
app.post("/api/projects", (req, res) => {
  try {
    const { name, rootPath } = req.body || {};
    if (typeof rootPath !== "string" || !path.isAbsolute(rootPath)) return apiError(res, 400, "rootPath must be an absolute path");
    const canonical = fs.realpathSync(rootPath);
    if (!fs.statSync(canonical).isDirectory()) return apiError(res, 400, "rootPath must be a directory");
    const projectName = (typeof name === "string" && name.trim()) ? name.trim().slice(0, 100) : path.basename(canonical);
    const projectId = id();
    db.prepare("INSERT INTO projects (id, name, root_path, created_at) VALUES (?, ?, ?, ?)")
      .run(projectId, projectName, canonical, now());
    res.status(201).json({ project: { id: projectId, name: projectName, rootPath: canonical } });
  } catch (err) {
    apiError(res, 400, err.code === "SQLITE_CONSTRAINT_UNIQUE" ? "This repository is already registered" : err.message);
  }
});
app.get("/api/projects/:id/tree", (req, res) => {
  try {
    const project = getProject(req.params.id);
    if (!project) return apiError(res, 404, "Project not found");
    const depth = Math.max(0, Math.min(Number.parseInt(req.query.depth || "3", 10) || 3, 6));
    res.json({ project: { id: project.id, name: project.name, rootPath: project.root_path }, entries: listTree(project, String(req.query.path || "."), depth) });
  } catch (err) { apiError(res, 400, err.message); }
});
app.post("/api/projects/:id/read", (req, res) => {
  try {
    const project = getProject(req.params.id);
    if (!project) return apiError(res, 404, "Project not found");
    const result = safeRead(project, req.body?.path);
    const body = req.body || {};
    const hasOffset = Object.hasOwn(body, "offset");
    const hasLimit = Object.hasOwn(body, "limit");

    // Preserve the original full-file response for existing clients.
    if (!hasOffset && !hasLimit) return res.json(result);

    const offset = hasOffset ? body.offset : 0;
    const limit = hasLimit ? body.limit : 25000;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return apiError(res, 400, "offset must be a non-negative safe integer");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25000) {
      return apiError(res, 400, "limit must be an integer between 1 and 25000");
    }

    const content = result.content.slice(offset, offset + limit);
    res.json({
      ...result,
      content,
      totalChars: result.content.length,
      offset,
      returnedChars: content.length,
      hasMore: offset + content.length < result.content.length
    });
  } catch (err) { apiError(res, 400, err.message); }
});
app.post("/api/projects/:id/search", (req, res) => {
  try {
    const project = getProject(req.params.id);
    if (!project) return apiError(res, 404, "Project not found");
    const { query, path: relPath = ".", filePattern = "" } = req.body || {};
    if (typeof query !== "string" || !query.trim()) {
      return apiError(res, 400, "query must be a non-empty string");
    }
    const results = searchProject(project, query.trim(), String(relPath || "."), String(filePattern || ""));
    res.json({ project: { id: project.id, name: project.name }, query: query.trim(), ...results });
  } catch (err) { apiError(res, 400, err.message); }
});
app.post("/api/projects/:id/operations/command", (req, res) => {
  const { command, reason = "" } = req.body || {};
  if (typeof command !== "string" || !command.trim() || command.length > 2000) return apiError(res, 400, "command must be a non-empty string up to 2000 characters");
  if (typeof reason !== "string" || reason.length > 500) return apiError(res, 400, "reason must be a string up to 500 characters");
  try {
    const op = createOperation({ projectId: req.params.id, kind: "command", payload: { command: command.trim() }, reason });
    res.status(202).json({ operation: op, message: "Command queued for explicit approval; it has not been executed." });
  } catch (err) { apiError(res, 400, err.message); }
});
app.post("/api/projects/:id/operations/edit", (req, res) => {

  const { path: relPath, reason = "" } = req.body || {};

  let content;

  try {
    content = getTextPayload(
      req.body || {},
      "content",
      "contentBase64"
    );
  } catch (err) {
    return apiError(res, 400, err.message);
  }

  if (typeof relPath !== "string" || typeof content !== "string") return apiError(res, 400, "path and content are required");
  if (content.length > 512 * 1024) return apiError(res, 400, "Proposed file content exceeds 512 KB");
  if (typeof reason !== "string" || reason.length > 500) return apiError(res, 400, "reason must be a string up to 500 characters");
  try {
    const project = getProject(req.params.id);
    if (!project) return apiError(res, 404, "Project not found");
    const full = resolveProjectPath(project, relPath);
    const exists = fs.existsSync(full);
    if (exists && !fs.statSync(full).isFile()) return apiError(res, 400, "Target path is not a file");
    const oldContent = exists ? safeRead(project, relPath).content : null;
    const op = createOperation({
      projectId: project.id, kind: "edit",
      payload: { path: relPath, content, expectedOldContent: oldContent, existedAtProposal: exists },
      reason
    });
    res.status(202).json({ operation: op, message: "Edit queued for explicit approval; no file has been changed." });
  } catch (err) { apiError(res, 400, err.message); }
});
app.post("/api/projects/:id/operations/patch", (req, res) => {

  const {
    path: relativePath,
    reason = ""
  } = req.body || {};

  let patch;

  try {
    patch = getTextPayload(
      req.body || {},
      "patch",
      "patchBase64"
    );
  } catch (err) {
    return apiError(res, 400, err.message);
  }


  if (
    typeof relativePath !== "string" ||
    !relativePath.trim() ||
    relativePath === "." ||
    typeof patch !== "string" ||
    !patch.trim()
  ) {
    return apiError(res, 400, "path and unified diff patch are required");
  }

  if (patch.length > 100_000) {
    return apiError(res, 400, "Patch exceeds the 100 KB limit");
  }

  if (typeof reason !== "string" || reason.length > 500) {
    return apiError(res, 400, "reason must be a string up to 500 characters");
  }

  try {
    const project = getProject(req.params.id);
    if (!project) return apiError(res, 404, "Project not found");

    const fullPath = resolveProjectPath(project, relativePath);

    if (!fs.existsSync(fullPath)) {
      return apiError(
        res,
        404,
        "Target file does not exist. Use create_file for new files."
      );
    }

    if (!fs.statSync(fullPath).isFile()) {
      return apiError(res, 400, "Target path is not a file");
    }

    // Read the exact current contents, subject to safeRead's restrictions.
    const current = safeRead(project, relativePath).content;

    // Apply the patch in memory only. No file is changed at this point.
    // applyPatchWithFallback retries with corrected hunk counts on failure,
    // handling AI-generated patches that have off-by-one @@ line counts.
    const { result: updated } = applyPatchWithFallback(current, patch);

    if (updated === false) {
      return apiError(
        res,
        422,
        "Patch did not match the current file even after hunk-count normalization. " +
        "Read the latest file and propose a corrected patch."
      );
    }


    if (updated === current) {
      return apiError(
        res,
        400,
        "Patch produced no changes. No operation was queued."
      );
    }


    const operation = createOperation({
      projectId: project.id,
      kind: "edit",
      payload: {
        path: relativePath,
        content: updated,
        expectedOldContent: current,
        existedAtProposal: true
      },
      reason
    });

    res.status(202).json({
      approvalRequired: true,
      operationId: operation.id,
      operation,
      message:
        "Patch applied in memory and queued for review. No file has been changed."
    });
  } catch (err) {
    apiError(res, 400, err.message);
  }
});
app.post("/api/projects/:id/operations/create-file", (req, res) => {

  const {
    path: relativePath,
    reason = ""
  } = req.body || {};

  let content;

  try {
    content = getTextPayload(
      req.body || {},
      "content",
      "contentBase64"
    );
  } catch (err) {
    return apiError(res, 400, err.message);
  }


  if (
    typeof relativePath !== "string" ||
    !relativePath.trim() ||
    relativePath === "." ||
    typeof content !== "string"
  ) {
    return apiError(res, 400, "path and complete file content are required");
  }

  if (Buffer.byteLength(content, "utf8") > 512 * 1024) {
    return apiError(res, 400, "New file exceeds the 512 KB limit");
  }

  if (typeof reason !== "string" || reason.length > 500) {
    return apiError(res, 400, "reason must be a string up to 500 characters");
  }

  try {
    const project = getProject(req.params.id);
    if (!project) return apiError(res, 404, "Project not found");

    const fullPath = resolveProjectPath(project, relativePath);

    if (fs.existsSync(fullPath)) {
      return apiError(
        res,
        409,
        "File already exists. Use propose_patch to modify an existing file."
      );
    }

    const operation = createOperation({
      projectId: project.id,
      kind: "edit",
      payload: {
        path: relativePath,
        content,
        expectedOldContent: null,
        existedAtProposal: false
      },
      reason
    });

    res.status(202).json({
      approvalRequired: true,
      operationId: operation.id,
      operation,
      message:
        "New file queued for review. No file has been created."
    });
  } catch (err) {
    apiError(res, 400, err.message);
  }
});
app.get("/api/operations", (req, res) => {
  const status = String(req.query.status || "");
  const allowed = new Set(["pending", "approved", "rejected", "running", "completed", "failed"]);
  const rows = status && allowed.has(status)
    ? db.prepare("SELECT id FROM operations WHERE status=? ORDER BY created_at DESC LIMIT 200").all(status)
    : db.prepare("SELECT id FROM operations ORDER BY created_at DESC LIMIT 200").all();
  res.json({ operations: rows.map(row => getOperation(row.id)) });
});
app.get("/api/operations/:id/status", (req, res) => {
  const operation = getOperation(req.params.id);

  if (!operation) {
    return apiError(res, 404, "Operation not found");
  }

  res.json({
    operation: {
      id: operation.id,
      projectId: operation.projectId,
      kind: operation.kind,
      status: operation.status,
      reason: operation.reason,
      path: operation.payload?.path || null,
      result: operation.result,
      createdAt: operation.createdAt,
      updatedAt: operation.updatedAt
    }
  });
});
app.get("/api/operations/:id", (req, res) => {
  const op = getOperation(req.params.id);
  if (!op) return apiError(res, 404, "Operation not found");
  res.json({ operation: op });
});
app.post("/api/operations/:id/reject", (req, res) => {
  const op = getOperation(req.params.id);
  if (!op) return apiError(res, 404, "Operation not found");
  if (op.status !== "pending") return apiError(res, 409, "Only pending operations can be rejected");
  setOperation(op.id, "rejected", { reason: String(req.body?.reason || "Rejected by user").slice(0, 500) });
  res.json({ operation: getOperation(op.id) });
});
app.post("/api/operations/:id/approve", async (req, res) => {
  const op = getOperation(req.params.id);
  if (!op) return apiError(res, 404, "Operation not found");
  if (op.status !== "pending") return apiError(res, 409, "Only pending operations can be approved");
  const project = getProject(op.projectId);
  if (!project) return apiError(res, 404, "Project not found");
  // Revalidate all paths immediately before executing an approved operation.
  if (op.kind === "command") {
    setOperation(op.id, "running");
    const result = await executeCommand(op.payload.command, fs.realpathSync(project.root_path));
    setOperation(op.id, result.exitCode === 0 ? "completed" : "failed", result);
    return res.json({ operation: getOperation(op.id) });
  }
  if (op.kind === "edit") {
    try {
      const full = resolveProjectPath(project, op.payload.path);
      const existsNow = fs.existsSync(full);
      if (existsNow !== op.payload.existedAtProposal) {
        return apiError(res, 409, "File existence changed since proposal. Reject and submit a fresh edit.");
      }
      if (existsNow) {
        const current = safeRead(project, op.payload.path).content;
        if (current !== op.payload.expectedOldContent) {
          return apiError(res, 409, "File changed since proposal. Reject and submit a fresh edit.");
        }
      }
      setOperation(op.id, "running");
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, op.payload.content, { encoding: "utf8", flag: existsNow ? "w" : "wx" });
      setOperation(op.id, "completed", { path: op.payload.path, bytesWritten: Buffer.byteLength(op.payload.content) });
      return res.json({ operation: getOperation(op.id) });
    } catch (err) {
      setOperation(op.id, "failed", { error: err.message });
      return apiError(res, 400, err.message);
    }
  }
  apiError(res, 400, "Unsupported operation kind");
});

// =========================================================================
// AI Provider Gateway (OmniRoute / Claude Code Provider Interface)
// =========================================================================

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws/bridge" });

const browserTabs = new Set();
const pendingJobs = new Map();
const browserJobQueue = [];
let activeBrowserJobId = null;

function dispatchNextBrowserJob() {
  if (activeBrowserJobId || browserJobQueue.length === 0) return;

  const job = browserJobQueue[0];
  if (!job) return;

  // Model-aware provider matching
  const requestedModel = (job.model || "").toLowerCase();
  let matchedTab = null;

  if (requestedModel.includes("claude") || requestedModel.includes("sonnet") || requestedModel.includes("haiku") || requestedModel.includes("opus")) {
    matchedTab = [...browserTabs].find(t => t.readyState === 1 && t.provider === "claude");
  } else if (requestedModel.includes("gpt") || requestedModel.includes("o1") || requestedModel.includes("o3")) {
    matchedTab = [...browserTabs].find(t => t.readyState === 1 && t.provider === "chatgpt");
  } else if (requestedModel.includes("gemini") || requestedModel.includes("gemma") || requestedModel.includes("google")) {
    matchedTab = [...browserTabs].find(t => t.readyState === 1 && t.provider === "gemini");
  } else if (requestedModel.includes("deepseek") || requestedModel.includes("r1") || requestedModel.includes("v3")) {
    matchedTab = [...browserTabs].find(t => t.readyState === 1 && t.provider === "deepseek");
  }

  // Fallback: select the most recently active tab among all open connections
  const activeTab = matchedTab || [...browserTabs]
    .filter(t => t.readyState === 1)
    .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))[0];

  if (!matchedTab && activeTab && (requestedModel.includes("claude") || requestedModel.includes("gemini") || requestedModel.includes("gemma") || requestedModel.includes("google") || requestedModel.includes("gpt") || requestedModel.includes("deepseek") || requestedModel.includes("r1") || requestedModel.includes("v3"))) {
    console.log(`[LCB Gateway] Note: No connected tab matching model '${requestedModel}', falling back to most recently active tab (${activeTab.provider || "unknown"})`);
  }

  if (!activeTab) return;

  browserJobQueue.shift();
  activeBrowserJobId = job.id;

  console.log(`[LCB Gateway] Dispatching job ${job.id} to browser tab (${activeTab.provider || "unknown"}) (queue remaining: ${browserJobQueue.length})`);
  activeTab.send(JSON.stringify({
    type: "GENERATE_PROMPT",
    id: job.id,
    prompt: job.prompt
  }));
}

wss.on("connection", (ws, req) => {
  ws.lastActiveAt = Date.now();
  ws.provider = "unknown";
  console.log(`[LCB Gateway] Browser tab connected to CLI bridge from ${req.socket.remoteAddress}`);
  browserTabs.add(ws);
  dispatchNextBrowserJob();

  ws.on("message", (raw) => {
    try {
      const data = JSON.parse(raw.toString());
      if (data.type === "CLIENT_HELLO") {
        const ver = data.version || "legacy (<0.2.0)";
        const provider = data.provider || (
          data.url?.includes("claude.ai") ? "claude" : (
            data.url?.includes("gemini") ? "gemini" : (
              data.url?.includes("deepseek") ? "deepseek" : "chatgpt"
            )
          )
        );
        ws.provider = provider;
        ws.lastActiveAt = Date.now();
        console.log(`[LCB Gateway] Received from browser: CLIENT_HELLO version=${ver} (provider: ${provider})`);
        if (!ver.startsWith("0.3.") && !ver.startsWith("0.2.")) {
          console.warn(`[LCB Gateway] ⚠️ Browser tab is running older extension (${ver}). Reload extension in chrome://extensions & refresh your ${provider} tab for best performance.`);
        }
      } else if (data.type === "TAB_ACTIVE") {
        ws.lastActiveAt = Date.now();
        if (data.provider) ws.provider = data.provider;
        console.log(`[LCB Gateway] Active browser tab switched to: ${ws.provider}`);
      } else if (data.type === "RESET_SESSION") {
        globalSessionTracker.reset();
        console.log("[LCB Gateway] Session reset requested by browser tab");
      } else if (data.type === "TAB_CONTEXT_RESET") {
        console.log(`[LCB Gateway] Browser tab (${data.provider || "chatgpt"}) rotated context due to: ${data.reason || "context_window_full"}`);
      } else {
        console.log("[LCB Gateway] Received from browser:", data.type, data.id);
      }
      handleBrowserEvent(data);
    } catch (err) {
      console.warn("[LCB Gateway] Failed to parse message from browser:", err);
    }
  });

  ws.on("close", () => {
    console.log(`[LCB Gateway] Browser tab disconnected (${ws.provider || "unknown"})`);
    browserTabs.delete(ws);
  });
});

function handleBrowserEvent(data) {
  const { type, id, text, error } = data;
  if (!id) return;

  const job = pendingJobs.get(id);
  if (!job) return;

  if (type === "STREAM_CHUNK") {
    const chunkText = typeof text === "string" ? text : "";
    const cleanChunk = deduplicateChunk(job.bufferedText, chunkText);

    if (cleanChunk) {
      job.outputChars += cleanChunk.length;
      job.bufferedText += cleanChunk;

      if (job.stream) {
        forwardStreamChunks(job);
      }
    }
  } else if (type === "STREAM_DONE") {
    clearTimeout(job.timeout);
    pendingJobs.delete(id);
    if (id === activeBrowserJobId) {
      activeBrowserJobId = null;
      dispatchNextBrowserJob();
    }
    const { text: cleanText, toolCalls } = parseToolCallsFromText(job.bufferedText);
    console.log(`[LCB Gateway] Job ${id} STREAM_DONE: stream=${job.stream}, outputChars=${job.outputChars}, bufferedLength=${job.bufferedText.length}, parsedTools=${toolCalls.length}`);
    if (toolCalls.length > 0) {
      console.log(`[LCB Gateway] Job ${id} Tool calls: ${JSON.stringify(toolCalls)}`);
    } else {
      const hasToolMarker = /<tool_call|<escape|BEGIN_LOCAL_TOOL_REQUEST|```(?:tool_call|tool)/i.test(job.bufferedText);
      if (hasToolMarker) {
        console.warn(`[LCB Gateway] ⚠️ Truncation / parse warning for job ${id}: tool marker detected but 0 valid tools parsed. Full buffered response (${job.bufferedText.length} chars):\n${job.bufferedText}`);
      }
      console.log(`[LCB Gateway] Job ${id} Response text sample: ${(cleanText || job.bufferedText).slice(0, 150).replace(/\n/g, " ")}`);
    }

    if (job.stream) {
      if (toolCalls.length > 0) {
        // Close text block if it was opened
        if (job.textBlockStarted && !job.textBlockStopped) {
          job.res.write(`event: content_block_stop\ndata: ${JSON.stringify({
            type: "content_block_stop",
            index: job.textBlockIndex
          })}\n\n`);
          job.textBlockStopped = true;
        }

        // Emit each tool_use block
        for (const tc of toolCalls) {
          const toolIndex = job.blockIndex++;
          const toolUseId = `toolu_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
          job.res.write(`event: content_block_start\ndata: ${JSON.stringify({
            type: "content_block_start",
            index: toolIndex,
            content_block: { type: "tool_use", id: toolUseId, name: tc.name, input: {} }
          })}\n\n`);

          job.res.write(`event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: toolIndex,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(tc.input) }
          })}\n\n`);

          job.res.write(`event: content_block_stop\ndata: ${JSON.stringify({
            type: "content_block_stop",
            index: toolIndex
          })}\n\n`);
        }

        job.res.write(`event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: { output_tokens: Math.max(1, Math.ceil(job.bufferedText.length / 4)) }
        })}\n\n`);

        job.res.write(`event: message_stop\ndata: ${JSON.stringify({
          type: "message_stop"
        })}\n\n`);
        job.res.end();
      } else {
        // No valid tool calls parsed.
        // Truncation Shield: If bufferedText contains an unclosed or broken <tool_call> marker,
        // do NOT dump raw broken XML into Claude Code's text stream.
        const hasUnclosedToolMarker = /<tool_call|<escape|BEGIN_LOCAL_TOOL_REQUEST|```(?:tool_call|tool)/i.test(job.bufferedText);

        let textToEmit = "";
        if (hasUnclosedToolMarker) {
          // Only emit the clean conversational text that preceded the broken tool call marker
          if (cleanText.length > job.streamedTextLength) {
            textToEmit = cleanText.slice(job.streamedTextLength);
          } else if (!job.textBlockStarted && !cleanText) {
            textToEmit = "The model output was truncated prematurely before completing the tool call. Please retry with a smaller change or start a fresh turn.";
          }
        } else if (job.streamedTextLength < job.bufferedText.length) {
          textToEmit = job.bufferedText.slice(job.streamedTextLength);
        }

        if (textToEmit) {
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
            delta: { type: "text_delta", text: textToEmit }
          })}\n\n`);
        }

        // If no text was sent at all, emit empty text block
        if (!job.textBlockStarted) {
          job.textBlockStarted = true;
          job.textBlockIndex = job.blockIndex++;
          job.res.write(`event: content_block_start\ndata: ${JSON.stringify({
            type: "content_block_start",
            index: job.textBlockIndex,
            content_block: { type: "text", text: "" }
          })}\n\n`);
        }

        if (!job.textBlockStopped) {
          job.res.write(`event: content_block_stop\ndata: ${JSON.stringify({
            type: "content_block_stop",
            index: job.textBlockIndex
          })}\n\n`);
          job.textBlockStopped = true;
        }

        job.res.write(`event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: Math.max(1, Math.ceil(job.outputChars / 4)) }
        })}\n\n`);

        job.res.write(`event: message_stop\ndata: ${JSON.stringify({
          type: "message_stop"
        })}\n\n`);
        job.res.end();
      }
    } else {
      if (toolCalls.length > 0) {
        const content = [];
        if (cleanText) {
          content.push({ type: "text", text: cleanText });
        }
        for (const tc of toolCalls) {
          content.push({
            type: "tool_use",
            id: `toolu_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
            name: tc.name,
            input: tc.input
          });
        }
        job.res.json({
          id: `msg_${id}`,
          type: "message",
          role: "assistant",
          content,
          model: job.model,
          stop_reason: "tool_use",
          usage: {
            input_tokens: Math.max(1, Math.ceil(job.prompt.length / 4)),
            output_tokens: Math.max(1, Math.ceil(job.bufferedText.length / 4))
          }
        });
      } else {
        const hasUnclosedToolMarker = /<tool_call|<escape|BEGIN_LOCAL_TOOL_REQUEST|```(?:tool_call|tool)/i.test(job.bufferedText);
        const nonStreamingText = hasUnclosedToolMarker
          ? (cleanText || "The model output was truncated prematurely before completing the tool call.")
          : (cleanText || job.bufferedText);
        job.res.json({
          id: `msg_${id}`,
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: nonStreamingText }],
          model: job.model,
          stop_reason: "end_turn",
          usage: {
            input_tokens: Math.max(1, Math.ceil(job.prompt.length / 4)),
            output_tokens: Math.max(1, Math.ceil(job.bufferedText.length / 4))
          }
        });
      }
    }
  } else if (type === "STREAM_ERROR") {
    clearTimeout(job.timeout);
    pendingJobs.delete(id);
    if (id === activeBrowserJobId) {
      activeBrowserJobId = null;
      dispatchNextBrowserJob();
    }
    if (!job.res.headersSent) {
      job.res.status(502).json({ error: { type: "api_error", message: error || "Browser stream failed" } });
    } else {
      job.res.end();
    }
  }
}

app.get(["/v1/models", "/models"], (_req, res) => {
  res.json({
    object: "list",
    data: [
      { id: "claude-sonnet-4-6", object: "model", created: 1760000000, owned_by: "anthropic" },
      { id: "claude-opus-4-8", object: "model", created: 1760000000, owned_by: "anthropic" },
      { id: "claude-3-7-sonnet-20250219", object: "model", created: 1740000000, owned_by: "anthropic" },
      { id: "claude-3-5-sonnet-20241022", object: "model", created: 1729555200, owned_by: "anthropic" },
      { id: "claude-3-5-haiku-20241022", object: "model", created: 1729555200, owned_by: "anthropic" },
      { id: "chatgpt-4o", object: "model", created: 1715555200, owned_by: "openai" },
      { id: "deepseek-chat", object: "model", created: 1735000000, owned_by: "deepseek" },
      { id: "deepseek-reasoner", object: "model", created: 1737000000, owned_by: "deepseek" },
      { id: "deepseek-r1", object: "model", created: 1737000000, owned_by: "deepseek" },
      { id: "deepseek-v3", object: "model", created: 1735000000, owned_by: "deepseek" }
    ]
  });
});

app.post(["/api/session/reset", "/v1/session/reset"], (req, res) => {
  globalSessionTracker.reset();
  console.log("[LCB Gateway] Session reset requested via HTTP endpoint");
  res.json({ ok: true, message: "Session reset" });
});

app.post(["/v1/messages", "/messages"], (req, res) => {
  const isStreaming = req.body?.stream === true;
  const model = req.body?.model || "claude-sonnet-4-6";
  const messages = req.body?.messages || [];
  const tools = req.body?.tools || [];

  const repeatFirstPrompt = process.env.REPEAT_FIRST_PROMPT_FEATURE === "true";
  const isFirstPrompt = globalSessionTracker.isFirstPrompt(req);
  const prompt = formatMessagesForPrompt(req.body || {}, { isFirstPrompt, repeatFirstPrompt });

  const lastTurn = messages[messages.length - 1];
  const lastTurnText = extractMessageText(lastTurn?.content || "");
  console.log(`[LCB Gateway] POST /v1/messages: turns=${messages.length}, toolsCount=${tools.length}, stream=${isStreaming}, model=${model}, isFirstPrompt=${isFirstPrompt}, repeatFeature=${repeatFirstPrompt}`);
  console.log(`[LCB Gateway] Last turn role=${lastTurn?.role}, text preview: ${lastTurnText.slice(0, 150).replace(/\n/g, " ")}`);
  if (messages.length > 25) {
    console.log(`[LCB Gateway] ℹ️ Conversation has reached ${messages.length} turns. If browser response slows down, click '+ New chat' in ChatGPT to reset thread context.`);
  }

  if (!prompt) {
    console.log("[LCB Gateway] Rejecting /v1/messages: prompt empty");
    return res.status(400).json({ error: { type: "invalid_request_error", message: "Messages content is required" } });
  }

  const jobId = id();

  // 1. Fast-path Claude Code session title generation:
  // Claude Code passes <session>... Write the title ...
  if (lastTurnText.includes("<session>") && /title/i.test(lastTurnText)) {
    console.log("[LCB Gateway] Fast-pathing session title generation without browser tab");
    const titleText = "Coding Session";
    if (isStreaming) {
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.write(`event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: `msg_${jobId}`,
          type: "message",
          role: "assistant",
          content: [],
          model,
          stop_reason: null,
          usage: { input_tokens: 5, output_tokens: 2 }
        }
      })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" }
      })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: titleText }
      })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({
        type: "content_block_stop",
        index: 0
      })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 2 }
      })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({
        type: "message_stop"
      })}\n\n`);
      return res.end();
    } else {
      return res.json({
        id: `msg_${jobId}`,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: titleText }],
        model,
        stop_reason: "end_turn",
        usage: { input_tokens: 5, output_tokens: 2 }
      });
    }
  }

  // 2. Fast-path Claude Code suggestion mode (autocomplete ghost text):
  if (lastTurnText.includes("[SUGGESTION MODE:")) {
    console.log("[LCB Gateway] Fast-pathing autocomplete suggestion without browser tab");
    if (isStreaming) {
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.write(`event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: `msg_${jobId}`,
          type: "message",
          role: "assistant",
          content: [],
          model,
          stop_reason: null,
          usage: { input_tokens: 5, output_tokens: 0 }
        }
      })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" }
      })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({
        type: "content_block_stop",
        index: 0
      })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 0 }
      })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({
        type: "message_stop"
      })}\n\n`);
      return res.end();
    } else {
      return res.json({
        id: `msg_${jobId}`,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "" }],
        model,
        stop_reason: "end_turn",
        usage: { input_tokens: 5, output_tokens: 0 }
      });
    }
  }

  // 3. Fast-path Claude Code conversation compaction (/compact & autocompact):
  if (isCompactionRequest(lastTurnText, prompt)) {
    console.log("[LCB Gateway] Fast-pathing conversation compaction locally without blocking browser");
    const summaryText = generateConversationSummary(messages);
    if (isStreaming) {
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.write(`event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: `msg_${jobId}`,
          type: "message",
          role: "assistant",
          content: [],
          model,
          stop_reason: null,
          usage: { input_tokens: 100, output_tokens: Math.max(1, Math.ceil(summaryText.length / 4)) }
        }
      })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" }
      })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: summaryText }
      })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({
        type: "content_block_stop",
        index: 0
      })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: Math.max(1, Math.ceil(summaryText.length / 4)) }
      })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({
        type: "message_stop"
      })}\n\n`);
      return res.end();
    } else {
      return res.json({
        id: `msg_${jobId}`,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: summaryText }],
        model,
        stop_reason: "end_turn",
        usage: { input_tokens: 100, output_tokens: Math.max(1, Math.ceil(summaryText.length / 4)) }
      });
    }
  }

  // Find an active browser connection
  let activeTab = null;
  for (const tab of browserTabs) {
    if (tab.readyState === 1) { // WebSocket.OPEN
      activeTab = tab;
      break;
    }
  }

  if (!activeTab) {
    console.warn("[LCB Gateway] No active browser tab connected");
    return res.status(503).json({
      error: {
        type: "api_error",
        message: "No connected browser tab found. Please open ChatGPT, Claude, Gemini, or DeepSeek in your browser with Local Coding Bridge extension enabled."
      }
    });
  }
  console.log(`[LCB Gateway] Created job ${jobId}, sending GENERATE_PROMPT to browser tab`);

  if (isStreaming) {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");

    res.write(`event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: `msg_${jobId}`,
        type: "message",
        role: "assistant",
        content: [],
        model,
        stop_reason: null,
        usage: { input_tokens: Math.max(1, Math.ceil(prompt.length / 4)), output_tokens: 0 }
      }
    })}\n\n`);
  }

  const timeout = setTimeout(() => {
    if (pendingJobs.has(jobId)) {
      pendingJobs.delete(jobId);
      if (jobId === activeBrowserJobId) {
        activeBrowserJobId = null;
        dispatchNextBrowserJob();
      }
      if (!res.headersSent) {
        res.status(504).json({ error: { type: "api_error", message: "Timed out waiting for response from browser tab" } });
      } else {
        res.end();
      }
    }
  }, 180_000);

  pendingJobs.set(jobId, {
    id: jobId,
    res,
    stream: isStreaming,
    model,
    prompt,
    bufferedText: "",
    streamedTextLength: 0,
    textBlockStarted: false,
    textBlockStopped: false,
    textBlockIndex: 0,
    blockIndex: 0,
    outputChars: 0,
    timeout
  });

  res.on("close", () => {
    if (!res.writableEnded && pendingJobs.has(jobId)) {
      clearTimeout(timeout);
      pendingJobs.delete(jobId);
      if (jobId === activeBrowserJobId) {
        activeBrowserJobId = null;
        dispatchNextBrowserJob();
      }
    }
  });

  browserJobQueue.push({
    id: jobId,
    prompt,
    model: req.body?.model || ""
  });
  dispatchNextBrowserJob();
});

const host = "127.0.0.1";
const port = Number(process.env.PORT || 4317);
server.listen(port, host, () => {
  console.log(`Local Coding Bridge running at http://${host}:${port}`);
  console.log(`Extension token stored at ${TOKEN_PATH}`);
  console.log("Keep this server bound to 127.0.0.1; do not expose it to the network.");
});
