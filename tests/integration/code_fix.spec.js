import { test, expect } from './test_suite';
import fs from 'node:fs';
import path from 'node:path';

test.describe('Local Coding Bridge Code Fix Validation', () => {
  test('should find and fix a specific bug in a javascript file', async ({ context, page, demoProject, injectToken }) => {
    console.log('🌐 Navigating to ChatGPT...');
    await page.goto('https://chatgpt.com');

    // Give the extension a moment to load
    await page.waitForTimeout(3000);

    console.log('🖱️ Opening LCB Panel...');
    const launcher = page.locator('#lcb-launcher');
    await expect(launcher).toBeVisible({ timeout: 15000 });
    await launcher.click();

    console.log('⚙️ Enabling auto read-only loop...');
    const autoLoopBtn = page.locator('#lcb-auto-loop');
    await expect(autoLoopBtn).toBeVisible();

    const btnText = await autoLoopBtn.textContent();
    if (btnText.includes('Enable')) {
      await autoLoopBtn.click();
    }

    console.log('🛠️ Selecting the Demo Project...');
    const projectSelect = page.locator('#lcb-project');
    await expect(projectSelect).toBeVisible();

    await projectSelect.selectOption({ value: demoProject.id });
    console.log(`Selected project: ${demoProject.name} (${demoProject.id})`);

    console.log('📋 Copying instructions...');
    const copyBtn = page.locator('#lcb-copy-instructions');
    await expect(copyBtn).toBeVisible();
    await copyBtn.click();

    console.log('✍️ Pasting instructions and adding custom prompt...');
    const composer = page.getByLabel('Chat with ChatGPT');
    await expect(composer).toBeVisible();

    await composer.click();

    await page.keyboard.press('ControlOrMeta+V');

    const clipboard_text = page.evaluate("navigator.clipboard.readText()")

    const customPrompt = `${clipboard_text} \n\nRight now u should call list and read operations to know the structure of the application. Find the calculator file, read it, and fix the bug in the divide function (it is currently adding instead of dividing). Make only 3 calls - first list, then read, then patch. Do not reply anything other than the Requests for the next 3 calls.`;

    await page.keyboard.insertText(customPrompt);
    console.log('Pasted instructions with custom prompt.');

    await composer.press('Enter');

    console.log('⌛ Waiting for AI to request a patch...');
    console.log('👉 ACTION REQUIRED: Please approve the patch in the Local Coding Bridge Dashboard (http://127.0.0.1:4317)');

    const absoluteCalcPath = path.resolve(demoProject.rootPath, 'calculator.js');

    let updated = false;
    const timeout = Date.now() + 60 * 1000; // 60 second timeout for manual approval

    while (Date.now() < timeout) {
      if (fs.existsSync(absoluteCalcPath)) {
        const content = fs.readFileSync(absoluteCalcPath, 'utf8');
        if (content.includes('return a / b;')) {
          updated = true;
          break;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
    }

    if (!updated) {
      throw new Error('Timed out waiting for calculator.js to be fixed. Did you approve the request in the dashboard?');
    }

    console.log('✅ SUCCESS: calculator.js was fixed! Full loop verified.');
  });
});
