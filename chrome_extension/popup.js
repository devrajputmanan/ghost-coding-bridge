
const $ = (selector) => document.querySelector(selector);

function showStatus(message, kind = "") {
    const status = $("#status");
    status.textContent = message;
    status.className = kind;
}

async function testConnection() {
    showStatus("Testing connection…");

    try {
        const result = await chrome.runtime.sendMessage({
            type: "LCB_TEST_CONNECTION"
        });

        if (!result?.ok) {
            throw new Error(result?.error || "Connection failed.");
        }

        const count = result.projects.length;
        showStatus(
            `Connected successfully. ${count} project(s) registered.`,
            "good"
        );
    } catch (error) {
        showStatus(error.message, "bad");
    }
}

async function init() {
    const { bridgeToken } = await chrome.storage.local.get("bridgeToken");

    if (bridgeToken) {
        showStatus("A token is saved. Click Test connection to verify it.");
    } else {
        showStatus("Enter your local bridge token to get started.");
    }
}

$("#save").addEventListener("click", async () => {
    const value = $("#token").value.trim();

    if (!/^[a-f0-9]{64}$/i.test(value)) {
        showStatus(
            "The token should be the 64-character hexadecimal value from extension-token.txt.",
            "bad"
        );
        return;
    }

    await chrome.storage.local.set({ bridgeToken: value });
    $("#token").value = "";

    await testConnection();
});

$("#test").addEventListener("click", testConnection);

$("#clear").addEventListener("click", async () => {
    await chrome.storage.local.remove("bridgeToken");
    $("#token").value = "";
    showStatus("Saved token removed.");
});

init();
