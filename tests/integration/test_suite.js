import { test as base, chromium } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const test = base.extend({
    // Fixture to set up a temporary project for the test
    demoProject: async ({ }, use) => {
        const projectDir = path.resolve(__dirname, 'demo_project');
        if (!fs.existsSync(projectDir)) {
            fs.mkdirSync(projectDir, { recursive: true });
        }
        fs.writeFileSync(path.join(projectDir, 'README.md'), 'Hello from the demo project!');

        const calcCode = `// Buggy Calculator
const Calculator = {
    add: (a, b) => { return a + b; },
    subtract: (a, b) => { return a - b; },
    multiply: (a, b) => { return a * b; },
    divide: (a, b) => {
        if (b === 0) {
            console.error("Error: Division by zero!");
            return null;
        }
        // BUG: Should be a / b
        return a + b;
    }
};
module.exports = Calculator;`;
        fs.writeFileSync(path.join(projectDir, 'calculator.js'), calcCode);

        const tokenPath = path.resolve(__dirname, '../../data/extension-token.txt');
        const token = fs.readFileSync(tokenPath, 'utf8').trim();

        // Register the project via the API
        const response = await fetch('http://127.0.0.1:4317/api/projects', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                name: 'Integration Demo',
                rootPath: projectDir
            })
        });

        const data = await response.json();
        if (data.error) {
            // If already registered, we just need the ID.
            // In a real scenario, we'd search for the project by rootPath.
            // For this test, we'll just fetch all and find the one with this path.
            const projectsRes = await fetch('http://127.0.0.1:4317/api/projects', {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            const projectsData = await projectsRes.json();
            const project = projectsData.projects.find(p => p.rootPath === projectDir);
            if (!project) throw new Error("Could not find or create demo project");
            await use(project);
        } else {
            await use(data.project);
        }

        // Cleanup: we don't delete the project from DB here to avoid complexity,
        // but we could add a DELETE endpoint later.
    },

    context: async ({ }, use) => {
        const pathToExtension = path.resolve(__dirname, '../../chrome_extension');
        const tokenPath = path.resolve(__dirname, '../../data/extension-token.txt');
        let token = '';
        try {
            token = fs.readFileSync(tokenPath, 'utf8').trim();
        } catch (e) {
            console.warn('⚠️ Could not read extension-token.txt.');
        }

        const context = await chromium.launchPersistentContext('', {
            headless: false,
            args: [
                `--disable-extensions-except=${pathToExtension}`,
                `--load-extension=${pathToExtension}`,
            ],
        });

        await context.route('**/api/bootstrap', async (route) => {
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ token, version: "0.1.0" })
            });
        });

        await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        await context.grantPermissions(['clipboard-read', 'clipboard-write']);


        await use(context);
        await context.close();
    },

    injectToken: async ({ context }, use) => {
        const tokenPath = path.resolve(__dirname, '../../data/extension-token.txt');
        const token = fs.readFileSync(tokenPath, 'utf8').trim();
        const [worker] = await context.serviceWorkers();
        if (worker) {
            await worker.evaluate(async (t) => {
                await chrome.storage.local.set({ bridgeToken: t });
            }, token);
        }
        await use(token);
    },

    extensionId: async ({ context }, use) => {
        let [serviceWorker] = context.serviceWorkers();
        if (!serviceWorker)
            serviceWorker = await context.waitForEvent('serviceworker');
        const extensionId = serviceWorker.url().split('/')[2];
        await use(extensionId);
    },
});

export { expect } from '@playwright/test';
