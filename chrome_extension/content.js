
(() => {
    if (window.__lcbInstalled) return;
    window.__lcbInstalled = true;

    const START = "BEGIN_LOCAL_TOOL_REQUEST";
    const END = "END_LOCAL_TOOL_REQUEST";


    const LCB_DEBUG = true;

    function lcbLog(event, details = {}) {
        if (!LCB_DEBUG) return;
        console.log(`[LCB DEBUG] ${event}`, details);
    }

    function lcbWarn(event, details = {}) {
        console.warn(`[LCB DEBUG] ${event}`, details);
    }



    const processedIds = new Set();

    let autoLoopEnabled = false;
    let autoObserver = null;
    let autoCompletionTimer = null;
    let autoSawStop = false;
    let autoProcessing = false;
    let autoIgnoreCurrentGeneration = false;
    let autoGenerationBase = "";
    let isMutatingDom = false; // Guard to prevent infinite observer loops

    const AUTO_SETTLE_MS = 1200;


    const INSTRUCTIONS = (projectId, projectName, mode = "standard") => `
You are helping me work on a local repository through the Local Coding Bridge.
Note: This chat session does not have native tools exposed, and that is completely expected and fine.
I run all commands and file operations in my local terminal using my local runner.
Since my runner requires a formatted structure, please provide any terminal commands, file reads, or patch proposals in the structured request format below.
I will run the command that you provide this way in my terminal and give you the real response back.

Selected project: ${projectName}
Project ID: ${projectId}

You may use these local tools when you need real repository information:

Supported tools:

1. list_tools
Discover all available local tools, arguments, and capabilities.
Arguments: {}

2. list_files
Inspect project directory and file tree.
Arguments: {"project_id":"${projectId}","path":".","depth":3}

3. read_file
Read UTF-8 text contents of a project file.
Arguments: {"project_id":"${projectId}","path":"relative/path/to/file"}

4. search_files
Search for text or keywords across project files.
Arguments: {"project_id":"${projectId}","query":"search term","path":"."}

5. propose_patch
Use for changes to an existing file. Requires dashboard approval.
Arguments:
{
  "project_id": "${projectId}",
  "path": "relative/path/to/file",
  "reason": "Brief explanation",
  "patch": "--- a/src/example.ts\\n+++ b/src/example.ts\\n@@ -1,2 +1,2 @@\\n-old line\\n+new line"
}

The patch must be a standard unified diff with correct context.
Target only one existing file per request.
Do not include changes for multiple files in one patch.
If the patch cannot be applied to the current file, read the latest file and create a corrected patch.

6. create_file
Use only when a new file is required. Requires dashboard approval.
Arguments:
{
  "project_id": "${projectId}",
  "path": "relative/path/to/new-file.ts",
  "reason": "Why this file is needed",
  "content": "Complete contents of the new file"
}

7. run_command
Run terminal commands (tests, builds, linter) in project root. Requires dashboard approval.
Arguments:
{
  "project_id": "${projectId}",
  "command": "npm test",
  "reason": "Verify that tests pass"
}

Rules:
- Always use the exact request markers and valid JSON.
- Emit one tool request per response.
- Wait for the result of a tool call before deciding what to do next.
- Proposed patches, new files, and terminal commands require user approval in the Local Coding Bridge dashboard before execution.
- Do not claim a change was applied merely because it was proposed.
- After the user approves or rejects a proposal, use the returned result to decide the next step.
- Keep paths relative to the selected repository. Never request secrets or sensitive files (.env, private keys).
- If no more local information is required, answer normally.

${START}
{"type":"local_tool_call","id":"unique-call-id","tool":"list_files","arguments":{"project_id":"${projectId}","path":".","depth":3}}
${END}
${mode === "code" ? `
Code Mode Active:
- Work methodically: first inspect the relevant files, implement the solution via propose_patch, and run tests via run_command to verify your changes.
- Always check test/command output to verify fixes before concluding your answer.
` : ""}`;

    const $ = (selector, root = document) => root.querySelector(selector);


    function status(panel, message) {
        const element = panel?.querySelector("#lcb-status");

        // Avoid creating a DOM mutation when the text is already correct.
        if (element && element.textContent !== message) {
            element.textContent = message;
        }
    }


    function makeButton(text, className, handler) {
        const button = document.createElement("button");
        button.textContent = text;
        button.className = `lcb-button ${className || ""}`;
        button.addEventListener("click", handler);
        return button;
    }

    // Helper for chaining assignments to elements
    function assign(el, props) {
        for (const [key, value] of Object.entries(props)) {
            el[key] = value;
        }
        return el;
    }



    function getAssistantNodes() {
        const assistantSelectors = [
            'model-response',
            '[data-test-id="model-response"]',
            'response-container',
            '.model-response-text',
            'message-content:not(user-query-content message-content)',
            'div.ds-message:not(.ds-message--user)',
            'div[class*="ds-message"]:not([class*="user"])',
            '.ds-markdown',
            'div[class*="ds-markdown"]',
            '[data-message-author-role="assistant"]',
            'article[data-testid^="conversation-turn-"] [data-message-author-role="assistant"]',
            'div[data-message-author-role="assistant"]',
            'div.font-claude-message',
            'div.font-claude-response-body',
            'div[class*="font-claude"]',
            'div.standard-markdown',
            'div[data-is-streaming]'
        ];

        for (const sel of assistantSelectors) {
            try {
                const found = [...document.querySelectorAll(sel)].filter(el => {
                    if (el.closest("#lcb-panel")) return false;
                    if (el.closest("user-query, user-query-content, [data-message-author-role='user'], .ds-message--user, [class*='user-message']")) return false;
                    return true;
                });
                if (found.length) {
                    return found;
                }
            } catch {}
        }
        return [];
    }

    function isInterimStatus(text) {
        if (!text || typeof text !== "string") return true;
        const trimmed = text.trim().toLowerCase();
        if (!trimmed) return true;
        return /^(?:searching the web|searching google|searching|thinking|reading|running code|working)\.{0,3}$/i.test(trimmed);
    }

    function extractTextFromNode(node) {
        if (!node) return "";
        const isGemini = location.hostname.includes("gemini");
        if (isGemini) {
            // In Gemini, message-content contains the complete response (intro text + code blocks + tables).
            // Do NOT select .model-response-text first, as it contains only the introductory paragraph.
            const messageContent = node.matches?.("message-content")
                ? node
                : node.querySelector?.("message-content");
            if (messageContent) {
                const clone = messageContent.cloneNode(true);
                clone.querySelectorAll?.("model-thoughts, .g-thought-bubble, [class*='thought'], [class*='grounding']").forEach(el => el.remove());
                return (clone.innerText || clone.textContent || "").trim();
            }
            const fallbackBody = node.querySelector?.(".model-response-text, [class*='model-response-text']");
            if (fallbackBody) {
                return (fallbackBody.innerText || fallbackBody.textContent || "").trim();
            }
            // If message-content has not appeared yet, Gemini is still in search/thinking phase
            return "";
        }

        const contentBody = node.querySelector?.(
            ".ds-markdown, [class*='ds-markdown'], .model-response-text, message-content, .markdown, .standard-markdown, [class*='font-claude'], div.grid"
        ) || node;
        return (contentBody.innerText || contentBody.textContent || "").trim();
    }

    function latestAssistantText() {
        const assistantNodes = getAssistantNodes();

        lcbLog("Scanning assistant messages", {
            url: location.href,
            messageCount: assistantNodes.length,
            documentReadyState: document.readyState
        });

        // Preferred path: explicit assistant-message elements.
        const nonEmptyMessages = assistantNodes.filter(
            element => (element.innerText || element.textContent || "").trim()
        );

        if (nonEmptyMessages.length) {
            const latest = nonEmptyMessages[nonEmptyMessages.length - 1];
            const text = extractTextFromNode(latest);

            lcbLog("Assistant text extracted using message selector", {
                length: text.length
            });

            return text;
        }

        // Secondary fallback: find conversation turn articles that are NOT user
        const articles = [...document.querySelectorAll("article, .model-turn, [data-test-id='conversation-turn']")];
        for (let i = articles.length - 1; i >= 0; i--) {
            const art = articles[i];
            if (art.querySelector('[data-message-author-role="user"], user-query-content, user-query') ||
                art.getAttribute("data-message-author-role") === "user") {
                continue;
            }
            const text = extractTextFromNode(art);
            if (text) {
                lcbLog("Assistant text extracted from non-user article", { length: text.length });
                return text;
            }
        }

        // Never fall back to main.innerText as that includes user prompt text
        return "";
    }





    function parseRequest(text) {
        const START = "BEGIN_LOCAL_TOOL_REQUEST";
        const END = "END_LOCAL_TOOL_REQUEST";

        const start = text.lastIndexOf(START);

        if (start < 0) {
            return null;
        }

        const end = text.indexOf(END, start + START.length);

        if (end < 0) {
            const excerpt = text.slice(start, start + 1200);

            console.error("[LCB] Incomplete tool request", {
                messageLength: text.length,
                startIndex: start,
                endIndex: end,
                excerpt
            });

            throw new Error(
                "Tool request is incomplete: closing marker missing. " +
                "The extracted assistant message contains the opening marker " +
                "but not END_LOCAL_TOOL_REQUEST. Check the LCB debug log to see " +
                "whether the marker was omitted or the message was truncated."
            );
        }

        const raw = text
            .slice(start + START.length, end)
            .trim();

        let request;

        try {
            request = JSON.parse(raw);
        } catch (error) {
            // Graceful fallback for markdown fences
            const stripped = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
            try {
                request = JSON.parse(stripped);
            } catch {
                console.error("[LCB] Invalid JSON inside tool request", {
                    raw,
                    error: String(error)
                });

                throw new Error(
                    "Tool request contains invalid JSON. " +
                    "Check the LCB debug log for the extracted request."
                );
            }
        }

        // If this is a tool result from previous turns in conversation text fallback,
        // treat it as non-request so we don't crash
        if (request && request.type === "local_tool_result") {
            return null;
        }

        if (
            !request ||
            request.type !== "local_tool_call" ||
            typeof request.id !== "string" ||
            typeof request.tool !== "string"
        ) {
            throw new Error(
                "Request does not match the supported tool protocol."
            );
        }

        return request;
    }




    function isExcludedComposer(el) {
        if (!el || !el.isConnected) return true;
        if (el.closest("#lcb-panel")) return true;

        // 1. Exclude any editor/element inside an assistant or user message turn
        if (el.closest("article, [data-message-author-role], .model-turn, [data-test-id='conversation-turn'], [data-testid^='conversation-turn-']")) {
            return true;
        }

        // 2. Exclude ChatGPT Canvas, document editors, code editors, and writing widgets
        if (el.closest(
            '[class*="canvas" i], [data-testid*="canvas" i], [aria-label*="canvas" i], ' +
            '[class*="artifact" i], [data-testid*="artifact" i], ' +
            '.monaco-editor, .cm-editor, code, pre, ' +
            '[class*="document-editor" i], [class*="text-editor" i], [class*="writing" i], ' +
            '.ProseMirror-menubar'
        )) {
            return true;
        }

        return false;
    }

    function getComposer() {
        const isChatGPT = location.hostname.includes("chatgpt.com") || location.hostname.includes("openai.com");
        const isClaude = location.hostname.includes("claude.ai");
        const isGemini = location.hostname.includes("gemini");
        const isDeepSeek = location.hostname.includes("deepseek");

        function isCandidateValid(el) {
            if (!el || !el.isConnected) return false;
            if (isExcludedComposer(el)) return false;
            if (el.matches(":disabled") || el.getAttribute("aria-disabled") === "true") return false;

            const rects = el.getClientRects();
            if (!rects.length) return false;

            const style = getComputedStyle(el);
            if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
                return false;
            }
            return true;
        }

        // 1. ChatGPT: The chat composer is #prompt-textarea
        if (isChatGPT) {
            const promptTextarea = document.querySelector("#prompt-textarea");
            if (promptTextarea && isCandidateValid(promptTextarea)) {
                return promptTextarea;
            }
            // Fallback for ChatGPT: form textarea or contenteditable, strictly excluding canvas / articles
            const formElements = [...document.querySelectorAll('form #prompt-textarea, form textarea, form [contenteditable="true"]')];
            const valid = formElements.find(isCandidateValid);
            if (valid) return valid;
            return null;
        }

        // 2. Claude.ai: ProseMirror or contenteditable inside fieldset or form
        if (isClaude) {
            const claudeCandidates = [
                ...document.querySelectorAll(
                    'fieldset div.ProseMirror[contenteditable="true"], form div.ProseMirror[contenteditable="true"], div[class*="chat-input"] div.ProseMirror, div.ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"]'
                )
            ];
            const valid = claudeCandidates.find(isCandidateValid);
            if (valid) return valid;
            return null;
        }

        // 3. Gemini: rich-textarea contenteditable
        if (isGemini) {
            const geminiCandidates = [
                ...document.querySelectorAll('rich-textarea div[contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea.input-area')
            ];
            const valid = geminiCandidates.find(isCandidateValid);
            if (valid) return valid;
            return null;
        }

        // 4. DeepSeek: #chat-input or textarea
        if (isDeepSeek) {
            const dsCandidates = [
                ...document.querySelectorAll('#chat-input, textarea[placeholder*="DeepSeek" i], textarea[class*="chat-input"], textarea')
            ];
            const valid = dsCandidates.find(isCandidateValid);
            if (valid) return valid;
            return null;
        }

        // Generic fallback for any other AI interface:
        const genericCandidates = [
            ...document.querySelectorAll(
                '#prompt-textarea, #chat-input, rich-textarea div[contenteditable="true"], form [contenteditable="true"], form textarea, textarea'
            )
        ];
        return genericCandidates.find(isCandidateValid) || null;
    }

    async function checkAndHandleContextWindowFull() {
        try {
            const bannerKeywords = [
                "context window full",
                "start a new chat with an automatic summary",
                "you've reached your message limit",
                "to continue, start a new chat"
            ];

            const potentialElements = [
                ...document.querySelectorAll('[role="alert"], [class*="banner"], [class*="notice"], section, div')
            ];

            let bannerElement = null;
            for (const el of potentialElements) {
                if (el.tagName === "BODY" || el.tagName === "HTML" || el.tagName === "MAIN") continue;
                if (!el.isConnected) continue;
                const txt = (el.innerText || "").toLowerCase();
                if (txt && bannerKeywords.some(keyword => txt.includes(keyword))) {
                    bannerElement = el;
                    break;
                }
            }

            if (!bannerElement) return false;

            lcbLog("Detected 'Context window full' banner on page", {
                preview: bannerElement.innerText?.slice(0, 120)
            });

            // Locate the "New chat" button in banner first
            let newChatButton = null;
            const buttonsInBanner = [...bannerElement.querySelectorAll("button, a, div[role='button']")];
            for (const btn of buttonsInBanner) {
                const text = (btn.innerText || btn.textContent || "").trim().toLowerCase();
                if (text.includes("new chat") || text.includes("start a new chat")) {
                    newChatButton = btn;
                    break;
                }
            }

            // Fallback: search anywhere on page for "New chat" button
            if (!newChatButton) {
                const allButtons = [...document.querySelectorAll('button, a[href="/"]')];
                for (const btn of allButtons) {
                    const text = (btn.innerText || btn.textContent || btn.getAttribute("aria-label") || "").trim().toLowerCase();
                    if (text === "new chat" || text.includes("new chat") || text.includes("create new chat")) {
                        newChatButton = btn;
                        break;
                    }
                }
            }

            if (!newChatButton) {
                lcbWarn("Context window is full, but 'New chat' button could not be located");
                return false;
            }

            lcbLog("Auto-clicking 'New chat' button to continue conversation seamlessly...");
            newChatButton.click();

            // Wait for new chat composer (#prompt-textarea) to mount and become available
            const deadline = Date.now() + 10000;
            while (Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 400));
                const composer = getComposer();
                if (composer) {
                    lcbLog("Successfully started new chat after context window reached");
                    if (wsBridge?.readyState === WebSocket.OPEN) {
                        wsBridge.send(JSON.stringify({
                            type: "TAB_CONTEXT_RESET",
                            provider: getProviderName(),
                            reason: "context_window_full"
                        }));
                    }
                    await new Promise(r => setTimeout(r, 500));
                    return true;
                }
            }

            lcbWarn("Timed out waiting for fresh composer after clicking 'New chat'");
            return false;
        } catch (e) {
            lcbWarn("Error in checkAndHandleContextWindowFull:", e);
            return false;
        }
    }

    function isExcludedButton(btn) {
        if (!btn) return true;
        const label = [
            btn.getAttribute("aria-label") || "",
            btn.getAttribute("title") || "",
            btn.getAttribute("data-testid") || "",
            btn.className || "",
            btn.innerText || ""
        ].join(" ").toLowerCase();

        // Audio / voice / speech / record buttons
        if (
            label.includes("voice") ||
            label.includes("audio") ||
            label.includes("mic") ||
            label.includes("speech") ||
            label.includes("talk") ||
            label.includes("record") ||
            label.includes("sound")
        ) return true;

        // Navigation, search, incognito, new chat, attach, settings
        if (
            label.includes("incognito") ||
            label.includes("search") ||
            label.includes("new chat") ||
            label.includes("create chat") ||
            label.includes("history") ||
            label.includes("sidebar") ||
            label.includes("menu") ||
            label.includes("settings") ||
            label.includes("attach") ||
            label.includes("upload") ||
            label.includes("file") ||
            label.includes("model")
        ) return true;

        return false;
    }

    function isAudioOrVoiceButtonOnly(btn) {
        if (!btn) return true;
        const label = [
            btn.getAttribute("aria-label") || "",
            btn.getAttribute("title") || "",
            btn.getAttribute("data-testid") || "",
            btn.className || "",
            btn.innerText || ""
        ].join(" ").toLowerCase();

        return (
            label.includes("voice") ||
            label.includes("audio") ||
            label.includes("mic") ||
            label.includes("speech") ||
            label.includes("talk") ||
            label.includes("record") ||
            label.includes("sound")
        );
    }

    function isAudioOrVoiceButton(btn) {
        return isExcludedButton(btn);
    }

    function findSendButton(composer) {
        if (!composer) return null;
        const provider = getProviderName();

        // Scope to the container enclosing the composer first to avoid header/sidebar buttons
        const container = composer.closest("form") ||
            composer.closest("[class*='input-container']") ||
            composer.closest("[class*='chat-input']") ||
            composer.closest("fieldset") ||
            composer.parentElement?.parentElement ||
            document;

        function isCandidateValid(button) {
            if (!button || !button.getClientRects().length) return false;
            if (button.closest("#lcb-panel")) return false;
            const isDisabled = button.disabled ||
                button.getAttribute("aria-disabled") === "true" ||
                button.classList?.contains("ds-button--disabled") ||
                button.classList?.contains("disabled");
            if (isDisabled) return false;
            if (isExcludedButton(button)) return false;
            return true;
        }

        // 1. High-precision explicit Send selectors
        const primarySelectors = [
            'button[data-testid="send-button"]',
            'button[aria-label="Send message"]',
            'button[aria-label="Send Message"]',
            'button[aria-label="Send prompt"]',
            'button[aria-label="Send Prompt"]',
            'button[aria-label*="Send message" i]',
            'button[aria-label*="Send prompt" i]',
            'button.send-button',
            'button[aria-label*="Send" i]',
            'div[role="button"][aria-label*="Send" i]'
        ];

        // First check inside the composer container
        for (const sel of primarySelectors) {
            try {
                const btn = container.querySelector(sel);
                if (btn && isCandidateValid(btn)) return btn;
            } catch {}
        }

        // Then check document for primary selectors
        for (const sel of primarySelectors) {
            try {
                const btns = [...document.querySelectorAll(sel)];
                const btn = btns.find(isCandidateValid);
                if (btn) return btn;
            } catch {}
        }

        // 2. DeepSeek custom buttons inside chat input container
        if (provider === "deepseek") {
            const dsSelectors = [
                'div[role="button"].ds-button--primary:not(.ds-button--disabled)',
                'div[class*="chat-input"] div[role="button"]:has(svg):not(.ds-button--disabled)',
                '#chat-input-container div[role="button"]:has(svg):not(.ds-button--disabled)'
            ];
            for (const sel of dsSelectors) {
                try {
                    const btn = container.querySelector(sel) || document.querySelector(sel);
                    if (btn && isCandidateValid(btn)) return btn;
                } catch {}
            }
        }

        return null;
    }

    function setComposerValue(el, value) {
        el.focus();

        lcbLog("Inserting tool result", {
            tag: el.tagName,
            id: el.id,
            contentEditable: el.isContentEditable,
            valueLength: value.length
        });

        if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
            const prototype = el.tagName === "TEXTAREA"
                ? HTMLTextAreaElement.prototype
                : HTMLInputElement.prototype;

            const setter = Object.getOwnPropertyDescriptor(
                prototype,
                "value"
            )?.set;

            if (!setter) {
                throw new Error("Could not locate the native input value setter.");
            }

            setter.call(el, value);
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (el.isContentEditable) {
            try { el.focus(); } catch {}

            const isProseMirror = el.classList?.contains("ProseMirror") || Boolean(el.closest(".ProseMirror"));
            const target = el.querySelector("p") || el;

            const selection = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(target);
            selection.removeAllRanges();
            selection.addRange(range);

            let textInserted = false;
            const lenBefore = (el.innerText || el.textContent || "").trim().length;

            // In ProseMirror (Claude.ai), dispatching a synthetic paste event with DataTransfer
            // triggers ProseMirror's handlePaste plugin to parse paragraphs and update doc state.
            if (isProseMirror) {
                try {
                    const clipboardData = new DataTransfer();
                    clipboardData.setData("text/plain", value);
                    target.dispatchEvent(new ClipboardEvent("paste", {
                        bubbles: true,
                        cancelable: true,
                        clipboardData
                    }));
                    const lenAfter = (el.innerText || el.textContent || "").trim().length;
                    if (lenAfter > lenBefore) {
                        textInserted = true;
                    }
                } catch {}
            }

            // Only fallback to execCommand if text was NOT already inserted by synthetic paste
            if (!textInserted) {
                try {
                    document.execCommand("insertText", false, value);
                    const lenAfter = (el.innerText || el.textContent || "").trim().length;
                    if (lenAfter > lenBefore) {
                        textInserted = true;
                    }
                } catch {}
            }

            // Direct paragraph text insertion only if still completely empty
            if (!textInserted && (el.innerText || el.textContent || "").trim().length === 0) {
                try {
                    target.textContent = value;
                } catch {
                    try {
                        el.innerHTML = `<p>${value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>")}</p>`;
                    } catch {}
                }
            }

            // Notify frameworks (React, ProseMirror, Tiptap, Angular) that listen for input events
            try {
                el.dispatchEvent(new InputEvent("beforeinput", {
                    bubbles: true,
                    cancelable: true,
                    inputType: "insertText",
                    data: value
                }));
            } catch {}
            el.dispatchEvent(new InputEvent("input", {
                bubbles: true,
                inputType: "insertText",
                data: value
            }));
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));

            lcbLog("Contenteditable insertion completed", {
                textInserted,
                textLength: (el.innerText || el.textContent || "").length,
                firstTextMatches: (
                    el.innerText || el.textContent || ""
                ).slice(0, 80) === value.slice(0, 80)
            });
        } else {
            throw new Error("The selected composer is not editable.");
        }
    }

    async function sendToChat(text) {
        // 1. Wait for any active generation to finish (Stop button disappears)
        const stopWaitDeadline = Date.now() + 8000;
        while (Date.now() < stopWaitDeadline) {
            const isStopPresent = Boolean(
                document.querySelector('button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="stop" i], div[data-is-streaming="true"]')
            );
            if (!isStopPresent) break;
            await new Promise(r => setTimeout(r, 250));
        }

        // 2. Locate the visible composer (and handle Context window full if present)
        let composer = getComposer();
        if (!composer) {
            const recovered = await checkAndHandleContextWindowFull();
            if (recovered) {
                composer = getComposer();
            }
        }

        if (!composer) {
            const compDeadline = Date.now() + 5000;
            while (Date.now() < compDeadline) {
                const recovered = await checkAndHandleContextWindowFull();
                if (recovered) {
                    composer = getComposer();
                    if (composer) break;
                }
                composer = getComposer();
                if (composer) break;
                await new Promise(r => setTimeout(r, 250));
            }
        }

        if (!composer) {
            lcbWarn("Cannot send result: no visible composer", {
                url: location.href,
                activeElement: document.activeElement?.outerHTML?.slice(0, 300),
                textLength: text.length
            });

            throw new Error(
                "No visible composer was found. Check the LCB DEBUG console logs."
            );
        }

        isMutatingDom = true;
        try {
            // Natural human pause before focusing and typing
            await new Promise(r => setTimeout(r, 120 + Math.floor(Math.random() * 80)));
            composer.focus();
            await new Promise(r => setTimeout(r, 80 + Math.floor(Math.random() * 60)));

            setComposerValue(composer, text);

            // Allow React / Angular / ProseMirror state to reconcile and enable the Send button
            await new Promise(r => setTimeout(r, 200 + Math.floor(Math.random() * 100)));

            // 3. Wait up to 8s for the true Send button to appear and become enabled
            let sendButton = null;
            const sendDeadline = Date.now() + 8000;
            while (Date.now() < sendDeadline) {
                sendButton = findSendButton(composer);
                if (sendButton) break;

                // If after 1.5s still no enabled button, nudge composer focus and input event
                if (Date.now() > sendDeadline - 6500) {
                    try {
                        composer.focus();
                        composer.dispatchEvent(new Event("input", { bubbles: true }));
                    } catch {}
                }

                await new Promise(r => setTimeout(r, 200));
            }

            if (!sendButton) {
                // Try Enter keydown for ProseMirror/Claude/DeepSeek before throwing
                try {
                    lcbLog("Send button not found or enabled, attempting Enter keydown submission");
                    composer.focus();
                    composer.dispatchEvent(new KeyboardEvent("keydown", {
                        key: "Enter",
                        code: "Enter",
                        keyCode: 13,
                        which: 13,
                        bubbles: true,
                        cancelable: true
                    }));
                    composer.dispatchEvent(new KeyboardEvent("keypress", {
                        key: "Enter",
                        code: "Enter",
                        keyCode: 13,
                        which: 13,
                        bubbles: true,
                        cancelable: true
                    }));
                    composer.dispatchEvent(new KeyboardEvent("keyup", {
                        key: "Enter",
                        code: "Enter",
                        keyCode: 13,
                        which: 13,
                        bubbles: true,
                        cancelable: true
                    }));
                    await new Promise(resolve => setTimeout(resolve, 500));
                    if ((composer.innerText || composer.value || "").trim().length === 0) {
                        lcbLog("Dispatched Enter key successfully sent the message");
                        return;
                    }
                } catch {}

                // Check for error notification or banner on screen
                const errorBanner = document.querySelector('[role="alert"], .text-token-text-error, .text-red-500, [data-testid="regenerate-button"]');
                const errorText = errorBanner ? (errorBanner.innerText || errorBanner.textContent || "").trim() : "";
                const isClaude = location.hostname.includes("claude.ai");
                const isGemini = location.hostname.includes("gemini");
                const isDeepSeek = location.hostname.includes("deepseek");
                const providerName = isClaude ? "Claude.ai" : (isGemini ? "Gemini" : (isDeepSeek ? "DeepSeek" : "ChatGPT"));

                lcbWarn("Result inserted, but Send button not enabled", {
                    composerTextLength: (
                        composer.innerText || composer.value || ""
                    ).length,
                    errorDetected: errorText
                });

                if (errorText) {
                    throw new Error(
                        `${providerName} page alert: "${errorText.slice(0, 150)}". Please click 'New chat' to reset the thread.`
                    );
                }

                throw new Error(
                    `Could not find an enabled Send button on ${providerName}. Composer may be locked. Please click 'New chat' to start a fresh thread.`
                );
            }

            lcbLog("Clicking verified Send button", {
                ariaLabel: sendButton.getAttribute("aria-label"),
                testId: sendButton.getAttribute("data-testid")
            });

            // Dispatch realistic human-like pointer and mouse sequence
            const evtOpts = { bubbles: true, cancelable: true, view: window };
            sendButton.dispatchEvent(new PointerEvent("pointerdown", evtOpts));
            sendButton.dispatchEvent(new MouseEvent("mousedown", evtOpts));
            await new Promise(r => setTimeout(r, 40 + Math.floor(Math.random() * 30)));
            sendButton.dispatchEvent(new PointerEvent("pointerup", evtOpts));
            sendButton.dispatchEvent(new MouseEvent("mouseup", evtOpts));
            sendButton.click();

            await new Promise(resolve => setTimeout(resolve, 400 + Math.floor(Math.random() * 100)));

            lcbLog("Send click completed", {
                composerTextAfterSend: (
                    composer.innerText || composer.value || ""
                ).length
            });
        } finally {
            setTimeout(() => {
                isMutatingDom = false;
            }, 600);
        }
    }


    async function waitForOperation(operationId, requestId, panel) {
        const deadline = Date.now() + 20 * 60 * 1000;

        status(
            panel,
            `Operation ${operationId.slice(0, 8)} is pending. Approve or reject it in the local bridge dashboard.`
        );

        while (Date.now() < deadline) {
            if (!panel.isConnected) {
                throw new Error(
                    "LCB panel was closed while waiting. The operation remains in the bridge."
                );
            }

            const response = await chrome.runtime.sendMessage({
                type: "LCB_GET_OPERATION",
                operationId
            });

            if (response?.error) {
                throw new Error(response.error);
            }

            const operation = response?.operation;

            if (!operation) {
                throw new Error("The bridge returned no operation status.");
            }

            if (
                operation.status === "completed" ||
                operation.status === "failed" ||
                operation.status === "rejected"
            ) {
                const success = operation.status === "completed";
                const isCommand = operation.kind === "command";
                const successMessage = isCommand
                    ? "The approved command completed successfully."
                    : "The approved change was applied successfully.";
                const failureMessage = isCommand
                    ? `Command failed with exit code ${operation.result?.exitCode ?? "non-zero"}. Check details.`
                    : "The change was not applied successfully. Check the status and details.";

                const result = {
                    type: "local_tool_result",
                    id: requestId,
                    success,
                    result: {
                        operationId: operation.id,
                        kind: operation.kind,
                        command: isCommand ? operation.payload?.command : undefined,
                        path: operation.payload?.path || operation.path,
                        status: operation.status,
                        details: operation.result,
                        message: success ? successMessage : failureMessage
                    }
                };

                lcbLog("Approval operation reached final status", {
                    operationId,
                    status: operation.status
                });

                return result;
            }

            status(
                panel,
                `Waiting for approval: ${operation.status}. Approve or reject it in the local bridge dashboard.`
            );

            await new Promise(resolve => setTimeout(resolve, 1200));
        }

        throw new Error(
            `Timed out waiting for operation ${operationId}. Check the local dashboard; the operation may still be pending.`
        );
    }



    function getConversationText() {
        return (
            document.querySelector("main")?.innerText ||
            document.body?.innerText ||
            ""
        ).replace(/\r\n/g, "\n");
    }

    function isChatGPTGenerating() {
        return [...document.querySelectorAll("button[aria-label]")]
            .some(button => {
                if (button.closest("#lcb-panel")) return false;
                if (!button.getClientRects().length) return false;

                const label = (
                    button.getAttribute("aria-label") || ""
                ).trim().toLowerCase();

                return (
                    label === "stop" ||
                    label.includes("stop generating") ||
                    label.includes("stop response")
                );
            });
    }

    function getNewResponseText(base, current) {
        if (!base) return current.trim();

        if (current.startsWith(base)) {
            return current.slice(base.length).trim();
        }

        // Fallback for small changes in the rendered conversation DOM.
        let common = 0;

        while (
            common < base.length &&
            common < current.length &&
            base[common] === current[common]
        ) {
            common++;
        }

        return current.slice(common).trim();
    }

    function disableAutoLoop(panel, button = null) {
        autoLoopEnabled = false;
        autoSawStop = false;
        autoIgnoreCurrentGeneration = false;
        autoGenerationBase = "";

        clearTimeout(autoCompletionTimer);
        autoCompletionTimer = null;

        autoObserver?.disconnect();
        autoObserver = null;

        if (button) button.textContent = "Enable auto read-only loop";

        if (panel?.isConnected) {
            status(panel, "Automatic mode disabled. Manual processing is still available.");
        }

        lcbLog("Automatic read-only loop disabled");
    }

    function inspectAutoLoop(panel) {
        if (!autoLoopEnabled || !panel.isConnected) return;

        const generating = isChatGPTGenerating();

        if (generating) {
            if (autoIgnoreCurrentGeneration) return;

            if (!autoSawStop) {
                autoSawStop = true;
                autoGenerationBase = getConversationText();

                lcbLog("Auto loop detected response start", {
                    baseLength: autoGenerationBase.length
                });
            }

            clearTimeout(autoCompletionTimer);
            status(panel, "ChatGPT is responding. Waiting for completion…");
            return;
        }

        // If auto mode was enabled halfway through an existing response,
        // leave that response to the manual button.
        if (autoIgnoreCurrentGeneration) {
            autoIgnoreCurrentGeneration = false;

            status(
                panel,
                "Ready. Automatic processing is armed for the next response."
            );

            return;
        }

        if (!autoSawStop || autoProcessing) return;

        clearTimeout(autoCompletionTimer);

        const snapshot = getConversationText();

        autoCompletionTimer = setTimeout(() => {
            if (!autoLoopEnabled || !panel.isConnected) return;

            // ChatGPT may have resumed generating during the settling period.
            if (isChatGPTGenerating()) {
                inspectAutoLoop(panel);
                return;
            }

            const current = getConversationText();

            // Wait again if the rendered response is still changing.
            if (current !== snapshot) {
                inspectAutoLoop(panel);
                return;
            }

            const responseText = getNewResponseText(
                autoGenerationBase,
                current
            );

            lcbLog("ChatGPT response settled", {
                responseLength: responseText.length,
                containsStartMarker: responseText.includes(START),
                tailPreview: responseText.slice(-500)
            });

            autoSawStop = false;
            autoGenerationBase = "";

            if (!responseText.includes(START)) {
                status(
                    panel,
                    "ChatGPT finished without a new tool request. Waiting for the next response."
                );
                return;
            }

            autoProcessing = true;

            processLatestRequest(panel, {
                auto: true,
                textOverride: responseText
            })
                .catch(error => {
                    lcbWarn("Automatic processing failed", {
                        error: error.message
                    });

                    status(panel, `Automatic processing failed: ${error.message}`);
                })
                .finally(() => {
                    autoProcessing = false;

                    if (autoLoopEnabled) {
                        inspectAutoLoop(panel);
                    }
                });
        }, AUTO_SETTLE_MS);
    }

    function enableAutoLoop(panel, button) {
        autoLoopEnabled = true;
        autoSawStop = false;
        autoGenerationBase = "";

        // Don't process a response that was already underway when enabled.
        autoIgnoreCurrentGeneration = isChatGPTGenerating();

        button.textContent = "Disable auto loop";


        const observationRoot =
            document.querySelector("main") || document.body;

        let debounceTimer = null;
        autoObserver = new MutationObserver((records) => {
            if (isMutatingDom) return;

            // Ignore mutations made by our own extension UI.
            const hasRelevantMutation = records.some(record => {
                const target =
                    record.target.nodeType === Node.ELEMENT_NODE
                        ? record.target
                        : record.target.parentElement;

                return !target?.closest("#lcb-panel, #lcb-launcher");
            });

            if (hasRelevantMutation) {
                clearTimeout(debounceTimer);
                debounceTimer = setTimeout(() => {
                    if (!isMutatingDom) {
                        inspectAutoLoop(panel);
                    }
                }, 200);
            }
        });

        autoObserver.observe(observationRoot, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
            attributeFilter: ["aria-label"]
        });


        status(
            panel,
            autoIgnoreCurrentGeneration
                ? "Enabled. The current response is left to manual processing; auto mode will handle the next one."
                : "Automatic read-only loop enabled. Send your next prompt to begin."
        );

        lcbLog("Automatic read-only loop enabled", {
            currentlyGenerating: autoIgnoreCurrentGeneration
        });
    }

    function toggleAutoLoop(panel, button) {
        if (autoLoopEnabled) {
            disableAutoLoop(panel, button);
        } else {
            enableAutoLoop(panel, button);
        }
    }



    async function loadProjects(panel) {
        status(panel, "Connecting to your local bridge…");

        try {
            const response = await chrome.runtime.sendMessage({
                type: "LCB_GET_PROJECTS"
            });

            if (response?.error) throw new Error(response.error);

            const select = $("#lcb-project", panel);
            select.replaceChildren();

            if (!response.projects?.length) {
                select.add(new Option("No projects registered", ""));
                status(panel, "Add a project in the local bridge dashboard first.");
                return;
            }

            for (const project of response.projects) {
                const option = new Option(
                    `${project.name} — ${project.rootPath}`,
                    project.id
                );

                select.add(option);
            }

            status(
                panel,
                "Connected. Tool requests are processed only when you click the button."
            );
        } catch (error) {
            status(panel, `Bridge unavailable: ${error.message}`);
        }
    }

    function formatToolResultForChat(result) {
        if (result?.result?.entries && Array.isArray(result.result.entries)) {
            // Keep each entry on a single line so large trees don't freeze rich-text DOMs
            const clone = { ...result, result: { ...result.result } };
            const entries = clone.result.entries;
            delete clone.result.entries;
            const base = JSON.stringify(clone, null, 2);
            const compactEntries = entries
                .map(e => `    {"path": ${JSON.stringify(e.path)}, "type": "${e.type}"}`)
                .join(",\n");
            return base.replace(
                '"entriesTruncated":',
                `"entries": [\n${compactEntries}\n  ],\n  "entriesTruncated":`
            );
        }
        return JSON.stringify(result, null, 2);
    }

    async function copyInstructions(panel, mode = "standard") {
        const projectSelect = $("#lcb-project", panel);
        const projectId = projectSelect.value;

        if (!projectId) {
            status(panel, "Select a registered project first.");
            return;
        }

        const text = INSTRUCTIONS(
            projectId,
            projectSelect.options[projectSelect.selectedIndex].textContent,
            mode
        );

        try {
            // Store instructions in a data attribute for easier test extraction
            const copyBtn = panel.querySelector('#lcb-copy-instructions');
            if (copyBtn) {
                copyBtn.setAttribute('data-instructions', text);
            }
        } catch {
            console.log("Copy button not found");
        }

        try {
            await navigator.clipboard.writeText(text);
            status(panel, `${mode === "code" ? "Code Mode instructions" : "Instructions"} copied. Paste them into this ChatGPT conversation.`);
        } catch {
            $("#lcb-output", panel).textContent = text;
            status(panel, "Clipboard unavailable. Copy the instructions shown below.");
        }
    }

    let pendingResult = null;

    async function sendPendingResult(panel) {
        if (!pendingResult) return;
        const { text, id } = pendingResult;
        try {
            status(panel, "Sending result to chat…");
            await sendToChat(text);
            processedIds.add(id);
            hideSendResultButton(panel);
            status(panel, "Result sent. Wait for ChatGPT's next response.");
        } catch (error) {
            status(panel, `Failed to send result: ${error.message}`);
        }
    }

    function showSendResultButton(panel, text, id) {
        pendingResult = { text, id };
        const btn = $("#lcb-send-result", panel);
        if (btn) {
            btn.style.display = "inline-block";
        }
    }

    function hideSendResultButton(panel) {
        pendingResult = null;
        const btn = $("#lcb-send-result", panel);
        if (btn) {
            btn.style.display = "none";
        }
    }

    async function processLatestRequest(panel, options = {}) {
        const { auto = false, textOverride = null } = options;
        const output = $("#lcb-output", panel);
        const projectId = $("#lcb-project", panel).value;

        if (!projectId) {
            status(panel, "Select a project first.");
            return;
        }

        const assistantText =
            typeof textOverride === "string"
                ? textOverride
                : latestAssistantText();

        lcbLog("Processing tool request", {
            auto,
            textLength: assistantText.length
        });

        let request;




        try {
            request = parseRequest(assistantText);

            lcbLog("Process request clicked", {
                selectedProjectId: $("#lcb-project", panel).value,
                extractedTextLength: assistantText.length
            });


            if (!assistantText.trim()) {
                status(panel, "Could not extract text from the latest assistant response.");
                $("#lcb-output", panel).textContent =
                    "No assistant text was extracted. The ChatGPT page structure may have changed.";
                return;
            }

            // request = parseRequest(assistantText);
            if (!request) {
                status(
                    panel,
                    auto
                        ? "No new tool request. Waiting for the next response."
                        : "No marked tool request found in the latest assistant response."
                );
                return;
            }
            // if (!request) {
            //     $("#lcb-output", panel).textContent = assistantText.slice(-4000);

            //     status(
            //         panel,
            //         "The extension cannot find the opening marker in the extracted assistant text. See the output panel for what it detected."
            //     );
            //     return;
            // }
        } catch (error) {
            $("#lcb-output", panel).textContent = assistantText.slice(-4000);
            status(panel, error.message);
            return;
        }

        if (processedIds.has(request.id)) {
            status(panel, "This request was already sent. Wait for ChatGPT's next response.");
            return;
        }

        if (
            request.arguments?.project_id &&
            request.arguments.project_id !== projectId
        ) {
            status(panel, "Request project does not match the selected project.");
            return;
        }

        output.textContent = JSON.stringify(request, null, 2);
        status(panel, `Processing ${request.tool}…`);

        try {

            let result = await chrome.runtime.sendMessage({
                type: "LCB_EXECUTE_READ_TOOL",
                request,
                selectedProjectId: projectId
            });

            if (result?.error) {
                throw new Error(result.error);
            }

            if (result?.approvalRequired && result?.operationId) {
                result = await waitForOperation(
                    result.operationId,
                    request.id,
                    panel
                );
            }

            if (result?.error) {
                throw new Error(result.error);
            }

            if (result?.error) throw new Error(result.error);

            output.textContent = JSON.stringify(result, null, 2);

            const resultJson = formatToolResultForChat(result);

            const resultMessage =
                `${START}\n${resultJson}\n${END}\n\n` +
                "Continue using this tool result. If further repository information is needed, " +
                "emit one supported local_tool_call request. Otherwise, answer normally.";

            const autoSend = auto || Boolean(result?.approvalRequired);

            if (!autoSend) {
                status(
                    panel,
                    "Tool completed. Click 'Send result to chat' to send it to the conversation."
                );
                showSendResultButton(panel, resultMessage, request.id);
                return;
            }

            status(panel, `Sending ${request.tool} result to chat…`);
            await sendToChat(resultMessage);
            processedIds.add(request.id);
            hideSendResultButton(panel);

            status(panel, "Result sent. Wait for ChatGPT's next response.");
        } catch (error) {
            status(panel, `Tool failed: ${error.message}`);
        }
    }

    function resetChatSession(panel) {
        if (wsBridge && wsBridge.readyState === WebSocket.OPEN) {
            try {
                wsBridge.send(JSON.stringify({ type: "RESET_SESSION" }));
            } catch {}
        }
        setActiveJobId(null);
        status(panel, "Starting fresh chat...");
        const newChatAnchor = document.querySelector('a[href="/"], a[data-testid="create-new-chat-button"], div[class*="new-chat"], button[aria-label*="New" i]');
        if (newChatAnchor) {
            newChatAnchor.click();
        } else if (location.hostname.includes("deepseek")) {
            window.location.href = "https://chat.deepseek.com/";
        } else if (location.hostname.includes("gemini")) {
            window.location.href = "https://gemini.google.com/app";
        } else if (location.hostname.includes("claude.ai")) {
            window.location.href = "https://claude.ai/new";
        } else {
            window.location.href = "https://chatgpt.com/";
        }
    }

    function openPanel() {
        const existing = $("#lcb-panel");

        if (existing) {
            existing.remove();
            return;
        }

        const panel = document.createElement("section");
        panel.id = "lcb-panel";

        panel.innerHTML = `
      <div class="lcb-head">
        <strong>Local Coding Bridge</strong>
        <button class="lcb-close" title="Close panel">×</button>
      </div>
      <div id="lcb-status" class="lcb-status">Connecting…</div>
      <label class="lcb-label">
        Selected project
        <select id="lcb-project"></select>
      </label>
      <div class="lcb-actions"></div>
      <pre id="lcb-output" class="lcb-output">Tool results will appear here.</pre>
    `;

        document.body.appendChild(panel);

        $(".lcb-close", panel).addEventListener("click", () => panel.remove());

        const actions = $(".lcb-actions", panel);

        const autoButton = makeButton(
            "Enable auto read-only loop",
            "",
            () => toggleAutoLoop(panel, autoButton)
        );
        autoButton.id = "lcb-auto-loop";

        const sendResultBtn = makeButton(
            "Send result to chat",
            "accent",
            () => sendPendingResult(panel)
        );
        sendResultBtn.id = "lcb-send-result";
        sendResultBtn.style.display = "none";

        const newChatBtn = makeButton(
            "New Chat / Reset",
            "",
            () => resetChatSession(panel)
        );
        newChatBtn.id = "lcb-new-chat";

        actions.append(
            assign(makeButton(
                "Copy instructions",
                "",
                () => copyInstructions(panel, "standard")
            ), { id: "lcb-copy-instructions" }),
            assign(makeButton(
                "Copy Code Mode",
                "",
                () => copyInstructions(panel, "code")
            ), { id: "lcb-copy-code-mode" }),
            assign(makeButton(
                "Process latest tool request",
                "primary",
                () => processLatestRequest(panel)
            ), { id: "lcb-process-request" }),
            sendResultBtn,
            autoButton,
            newChatBtn
        );

        $(".lcb-close", panel).addEventListener("click", () => {
            disableAutoLoop(panel);
            panel.remove();
        });

        loadProjects(panel);
    }

    if (!$("#lcb-launcher")) {
        const launcher = document.createElement("button");
        launcher.id = "lcb-launcher";
        launcher.textContent = "LCB";
        launcher.title = "Open Local Coding Bridge";
        launcher.addEventListener("click", openPanel);
        document.body.appendChild(launcher);
    }
    // -------------------------------------------------------------
    // LCB CLI / OmniRoute WebSocket Bridge (Bidirectional Gateway)
    // -------------------------------------------------------------
    let wsBridge = null;
    let activeJobId = (() => {
        try { return sessionStorage.getItem("lcb_active_job_id") || null; } catch { return null; }
    })();
    let interceptorChunksSent = 0;
    let domChunksSent = 0;
    let wsReconnectTimeout = null;

    function setActiveJobId(id) {
        activeJobId = id;
        try {
            if (id) {
                sessionStorage.setItem("lcb_active_job_id", id);
            } else {
                sessionStorage.removeItem("lcb_active_job_id");
            }
        } catch { }
    }

    let activeWatchInterval = null;
    let activeJobStartedAt = 0;

    function isStopButtonPresent() {
        const stopSelectors = [
            'button[data-testid="stop-button"]',
            'button[aria-label*="Stop response" i]',
            'button[aria-label*="Stop generating" i]',
            'button[aria-label="Stop" i]',
            'button[aria-label*="Stop" i]',
            'div[role="button"][aria-label*="Stop" i]',
            'div[role="button"].ds-button--stop',
            '.ds-stop-button',
            'div[data-is-streaming="true"]',
            'mat-progress-bar',
            '.sparkle-loading',
            'loading-indicator',
            'model-response.pending',
            'model-response[data-is-generating="true"]',
            'model-thoughts[is-generating]'
        ];
        for (const sel of stopSelectors) {
            try {
                const found = [...document.querySelectorAll(sel)];
                const stopBtn = found.find(b => {
                    if (b.closest("#lcb-panel")) return false;
                    if (!b.getClientRects().length) return false;
                    if (isAudioOrVoiceButtonOnly(b)) return false;
                    return true;
                });
                if (stopBtn) return true;
            } catch {}
        }
        return false;
    }

    function watchGeneration(jobId, countBefore = 0, textBefore = "") {
        if (activeWatchInterval) {
            clearInterval(activeWatchInterval);
            activeWatchInterval = null;
        }
        lcbLog(`Starting DOM generation watcher for job ${jobId}`, { countBefore, textBeforeLength: textBefore.length });
        const startTime = Date.now();
        let lastDomText = "";
        let sawGenerating = false;
        let idleCount = 0;

        activeWatchInterval = setInterval(() => {
            if (activeJobId !== jobId) {
                clearInterval(activeWatchInterval);
                activeWatchInterval = null;
                return;
            }

            // If network interceptor is active or has sent chunks, it owns the stream completely.
            // Do NOT poll or emit DOM deltas.
            if (interceptorChunksSent > 0 || activeStreamId) {
                return;
            }

            const isGenerating = isStopButtonPresent();

            // Locate target assistant bubble for this specific turn
            const currentNodes = getAssistantNodes();
            let targetNode = null;

            if (currentNodes.length > countBefore) {
                targetNode = currentNodes[currentNodes.length - 1];
            } else if (currentNodes.length > 0 && countBefore > 0) {
                const lastNode = currentNodes[currentNodes.length - 1];
                const candidateText = extractTextFromNode(lastNode);
                if (candidateText && candidateText !== textBefore && !textBefore.startsWith(candidateText)) {
                    targetNode = lastNode;
                }
            } else if (currentNodes.length > 0 && countBefore === 0) {
                targetNode = currentNodes[currentNodes.length - 1];
            }

            const currentText = targetNode ? extractTextFromNode(targetNode) : "";

            if (isGenerating) {
                sawGenerating = true;
                idleCount = 0;

                // Stream deltas live while generation is active in the DOM
                if (currentText) {
                    let delta = "";
                    if (currentText.startsWith(lastDomText)) {
                        delta = currentText.slice(lastDomText.length);
                    } else {
                        // Find common prefix length
                        let common = 0;
                        while (common < lastDomText.length && common < currentText.length && lastDomText[common] === currentText[common]) {
                            common++;
                        }
                        if (common >= Math.floor(lastDomText.length * 0.75) && currentText.length > common) {
                            delta = currentText.slice(common);
                        }
                    }

                    if (delta) {
                        lastDomText = currentText;
                        if (wsBridge?.readyState === WebSocket.OPEN) {
                            domChunksSent++;
                            wsBridge.send(JSON.stringify({
                                type: "STREAM_CHUNK",
                                id: jobId,
                                text: delta
                            }));
                        }
                    }
                }
                return;
            }

            if (!sawGenerating) {
                if (currentText && currentText.length > 0 && !isInterimStatus(currentText)) {
                    sawGenerating = true;
                    lastDomText = currentText;
                    if (wsBridge?.readyState === WebSocket.OPEN) {
                        domChunksSent++;
                        wsBridge.send(JSON.stringify({
                            type: "STREAM_CHUNK",
                            id: jobId,
                            text: currentText
                        }));
                    }
                } else if (Date.now() - startTime > 35000) {
                    clearInterval(activeWatchInterval);
                    activeWatchInterval = null;
                    lcbWarn("DOM watcher timed out waiting for generation to start", { jobId });
                    if (wsBridge?.readyState === WebSocket.OPEN) {
                        wsBridge.send(JSON.stringify({
                            type: "STREAM_DONE",
                            id: jobId
                        }));
                    }
                    setActiveJobId(null);
                }
                return;
            }

            // Generation was active and now Stop button is gone.
            // Check if any new delta arrived since last tick.
            let delta = "";
            if (currentText && currentText.startsWith(lastDomText)) {
                delta = currentText.slice(lastDomText.length);
            } else if (currentText) {
                let common = 0;
                while (common < lastDomText.length && common < currentText.length && lastDomText[common] === currentText[common]) {
                    common++;
                }
                if (common >= Math.floor(lastDomText.length * 0.75) && currentText.length > common) {
                    delta = currentText.slice(common);
                }
            }

            if (delta) {
                lastDomText = currentText;
                idleCount = 0;
                if (wsBridge?.readyState === WebSocket.OPEN) {
                    domChunksSent++;
                    wsBridge.send(JSON.stringify({
                        type: "STREAM_CHUNK",
                        id: jobId,
                        text: delta
                    }));
                }
                return;
            }

            // Text has settled and Stop button is gone.
            idleCount++;
            const isUnclosedTool = currentText.includes("<tool_call") && !currentText.includes("</tool_call>") && !currentText.includes("}}");
            const requiredIdleTicks = isUnclosedTool ? 12 : 8;
            if (idleCount >= requiredIdleTicks) {
                clearInterval(activeWatchInterval);
                activeWatchInterval = null;
                lcbLog(`DOM watcher detected generation completion for job ${jobId}`, {
                    domChunksSent,
                    textLength: currentText.length
                });

                if (wsBridge?.readyState === WebSocket.OPEN) {
                    const finalText = currentText || (targetNode ? extractTextFromNode(targetNode) : latestAssistantText());
                    if (finalText && !isInterimStatus(finalText)) {
                        let remainder = "";
                        if (lastDomText && finalText.startsWith(lastDomText)) {
                            remainder = finalText.slice(lastDomText.length);
                        } else if (lastDomText) {
                            let common = 0;
                            while (common < lastDomText.length && common < finalText.length && lastDomText[common] === finalText[common]) {
                                common++;
                            }
                            if (common >= Math.floor(lastDomText.length * 0.5)) {
                                remainder = finalText.slice(common);
                            } else {
                                remainder = finalText;
                            }
                        } else if (domChunksSent === 0 && interceptorChunksSent === 0) {
                            remainder = finalText;
                        }

                        if (remainder) {
                            wsBridge.send(JSON.stringify({
                                type: "STREAM_CHUNK",
                                id: jobId,
                                text: remainder
                            }));
                        }
                    }
                    wsBridge.send(JSON.stringify({
                        type: "STREAM_DONE",
                        id: jobId
                    }));
                }
                activeStreamId = null;
                setActiveJobId(null);
            }
        }, 250);
    }

    function getProviderName() {
        if (location.hostname.includes("claude.ai")) return "claude";
        if (location.hostname.includes("gemini")) return "gemini";
        if (location.hostname.includes("deepseek")) return "deepseek";
        return "chatgpt";
    }

    function notifyTabActive() {
        if (wsBridge && wsBridge.readyState === WebSocket.OPEN) {
            wsBridge.send(JSON.stringify({
                type: "TAB_ACTIVE",
                provider: getProviderName(),
                url: location.href
            }));
        }
    }
    window.addEventListener("focus", notifyTabActive);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") notifyTabActive();
    });

    function initCliBridge() {
        if (wsBridge && (wsBridge.readyState === WebSocket.OPEN || wsBridge.readyState === WebSocket.CONNECTING)) {
            return;
        }

        try {
            wsBridge = new WebSocket("ws://127.0.0.1:4317/ws/bridge");

            wsBridge.onopen = () => {
                const provider = getProviderName();
                lcbLog(`CLI Bridge WebSocket connected to 127.0.0.1:4317 (${provider})`, { activeJobId });
                wsBridge.send(JSON.stringify({
                    type: "CLIENT_HELLO",
                    version: "0.3.0",
                    provider,
                    url: location.href,
                    title: document.title,
                    resumedJobId: activeJobId
                }));
            };

            wsBridge.onmessage = async (event) => {
                try {
                    const msg = JSON.parse(event.data);
                    lcbLog("CLI Bridge message received:", msg);

                    if (msg.type === "GENERATE_PROMPT") {
                        if (activeWatchInterval) {
                            clearInterval(activeWatchInterval);
                            activeWatchInterval = null;
                        }
                        setActiveJobId(msg.id);
                        interceptorChunksSent = 0;
                        domChunksSent = 0;
                        activeStreamId = null;
                        activeJobStartedAt = Date.now();
                        lcbLog(`Starting prompt generation for job ${activeJobId}`);

                        const nodesBefore = getAssistantNodes();
                        const countBefore = nodesBefore.length;
                        const textBefore = countBefore > 0 ? extractTextFromNode(nodesBefore[countBefore - 1]) : "";

                        try {
                            await sendToChat(msg.prompt);
                            watchGeneration(activeJobId, countBefore, textBefore);
                        } catch (err) {
                            lcbWarn("Failed to send prompt to chat:", err);
                            if (wsBridge?.readyState === WebSocket.OPEN) {
                                wsBridge.send(JSON.stringify({
                                    type: "STREAM_ERROR",
                                    id: activeJobId,
                                    error: err.message
                                }));
                            }
                            setActiveJobId(null);
                        }
                    }
                } catch (e) {
                    lcbWarn("Error handling CLI Bridge WS message:", e);
                }
            };

            wsBridge.onclose = () => {
                lcbLog("CLI Bridge WebSocket connection closed, reconnecting in 3s...");
                clearTimeout(wsReconnectTimeout);
                wsReconnectTimeout = setTimeout(initCliBridge, 3000);
            };

            wsBridge.onerror = () => {
                // Browser WebSocket error events do not expose network details for security
                lcbLog("CLI Bridge WebSocket link status: offline or server restarting");
            };
        } catch (err) {
            lcbWarn("Failed to connect CLI Bridge WS:", err);
            clearTimeout(wsReconnectTimeout);
            wsReconnectTimeout = setTimeout(initCliBridge, 5000);
        }
    }

    let activeStreamId = null;

    function getStreamTimestamp(streamId) {
        if (!streamId || typeof streamId !== "string") return 0;
        const parts = streamId.split("_");
        return parseInt(parts[1], 10) || 0;
    }

    // Listen for messages from interceptor.js (MAIN world)
    window.addEventListener("message", async (event) => {
        if (!event.data || !event.data.type || !event.data.type.startsWith("LCB_STREAM_")) return;

        const { type, text, error, streamId } = event.data;

        // Discard stale messages originating from turns prior to the current job
        const streamTime = getStreamTimestamp(streamId);
        if (streamTime && activeJobStartedAt && streamTime < (activeJobStartedAt - 300)) {
            lcbLog("Ignoring stale stream event from earlier turn", { type, streamId, streamTime, activeJobStartedAt });
            return;
        }

        if (type === "LCB_STREAM_START") {
            lcbLog("Stream start detected from interceptor", { activeJobId, streamId });
            activeStreamId = streamId;
        } else if (type === "LCB_STREAM_CHUNK") {
            if (activeJobId && (!activeStreamId || streamId === activeStreamId) && wsBridge?.readyState === WebSocket.OPEN && text) {
                if (!activeStreamId) activeStreamId = streamId;
                interceptorChunksSent++;
                wsBridge.send(JSON.stringify({
                    type: "STREAM_CHUNK",
                    id: activeJobId,
                    text: text
                }));
            }
        } else if (type === "LCB_STREAM_DONE") {
            if (!activeStreamId && streamId) {
                activeStreamId = streamId;
            }
            if (activeStreamId && streamId && streamId !== activeStreamId) {
                lcbLog("Ignoring DONE from mismatched stream", { streamId, activeStreamId });
                return;
            }

            lcbLog(`Stream done for job ${activeJobId}, interceptorChunks=${interceptorChunksSent}, domChunks=${domChunksSent}`, { streamId });
            if (activeJobId && wsBridge?.readyState === WebSocket.OPEN) {
                if (activeWatchInterval) {
                    clearInterval(activeWatchInterval);
                    activeWatchInterval = null;
                }

                // If neither network interceptor nor DOM watcher captured chunks, extract from DOM as fallback
                if (interceptorChunksSent === 0 && domChunksSent === 0) {
                    await new Promise(r => setTimeout(r, 600));
                    const fallbackText = latestAssistantText();
                    if (fallbackText) {
                        lcbLog("Using DOM fallback text chunk", { length: fallbackText.length });
                        wsBridge.send(JSON.stringify({
                            type: "STREAM_CHUNK",
                            id: activeJobId,
                            text: fallbackText
                        }));
                    }
                }

                wsBridge.send(JSON.stringify({
                    type: "STREAM_DONE",
                    id: activeJobId
                }));
            }
            activeStreamId = null;
            setActiveJobId(null);
        } else if (type === "LCB_STREAM_ERROR") {
            if (activeStreamId && streamId && streamId !== activeStreamId) {
                return;
            }
            lcbWarn(`Stream error for job ${activeJobId}:`, error);
            if (activeJobId && wsBridge?.readyState === WebSocket.OPEN) {
                if (activeWatchInterval) {
                    clearInterval(activeWatchInterval);
                    activeWatchInterval = null;
                }
                wsBridge.send(JSON.stringify({
                    type: "STREAM_ERROR",
                    id: activeJobId,
                    error: error || "Stream failed"
                }));
            }
            activeStreamId = null;
            setActiveJobId(null);
        }
    });

    // Start CLI bridge on supported AI chat domains
    if (location.hostname.includes("chatgpt.com") || location.hostname.includes("openai.com") || location.hostname.includes("claude.ai") || location.hostname.includes("gemini") || location.hostname.includes("deepseek")) {
        initCliBridge();
    }
})();


