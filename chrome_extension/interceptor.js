// Interceptor running in the page's MAIN world (ChatGPT execution context).
// Wraps window.fetch to capture real-time streaming tokens directly from the network.

(() => {
    if (window.__lcbInterceptorInstalled) return;
    window.__lcbInterceptorInstalled = true;

    console.log("[LCB Interceptor] Active in MAIN world");

    const originalFetch = window.fetch;

    window.fetch = async function (...args) {
        const url = typeof args[0] === "string" ? args[0] : (args[0]?.url || "");
        const init = args[1] || (typeof args[0] === "object" ? args[0] : {});
        const method = (init.method || args[0]?.method || "GET").toUpperCase();
        
        // Match conversation message POST endpoints in ChatGPT, Claude.ai, and DeepSeek
        const isClaudeAi = location.hostname.includes("claude.ai");
        const isDeepSeek = location.hostname.includes("deepseek");
        const isConversationPost = 
            method === "POST" && (
                (isClaudeAi && (url.includes("completion") || url.includes("chat_conversations") || url.includes("append_message"))) ||
                (isDeepSeek && (url.includes("completion") || url.includes("chat"))) ||
                (!isClaudeAi && !isDeepSeek && url.includes("conversation") && !url.includes("conversations") && !url.includes("gen_title") && !url.includes("lat/r"))
            );

        if (!isConversationPost) {
            return originalFetch.apply(this, args);
        }

        const providerName = isClaudeAi ? "Claude.ai" : (isDeepSeek ? "DeepSeek" : "ChatGPT");
        console.log(`[LCB Interceptor] Intercepted ${providerName} generation POST:`, method, url);

        try {
            const response = await originalFetch.apply(this, args);

            if (!response.ok || !response.body) {
                return response;
            }

            const contentType = response.headers?.get("content-type") || "";
            // If it is explicitly pure application/json (e.g. an error object), do not tee as SSE
            if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
                console.log("[LCB Interceptor] Non-streaming JSON response, passing through:", contentType);
                return response;
            }

            const streamId = "stream_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
            console.log(`[LCB Interceptor] Stream confirmed (${streamId}), teeing for LCB`);

            // Split the readable stream into two identical streams:
            // 1. uiStream: passes untouched to ChatGPT frontend React rendering
            // 2. captureStream: consumed by LCB to extract raw text chunks
            const [uiStream, captureStream] = response.body.tee();

            // Read captureStream asynchronously in background
            readSseStream(captureStream, streamId);

            // Return new Response with uiStream to ChatGPT
            return new Response(uiStream, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers
            });
        } catch (err) {
            console.error("[LCB Interceptor] Error during fetch interception:", err);
            return originalFetch.apply(this, args);
        }
    };

    function appendOrDiffText(text, state) {
        if (!text || typeof text !== "string") return null;

        // Strip stray metadata UUID chains before tracking/diffing
        const sanitized = text.replace(/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})+/gi, "");
        if (!sanitized) return null;

        // Exact duplicate of tracked cumulative text
        if (state.text && sanitized === state.text) return null;

        // Cumulative snapshot extending previous text
        if (state.text && sanitized.length > state.text.length && sanitized.startsWith(state.text)) {
            const delta = sanitized.slice(state.text.length);
            state.text = sanitized;
            return delta;
        }

        // Stale snapshot that is already contained in tracked text
        if (state.text && state.text.startsWith(sanitized)) {
            return null;
        }

        // Dominant common prefix recovery (>= 70% overlap):
        // Treat slightly diverged cumulative snapshots as an extension of the common prefix
        // instead of duplicating the entire string into state.text
        if (state.text && sanitized.length >= state.text.length) {
            let common = 0;
            while (common < state.text.length && common < sanitized.length && state.text[common] === sanitized[common]) {
                common++;
            }
            if (common >= Math.floor(state.text.length * 0.7)) {
                const delta = sanitized.slice(common);
                state.text = sanitized;
                return delta || null;
            }
        }

        // Delta chunk to append (for incremental deltas)
        state.text += sanitized;
        return sanitized;
    }

    function extractTextChunks(data, lastCumulative) {
        const out = [];
        if (!data) return out;

        // OpenAI / DeepSeek format: data.choices[0].delta.content (or reasoning_content / text)
        if (Array.isArray(data.choices)) {
            for (const choice of data.choices) {
                const text = choice.delta?.content || choice.delta?.reasoning_content || choice.text || "";
                if (text) out.push(text);
            }
            return out;
        }

        // Claude.ai native event format: data.type === "content_block_delta"
        if (data.type === "content_block_delta" && data.delta) {
            const text = data.delta.text || data.delta.partial_json || "";
            if (text) out.push(text);
            return out;
        }

        // Claude.ai legacy completion format: data.completion
        if (typeof data.completion === "string") {
            const delta = appendOrDiffText(data.completion, lastCumulative);
            if (delta) out.push(delta);
            return out;
        }

        // 1. Array of delta operations
        if (Array.isArray(data)) {
            for (const item of data) {
                out.push(...extractTextChunks(item, lastCumulative));
            }
            return out;
        }

        // 2. Wrapped in data.v array
        if (Array.isArray(data.v)) {
            for (const item of data.v) {
                out.push(...extractTextChunks(item, lastCumulative));
            }
            return out;
        }

        // 3. Patch operation: {"p": "/message/content/parts/0", "v": "..."}
        if (typeof data.p === "string") {
            const path = data.p;
            // Explicitly exclude metadata, citations, references, author, status, and content_type
            const isMetadataOrCitation =
                path.includes("metadata") ||
                path.includes("reference") ||
                path.includes("citation") ||
                path.includes("content_type") ||
                path.includes("author") ||
                path.includes("status") ||
                path.includes("user_context");

            // Must match /message/content/parts/<index>
            if (!isMetadataOrCitation && /^\/message\/content\/parts(?:\/\d+)?(?:\/.*)?$/.test(path)) {
                const textVal = typeof data.v === "string" ? data.v : (typeof data.d === "string" ? data.d : "");
                // Discard pure UUID strings (e.g. metadata IDs that leaked through path)
                const isUuidOnly = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(textVal.trim());
                if (textVal && !isUuidOnly) {
                    const delta = appendOrDiffText(textVal, lastCumulative);
                    if (delta) out.push(delta);
                }
            }
            return out;
        }

        // 4. Snapshot format: data.v?.message or data.message
        const message = data.v?.message || data.message;
        if (message && message.author?.role === "assistant" && message.content) {
            const parts = message.content.parts;
            if (Array.isArray(parts)) {
                const fullText = parts
                    .filter(p => typeof p === "string")
                    .map(p => p.replace(/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})+/gi, ""))
                    .join("");
                const delta = appendOrDiffText(fullText, lastCumulative);
                if (delta) out.push(delta);
            }
        }

        return out;
    }

    async function readSseStream(stream, streamId) {
        const reader = stream.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";
        const lastCumulative = { text: "" };
        let doneSent = false;

        function sendDone() {
            if (!doneSent) {
                doneSent = true;
                window.postMessage({ type: "LCB_STREAM_DONE", streamId }, "*");
            }
        }

        window.postMessage({ type: "LCB_STREAM_START", streamId }, "*");

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split("\n");
                buffer = lines.pop() || ""; // keep incomplete line in buffer

                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed || trimmed.startsWith(":")) continue; // SSE comments / keepalive

                    if (trimmed === "data: [DONE]" || trimmed === "event: message_stop" || trimmed === "event: done") {
                        sendDone();
                        return;
                    }

                    if (trimmed.startsWith("data: ")) {
                        const jsonStr = trimmed.slice(6);
                        try {
                            const data = JSON.parse(jsonStr);

                            // Check for completion/message_stop
                            if (data.type === "message_stop" || Boolean(data.stop_reason) || Boolean(data.delta?.stop_reason) || data.choices?.some(c => c.finish_reason === "stop" || c.finish_reason === "tool_calls")) {
                                sendDone();
                                return;
                            }

                            // Check for error
                            if (data.error) {
                                window.postMessage({
                                    type: "LCB_STREAM_ERROR",
                                    streamId,
                                    error: typeof data.error === "string" ? data.error : (data.error.message || "Upstream error")
                                }, "*");
                                return;
                            }

                            const chunks = extractTextChunks(data, lastCumulative);
                            for (const chunk of chunks) {
                                window.postMessage({
                                    type: "LCB_STREAM_CHUNK",
                                    streamId,
                                    text: chunk
                                }, "*");
                            }
                        } catch {
                            // Non-JSON SSE line, ignore
                        }
                    }
                }
            }

            // Stream ended naturally
            sendDone();
        } catch (err) {
            console.error("[LCB Interceptor] Stream read error:", err);
            window.postMessage({ type: "LCB_STREAM_ERROR", streamId, error: err.message }, "*");
        }
    }
})();
