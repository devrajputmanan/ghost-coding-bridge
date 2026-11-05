
const BRIDGE = "http://127.0.0.1:4317"; 

async function getToken() {
    const { bridgeToken } = await chrome.storage.local.get("bridgeToken");

    if (!bridgeToken) {
        throw new Error("Set your bridge token in the extension popup first.");
    }

    return bridgeToken;
}

async function bridgeApi(path, options = {}) {
    const token = await getToken();

    const response = await fetch(`${BRIDGE}/api${path}`, {
        ...options,
        cache: "no-store",
        headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${token}`,
            ...(options.headers || {})
        }
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
        throw new Error(data.error || `Bridge returned HTTP ${response.status}`);
    }

    return data;
}

function validateRelativePath(value) {
    if (typeof value !== "string" || !value.trim()) {
        throw new Error("A relative project path is required.");
    }

    if (
        value.includes("\0") ||
        value.startsWith("/") ||
        value.startsWith("\\") ||
        /^[a-zA-Z]:/.test(value) ||
        value.split(/[\\/]/).includes("..")
    ) {
        throw new Error("Only paths inside the selected project are allowed.");
    }

    return value;
}

function getToolsCatalog() {
    return [
        {
            name: "list_tools",
            description: "List all available local tools, their descriptions, arguments, and capabilities.",
            arguments: {}
        },
        {
            name: "list_files",
            description: "List files and directories in the repository.",
            arguments: {
                path: "Optional relative directory path to inspect (default: '.')",
                depth: "Optional directory traversal depth 0-4 (default: 3)",
                limit: "Optional maximum entries to return (default: 150, max: 300)"
            }
        },
        {
            name: "read_file",
            description: "Read the UTF-8 text contents of a project file with optional character pagination.",
            arguments: {
                path: "Relative project path to the file (required)",
                offset: "Optional character offset (default: 0)",
                limit: "Optional character limit (default: 25000, max: 25000)"
            }
        },
        {
            name: "search_files",
            description: "Search for text or regex patterns across text files in the project.",
            arguments: {
                query: "Search keyword or /regex/ (required)",
                path: "Optional relative subdirectory to restrict search (default: '.')",
                filePattern: "Optional extension filter, e.g. '*.js' or '*.py'"
            }
        },
        {
            name: "propose_patch",
            description: "Propose modifications to an existing file using a standard unified diff. Requires user approval in the dashboard.",
            arguments: {
                project_id: "The ID of the currently selected project (required)",
                path: "Relative path to existing file (required)",
                patch: "Standard unified diff patch string (required)",
                reason: "Brief explanation of the changes (required)"
            }
        },
        {
            name: "create_file",
            description: "Propose creating a new file in the repository. Requires user approval in the dashboard.",
            arguments: {
                project_id: "The ID of the currently selected project (required)",
                path: "Relative path to the new file (required)",
                content: "Complete UTF-8 file contents (required)",
                reason: "Brief explanation why this file is needed (required)"
            }
        },
        {
            name: "run_command",
            description: "Request execution of a terminal shell command (tests, builds, checks) in the project root. Requires user approval in the dashboard.",
            arguments: {
                project_id: "The ID of the currently selected project (required)",
                command: "Shell command string to execute, e.g. 'npm test' (required)",
                reason: "Brief explanation of why this command is being executed (required)"
            }
        }
    ];
}

async function executeReadTool(request, selectedProjectId) {
    if (
        !request ||
        request.type !== "local_tool_call" ||
        typeof request.id !== "string" ||
        request.id.length > 100
    ) {
        throw new Error("Invalid tool request envelope.");
    }

    if (!selectedProjectId) {
        throw new Error("Select a project in the extension panel first.");
    }

    const args = request.arguments || {};

    // The selected project is authoritative. Do not let a model switch projects.
    if (
        args.project_id &&
        args.project_id !== selectedProjectId
    ) {
        throw new Error("The request's project does not match the selected project.");
    }

    if (request.tool === "list_tools") {
        return {
            type: "local_tool_result",
            id: request.id,
            success: true,
            result: {
                project_id: selectedProjectId,
                tools: getToolsCatalog()
            }
        };
    }

    if (request.tool === "list_files") {
        const relativePath = args.path === undefined
            ? "."
            : validateRelativePath(args.path);

        const depth = Number.isInteger(args.depth)
            ? Math.max(0, Math.min(args.depth, 4))
            : 3;

        const data = await bridgeApi(
            `/projects/${encodeURIComponent(selectedProjectId)}/tree` +
            `?path=${encodeURIComponent(relativePath)}&depth=${depth}`
        );

        // Avoid flooding the chat with a huge repository tree.
        const entries = data.entries || [];
        const limit = Number.isInteger(args.limit) && args.limit > 0
            ? Math.min(args.limit, 300)
            : 150;

        return {
            type: "local_tool_result",
            id: request.id,
            success: true,
            result: {
                ...data,
                totalEntries: entries.length,
                entriesTruncated: entries.length > limit,
                entries: entries.slice(0, limit)
            }
        };
    }

    if (request.tool === "search_files") {
        if (typeof args.query !== "string" || !args.query.trim()) {
            throw new Error("search_files requires a non-empty query string.");
        }

        const relativePath = args.path === undefined
            ? "."
            : validateRelativePath(args.path);

        const data = await bridgeApi(
            `/projects/${encodeURIComponent(selectedProjectId)}/search`,
            {
                method: "POST",
                body: JSON.stringify({
                    query: args.query.trim(),
                    path: relativePath,
                    filePattern: typeof args.filePattern === "string" ? args.filePattern.trim() : ""
                })
            }
        );

        return {
            type: "local_tool_result",
            id: request.id,
            success: true,
            result: data
        };
    }

    if (request.tool === "read_file") {
        const relativePath = validateRelativePath(args.path);

        const data = await bridgeApi(
            `/projects/${encodeURIComponent(selectedProjectId)}/read`,
            {
                method: "POST",
                body: JSON.stringify({ path: relativePath })
            }
        );

        // Limit what gets copied into a chat conversation.
        const maxChars = 25000;
        const content = data.content || "";

        return {
            type: "local_tool_result",
            id: request.id,
            success: true,
            result: {
                ...data,
                content: content.slice(0, maxChars),
                contentTruncated: content.length > maxChars
            }
        };
    }


    if (request.tool === "propose_patch") {
        if (typeof args.project_id !== "string") {
            throw new Error("propose_patch requires project_id.");
        }

        const relativePath = validateRelativePath(args.path);

        if (
            args.project_id !== selectedProjectId ||
            !(
                (typeof args.patch === "string" && args.patch.trim()) ||
                (typeof args.patchBase64 === "string" && args.patchBase64)
            ) ||
            (args.patch !== undefined && args.patchBase64 !== undefined)
        ) {
            throw new Error(
                "propose_patch requires the selected project and either patch or patchBase64."
            );
        }

        const data = await bridgeApi(
            `/projects/${encodeURIComponent(selectedProjectId)}/operations/patch`,
            {
                method: "POST",

                body: JSON.stringify({
                    path: relativePath,
                    ...(args.patchBase64 !== undefined
                        ? { patchBase64: args.patchBase64 }
                        : { patch: args.patch }),
                    reason: typeof args.reason === "string"
                        ? args.reason
                        : "AI-proposed file patch"
                })

            }
        );

        return {
            type: "local_tool_result",
            id: request.id,
            success: true,
            approvalRequired: true,
            operationId: data.operationId,
            result: {
                operationId: data.operationId,
                status: "pending",
                path: relativePath,
                message: data.message
            }
        };
    }

    if (request.tool === "create_file") {
        if (typeof args.project_id !== "string") {
            throw new Error("create_file requires project_id.");
        }

        const relativePath = validateRelativePath(args.path);

        if (
            args.project_id !== selectedProjectId ||
            !(
                typeof args.content === "string" ||
                typeof args.contentBase64 === "string"
            ) ||
            (args.content !== undefined && args.contentBase64 !== undefined)
        ) {
            throw new Error(
                "create_file requires the selected project and either content or contentBase64."
            );
        }

        const data = await bridgeApi(
            `/projects/${encodeURIComponent(selectedProjectId)}/operations/create-file`,
            {
                method: "POST",

                body: JSON.stringify({
                    path: relativePath,
                    ...(args.contentBase64 !== undefined
                        ? { contentBase64: args.contentBase64 }
                        : { content: args.content }),
                    reason: typeof args.reason === "string"
                        ? args.reason
                        : "AI-proposed new file"


                })
            }
        );

        return {
            type: "local_tool_result",
            id: request.id,
            success: true,
            approvalRequired: true,
            operationId: data.operationId,
            result: {
                operationId: data.operationId,
                status: "pending",
                path: relativePath,
                message: data.message
            }
        };
    }

    if (request.tool === "run_command") {
        if (typeof args.project_id !== "string") {
            throw new Error("run_command requires project_id.");
        }

        if (args.project_id !== selectedProjectId) {
            throw new Error("The request's project does not match the selected project.");
        }

        if (typeof args.command !== "string" || !args.command.trim()) {
            throw new Error("run_command requires a non-empty command string.");
        }

        const data = await bridgeApi(
            `/projects/${encodeURIComponent(selectedProjectId)}/operations/command`,
            {
                method: "POST",
                body: JSON.stringify({
                    command: args.command.trim(),
                    reason: typeof args.reason === "string" && args.reason.trim()
                        ? args.reason.trim()
                        : "AI-requested terminal command"
                })
            }
        );

        const opId = data.operation?.id || data.operationId;

        return {
            type: "local_tool_result",
            id: request.id,
            success: true,
            approvalRequired: true,
            operationId: opId,
            result: {
                operationId: opId,
                status: "pending",
                command: args.command.trim(),
                message: data.message
            }
        };
    }

    throw new Error(
        `Tool "${request.tool}" is not recognized. Allowed tools: list_tools, list_files, read_file, search_files, propose_patch, create_file, run_command.`
    );
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "LCB_TEST_CONNECTION") {
        bridgeApi("/projects")
            .then(data => sendResponse({ ok: true, projects: data.projects || [] }))
            .catch(error => sendResponse({ ok: false, error: error.message }));

        return true;
    }

    if (message?.type === "LCB_GET_PROJECTS") {
        bridgeApi("/projects")
            .then(data => sendResponse(data))
            .catch(error => sendResponse({ error: error.message }));

        return true;
    }

    if (message?.type === "LCB_EXECUTE_READ_TOOL") {
        executeReadTool(message.request, message.selectedProjectId)
            .then(result => sendResponse(result))
            .catch(error => sendResponse({ error: error.message }));

        return true;
    }


    if (message?.type === "LCB_GET_OPERATION") {
        const operationId = message.operationId;

        if (
            typeof operationId !== "string" ||
            !/^[0-9a-f-]{36}$/i.test(operationId)
        ) {
            sendResponse({ error: "Invalid operation ID." });
            return;
        }
        bridgeApi(`/operations/${encodeURIComponent(operationId)}`)
            .then(sendResponse)
            .catch(error => sendResponse({ error: error.message }));

        return true;
    }

});
