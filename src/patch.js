/**
 * Parses a unified diff patch into structured hunks.
 */
function parsePatchSegments(patchText) {
  const rawLines = patchText.split("\n");
  if (rawLines.at(-1) === "") rawLines.pop();

  const segments = [];
  let current = null;

  for (const line of rawLines) {
    if (line.startsWith("@@ ")) {
      current = { kind: "hunk", lines: [line] };
      segments.push(current);
    } else if (
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("diff ") ||
      line.startsWith("index ") ||
      line.startsWith("new file") ||
      line.startsWith("deleted file") ||
      line.startsWith("old mode") ||
      line.startsWith("new mode")
    ) {
      if (!current || current.kind !== "header") {
        current = { kind: "header", lines: [] };
        segments.push(current);
      }
      current.lines.push(line);
    } else if (current) {
      current.lines.push(line);
    } else {
      current = { kind: "header", lines: [line] };
      segments.push(current);
    }
  }

  return segments;
}

/**
 * Extracts hunk data with lenient line-count verification.
 * We allow the AI's stated count to be slightly off as long as the content is found.
 */
function parseHunksLenient(patchText) {
  const segments = parsePatchSegments(patchText);
  const hunks = [];

  for (const segment of segments) {
    if (segment.kind !== "hunk") continue;

    const [header, ...body] = segment.lines;
    const match = header.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);

    if (!match) continue;

    const oldStart = Number(match[1]);
    const oldLines = [];
    const newLines = [];

    for (const line of body) {
      if (line.startsWith(" ")) {
        oldLines.push(line.slice(1));
        newLines.push(line.slice(1));
      } else if (line.startsWith("-")) {
        oldLines.push(line.slice(1));
      } else if (line.startsWith("+")) {
        newLines.push(line.slice(1));
      } else if (line.startsWith("\\")) {
        // metadata ignored
      }
    }

    hunks.push({ oldStart, oldLines, newLines });
  }

  if (hunks.length === 0) {
    throw new Error("Patch contains no valid hunks.");
  }

  return hunks;
}

function normalize(line) {
  return (line || "").trim().replace(/\s+/g, " ");
}

/**
 * The Intent Engine: Tries multiple strategies to find the correct location
 * of a patch hunk, prioritizing accuracy but allowing for "minute issues".
 */
export function applyPatchWithIntent(current, patchText, options = {}) {
  const { lineEnding = "LF" } = options;

  if (typeof current !== "string" || typeof patchText !== "string") {
    return { result: false, reason: "Inputs must be strings." };
  }

  const sourceLines = current.split("\n");
  const hunks = parseHunksLenient(patchText);
  const edits = [];

  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i];
    const candidates = [];

    // STRATEGY 1: Exact Match (Fast path)
    for (let start = 0; start <= sourceLines.length - hunk.oldLines.length; start++) {
      const slice = sourceLines.slice(start, start + hunk.oldLines.length);
      if (hunk.oldLines.every((line, idx) => line === slice[idx])) {
        candidates.push({ start, score: 100, method: "exact" });
      }
    }

    // STRATEGY 2: Normalized Match (Ignore whitespace/indentation)
    if (candidates.length === 0) {
      for (let start = 0; start <= sourceLines.length - hunk.oldLines.length; start++) {
        const slice = sourceLines.slice(start, start + hunk.oldLines.length);
        if (hunk.oldLines.every((line, idx) => normalize(line) === normalize(slice[idx]))) {
          candidates.push({ start, score: 80, method: "normalized" });
        }
      }
    }

    // STRATEGY 3: Intent-Based Anchor Search
    if (candidates.length === 0 && hunk.oldLines.length > 0) {
      const anchor = hunk.oldLines.find(l => l.trim().length > 10) || hunk.oldLines[0];
      for (let start = 0; start < sourceLines.length; start++) {
        if (normalize(sourceLines[start]) === normalize(anchor)) {
          const windowSize = hunk.oldLines.length;
          for (let offset = -windowSize; offset <= windowSize; offset++) {
            const potentialStart = start + offset;
            if (potentialStart < 0 || potentialStart + windowSize > sourceLines.length) continue;

            const slice = sourceLines.slice(potentialStart, potentialStart + windowSize);
            const matchCount = hunk.oldLines.filter((line, idx) =>
              normalize(line) === normalize(slice[idx])
            ).length;

            if (matchCount === hunk.oldLines.length) {
              candidates.push({ start: potentialStart, score: 50, method: "anchor" });
            }
          }
        }
      }
    }

    if (candidates.length === 0) {
      return {
        result: false,
        error: "INTENT_NOT_FOUND",
        details: {
          hunkIndex: i,
          suggestion: "I couldn't find the code block you're trying to edit. Please re-read the file and provide a patch with more unique context."
        }
      };
    }

    // Multiple anchor occurrences can discover the same starting position.
    // Deduplicate positions before determining whether the patch is ambiguous.
    const uniqueCandidates = [...new Map(
      candidates.map(candidate => [candidate.start, candidate])
    ).values()];

    uniqueCandidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return Math.abs(a.start - hunk.oldStart) - Math.abs(b.start - hunk.oldStart);
    });
    candidates.splice(0, candidates.length, ...uniqueCandidates);

    if (candidates.length > 1 &&
        candidates[0].score === candidates[1].score) {
      return {
        result: false,
        error: "PATCH_AMBIGUOUS",
        details: {
          hunkIndex: i,
          matchLocations: candidates.map(c => c.start),
          suggestion: "The change is too ambiguous. Please provide more specific context."
        }
      };
    }

    const best = candidates[0];
    edits.push({
      start: best.start,
      end: best.start + hunk.oldLines.length,
      newLines: hunk.newLines,
      method: best.method
    });
  }

  edits.sort((a, b) => a.start - b.start);
  for (let i = 1; i < edits.length; i++) {
    if (edits[i].start < edits[i - 1].end) {
      return { result: false, error: "PATCH_OVERLAP", reason: "Hunks overlap." };
    }
  }

  const resultLines = [...sourceLines];
  for (const edit of [...edits].reverse()) {
    resultLines.splice(edit.start, edit.end - edit.start, ...edit.newLines);
  }

  const actualOutput = lineEnding === "CRLF" ? resultLines.join("\r\n") :
                      lineEnding === "CR" ? resultLines.join("\r") :
                      resultLines.join("\n");

  if (actualOutput === current) {
    return { result: false, reason: "Patch produced no changes." };
  }

  return {
    result: actualOutput,
    method: edits.some(e => e.method !== "exact") ? "intent-based" : "exact"
  };
}

export function applyPatchWithFallback(current, patchText) {
  const res = applyPatchWithIntent(current, patchText);
  if (res.result === false) {
    return { result: false, reason: res.reason || res.error };
  }
  return { result: res.result };
}
