import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createPdfFixtureCorpus } from "../fixtures/pdf/create-corpus.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const webRoot = path.join(root, "dist", "web");
const pdfPath = path.join(webRoot, "reader-device-e2e.pdf");

const pickerInjection = [
  "(() => {",
  "  const nativeClick = HTMLInputElement.prototype.click;",
  "  HTMLInputElement.prototype.click = function () {",
  "    if (this.type === 'file' && this.accept.includes('.pdf')) {",
  "      const input = this;",
  "      void fetch('/reader-device-e2e.pdf').then((response) => response.arrayBuffer()).then((bytes) => {",
  "        const transfer = new DataTransfer();",
  "        transfer.items.add(new File([bytes], 'reader-device-e2e.pdf', { type: 'application/pdf' }));",
  "        Object.defineProperty(input, 'files', { configurable: true, value: transfer.files });",
  "        input.dispatchEvent(new Event('change', { bubbles: true }));",
  "      }).catch((error) => { window.__shelfUploadError = String(error); });",
  "      return;",
  "    }",
  "    return Reflect.apply(nativeClick, this, []);",
  "  };",
  "})();",
].join("\n");

async function chromePath() {
  for (const candidate of [
    process.env.CHROME_BIN,
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium-browser",
  ].filter(Boolean)) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

function cdpConnection(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 0;
  const ready = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("Chrome DevTools connection failed.")), { once: true });
  });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (typeof message.id !== "number") return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result ?? {});
  });
  return {
    socket,
    ready,
    async send(method, params = {}) {
      const id = ++nextId;
      const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      socket.send(JSON.stringify({ id, method, params }));
      return promise;
    },
    async evaluate(expression) {
      const result = await this.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (result.exceptionDetails) {
        throw new Error(result.result?.description ?? result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      }
      return result.result?.value;
    },
  };
}

test("Chromium emulates phone/tablet accessibility, keyboard, RTL isolation, contrast, and reduced motion", async (context) => {
  const chrome = await chromePath();
  if (!chrome) {
    context.skip("Chromium is unavailable; CI must provide CHROME_BIN.");
    return;
  }

  const corpus = createPdfFixtureCorpus();
  const pdf = corpus.get("mixed-page-sizes.pdf");
  assert.ok(pdf instanceof Uint8Array);
  await writeFile(pdfPath, pdf);

  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname);
      const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/u, "");
      const file = path.resolve(webRoot, relative);
      if (!file.startsWith(webRoot + path.sep)) {
        response.writeHead(403).end();
        return;
      }
      const bytes = await readFile(file);
      const extension = path.extname(file);
      const contentType = extension === ".js" || extension === ".mjs" ? "text/javascript"
        : extension === ".css" ? "text/css"
          : extension === ".svg" ? "image/svg+xml"
            : extension === ".webmanifest" ? "application/manifest+json"
              : extension === ".pdf" ? "application/pdf"
                : extension === ".wasm" ? "application/wasm"
                  : "text/html";
      response.writeHead(200, { "content-type": contentType, "cache-control": "public, max-age=3600" });
      response.end(bytes);
    } catch {
      if (!response.headersSent) response.writeHead(404).end();
      else response.destroy();
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Device emulation server did not bind.");
  const origin = "http://127.0.0.1:" + String(address.port);
  const profile = await mkdtemp(path.join(os.tmpdir(), "shelf-device-emulation-"));
  const browser = spawn(chrome, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    "--user-data-dir=" + profile,
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });

  let cdp;
  try {
    const debugUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Chrome DevTools endpoint timed out.")), 12000);
      browser.stderr.on("data", (chunk) => {
        const match = String(chunk).match(/DevTools listening on (ws:\/\/[^\s]+)/u);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      browser.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error("Chrome exited: " + String(code)));
      });
    });

    const debugPort = new URL(debugUrl).port;
    const targetResponse = await fetch(
      "http://127.0.0.1:" + debugPort + "/json/new?" + encodeURIComponent(origin + "/"),
      { method: "PUT" },
    );
    if (!targetResponse.ok) throw new Error("Could not create Chrome target: " + targetResponse.status);
    const target = await targetResponse.json();
    cdp = cdpConnection(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
    });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: pickerInjection });
    await cdp.send("Page.navigate", { url: origin + "/" });

    async function waitFor(expression, description, timeoutMs = 20000) {
      const started = Date.now();
      let lastError = null;
      while (Date.now() - started < timeoutMs) {
        try {
          const value = await cdp.evaluate(expression);
          if (value) return value;
        } catch (error) {
          lastError = error;
        }
        await new Promise((resolve) => setTimeout(resolve, 75));
      }
      throw new Error("Timed out waiting for " + description +
        (lastError instanceof Error ? ": " + lastError.message : ""));
    }

    async function click(selector, description) {
      assert.equal(await waitFor(
        "Boolean(document.querySelector(" + JSON.stringify(selector) + "))",
        description + " control",
      ), true);
      await cdp.evaluate("document.querySelector(" + JSON.stringify(selector) + ").click()");
    }

    await waitFor("Boolean(document.querySelector('.library-catalog-title'))", "Shelf library boot");
    await click(".shelf-actions .button-primary", "Import a copy");
    await waitFor(
      "Boolean(document.querySelector('.library-card button')?.textContent.includes('Open PDF'))",
      "imported test PDF",
    );
    await click(".library-card button", "Open PDF");
    await waitFor(
      "Boolean(document.querySelector('.reader-page-mount .textLayer span') && " +
      "document.querySelector('.reader-page-mount .textLayer').textContent.includes('Searchable sample passage'))",
      "rendered Reader workspace",
      30000,
    );

    const mobile = await cdp.evaluate(
      "(() => { const viewport = document.documentElement.clientWidth; " +
      "const navigation = document.querySelector('.reader-navigation'); " +
      "const buttons = [...navigation.querySelectorAll('button')]; " +
      "const search = document.querySelector('.reader-search-input'); " +
      "const close = [...document.querySelectorAll('.reader-trailing-controls button')].find((button) => button.textContent === 'Close'); " +
      "return { viewport, documentWidth: document.documentElement.scrollWidth, " +
      "stageWidth: document.querySelector('.reader-stage').getBoundingClientRect().width, " +
      "navigationVisible: buttons.every((button) => button.getBoundingClientRect().width > 0), " +
      "searchVisible: search.getBoundingClientRect().width > 0, closeVisible: close.getBoundingClientRect().width > 0, " +
      "touchTargets: buttons.map((button) => button.getBoundingClientRect().height), " +
      "stageRole: document.querySelector('.reader-stage').getAttribute('role'), " +
      "stageLabel: document.querySelector('.reader-stage').getAttribute('aria-label'), " +
      "shortcuts: document.querySelector('.reader-stage').getAttribute('aria-keyshortcuts') }; })()",
    );
    assert.ok(mobile.documentWidth <= mobile.viewport, "phone Reader must not overflow horizontally");
    assert.ok(mobile.stageWidth > 200, "PDF page area must remain usable at phone width");
    assert.equal(mobile.navigationVisible, true);
    assert.equal(mobile.searchVisible, true);
    assert.equal(mobile.closeVisible, true);
    assert.ok(mobile.touchTargets.every((height) => height >= 44), "page navigation controls must retain 44px touch targets");
    assert.equal(mobile.stageRole, "region");
    assert.match(mobile.stageLabel, /PDF pages/u);
    assert.match(mobile.shortcuts, /PageDown/u);

    await cdp.evaluate("document.querySelector('.reader-stage').focus()");
    await cdp.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown", key: "PageDown", code: "PageDown",
      windowsVirtualKeyCode: 34, nativeVirtualKeyCode: 34,
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp", key: "PageDown", code: "PageDown",
      windowsVirtualKeyCode: 34, nativeVirtualKeyCode: 34,
    });
    await waitFor("document.querySelector('[aria-label=\\"Go to page\\"]')?.value === '2'", "keyboard PageDown navigation");
    await cdp.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown", key: "PageUp", code: "PageUp",
      windowsVirtualKeyCode: 33, nativeVirtualKeyCode: 33,
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp", key: "PageUp", code: "PageUp",
      windowsVirtualKeyCode: 33, nativeVirtualKeyCode: 33,
    });
    await waitFor("document.querySelector('[aria-label=\\"Go to page\\"]')?.value === '1'", "keyboard PageUp navigation");

    const rtl = await cdp.evaluate(
      "(() => { const excerpt = document.querySelector('.reader-selection-text'); " +
      "excerpt.textContent = 'مثال مختلط RTL/LTR CODE-123'; " +
      "return { dir: excerpt.dir, computedDirection: getComputedStyle(excerpt).direction, " +
      "unicodeBidi: getComputedStyle(excerpt).unicodeBidi }; })()",
    );
    assert.equal(rtl.dir, "auto");
    assert.equal(rtl.computedDirection, "rtl");
    assert.equal(rtl.unicodeBidi, "plaintext");

    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 768, height: 1024, deviceScaleFactor: 1, mobile: true,
    });
    const tablet = await cdp.evaluate(
      "({ viewport: document.documentElement.clientWidth, documentWidth: document.documentElement.scrollWidth, " +
      "stageWidth: document.querySelector('.reader-stage').getBoundingClientRect().width, " +
      "navigationWidth: document.querySelector('.reader-navigation').getBoundingClientRect().width })",
    );
    assert.ok(tablet.documentWidth <= tablet.viewport, "tablet Reader must not overflow horizontally");
    assert.ok(tablet.stageWidth > 300);
    assert.ok(tablet.navigationWidth > 0);

    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    const desktop = await cdp.evaluate(
      "({ viewport: document.documentElement.clientWidth, documentWidth: document.documentElement.scrollWidth })",
    );
    assert.ok(desktop.documentWidth <= desktop.viewport);

    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    const reducedMotion = await cdp.evaluate(
      "(() => ({ matches: matchMedia('(prefers-reduced-motion: reduce)').matches, " +
      "transition: getComputedStyle(document.querySelector('.reader-toolbar button')).transitionDuration, " +
      "animation: getComputedStyle(document.querySelector('.reader-toolbar button')).animationDuration, " +
      "scroll: getComputedStyle(document.documentElement).scrollBehavior }))()",
    );
    assert.equal(reducedMotion.matches, true);
    assert.ok(parseFloat(reducedMotion.transition) <= 0.0001);
    assert.ok(parseFloat(reducedMotion.animation) <= 0.0001);
    assert.equal(reducedMotion.scroll, "auto");

    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-contrast", value: "more" }],
    });
    const contrast = await cdp.evaluate(
      "(() => ({ matches: matchMedia('(prefers-contrast: more)').matches, " +
      "toolbarBorder: getComputedStyle(document.querySelector('.reader-toolbar')).borderTopWidth, " +
      "stageBorder: getComputedStyle(document.querySelector('.reader-stage')).borderTopWidth }))()",
    );
    assert.equal(contrast.matches, true);
    assert.equal(contrast.toolbarBorder, "2px");
    assert.equal(contrast.stageBorder, "2px");

    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "forced-colors", value: "active" }],
    });
    const forcedColors = await cdp.evaluate(
      "(() => ({ matches: matchMedia('(forced-colors: active)').matches, " +
      "pageAdjustment: getComputedStyle(document.querySelector('.reader-page-mount')).forcedColorAdjust, " +
      "toolbarBorder: getComputedStyle(document.querySelector('.reader-toolbar')).borderTopStyle }))()",
    );
    assert.equal(forcedColors.matches, true);
    assert.equal(forcedColors.pageAdjustment, "none");
    assert.equal(forcedColors.toolbarBorder, "solid");
  } finally {
    cdp?.socket.close();
    const browserClosed = browser.exitCode !== null || browser.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => browser.once("close", resolve));
    browser.kill("SIGTERM");
    await browserClosed;
    await new Promise((resolve) => server.close(resolve));
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(pdfPath, { force: true });
  }
});
