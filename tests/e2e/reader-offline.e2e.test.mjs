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
const pdfPath = path.join(webRoot, "reader-e2e.pdf");

const pickerInjection = [
  "(() => {",
  "  const nativeClick = HTMLInputElement.prototype.click;",
  "  HTMLInputElement.prototype.click = function () {",
  "    if (this.type === 'file' && this.accept.includes('.pdf')) {",
  "      const input = this;",
  "      void fetch('/reader-e2e.pdf').then((response) => {",
  "        if (!response.ok) throw new Error('PDF fixture request failed: ' + response.status);",
  "        return response.arrayBuffer();",
  "      }).then((bytes) => {",
  "        const transfer = new DataTransfer();",
  "        transfer.items.add(new File([bytes], 'reader-e2e.pdf', { type: 'application/pdf' }));",
  "        Object.defineProperty(input, 'files', { configurable: true, value: transfer.files });",
  "        input.dispatchEvent(new Event('change', { bubbles: true }));",
  "      }).catch((error) => { window.__shelfUploadError = String(error); });",
  "      return;",
  "    }",
  "    return Reflect.apply(nativeClick, this, []);",
  "  };",
  "  window.prompt = () => 'Persisted Reader E2E note';",
  "  window.confirm = () => true;",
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
  const consoleErrors = [];
  let nextId = 0;
  const ready = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("Chrome DevTools connection failed.")), { once: true });
  });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") {
      consoleErrors.push((message.params.args ?? []).map((item) =>
        item.value ?? item.description ?? JSON.stringify(item)).join(" "));
    }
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
    consoleErrors,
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

test("Chromium imports, reads, searches, annotates, resumes, and reopens Shelf offline", async (context) => {
  const chrome = await chromePath();
  if (!chrome) {
    context.skip("Chromium is unavailable; CI must provide CHROME_BIN.");
    return;
  }

  const corpus = createPdfFixtureCorpus();
  const pdf = corpus.get("mixed-page-sizes.pdf");
  assert.ok(pdf instanceof Uint8Array, "the deterministic two-page PDF fixture must exist");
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
                  : extension === ".json" ? "application/json"
                    : "text/html";
      response.writeHead(200, {
        "content-type": contentType,
        "cache-control": "public, max-age=3600",
        "accept-ranges": "bytes",
      });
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
  if (!address || typeof address === "string") throw new Error("Reader E2E server did not bind.");
  const origin = "http://127.0.0.1:" + String(address.port);

  const profile = await mkdtemp(path.join(os.tmpdir(), "shelf-offline-reader-chrome-"));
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
    await cdp.send("Network.enable");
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

    const swReady = await cdp.evaluate(
      "(async () => { if (!('serviceWorker' in navigator)) return { supported: false }; " +
      "const registration = await navigator.serviceWorker.ready; " +
      "return { supported: true, scope: registration.scope }; })()",
    );
    assert.equal(swReady.supported, true, "Shelf must register its local offline application shell");

    await waitFor("Boolean(navigator.serviceWorker.controller)", "service worker control");
    await cdp.send("Page.reload");
    await waitFor(
      "Boolean(document.querySelector('.library-catalog-title') && navigator.serviceWorker.controller)",
      "controlled application reload",
    );

    await click(".shelf-actions .button-primary", "Import a copy");
    await waitFor(
      "Boolean(document.querySelector('.library-card button')?.textContent.includes('Open PDF'))",
      "imported PDF library card",
    );
    const importedTitle = await cdp.evaluate("document.querySelector('.library-card-title')?.textContent");
    assert.equal(importedTitle, "reader-e2e.pdf");

    await click(".library-card button", "Open PDF");
    await waitFor(
      "Boolean(document.querySelector('.reader-page-mount .textLayer span') && " +
      "document.querySelector('.reader-page-mount .textLayer').textContent.includes('Searchable sample passage'))",
      "rendered PDF text layer",
      30000,
    );

    await cdp.evaluate(
      "(() => { const input = document.querySelector('.reader-search-input'); " +
      "input.value = 'Searchable sample passage'; " +
      "document.querySelector('.reader-search-controls button').click(); })()",
    );
    const searchSummary = await waitFor(
      "(() => { const node = document.querySelector('.reader-search-summary'); " +
      "return node && !node.textContent.startsWith('Searching') && node.textContent; })()",
      "local text search results",
      30000,
    );
    assert.match(searchSummary, /matches in 2 pages/u, "browser errors: " + cdp.consoleErrors.join("\n"));

    const selected = await cdp.evaluate(
      "(() => { const spans = [...document.querySelectorAll('.reader-page-mount .textLayer span')]; " +
      "const phrase = 'Searchable sample passage for end-to-end tests.'; " +
      "const span = spans.find((item) => item.textContent.includes(phrase)); " +
      "if (!span || !span.firstChild || span.firstChild.nodeType !== Node.TEXT_NODE) return false; " +
      "const start = span.firstChild.textContent.indexOf(phrase); const range = document.createRange(); " +
      "range.setStart(span.firstChild, start); range.setEnd(span.firstChild, start + phrase.length); " +
      "const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range); return true; })()",
    );
    assert.equal(selected, true, "the generated PDF must expose selectable text in Chromium");

    await waitFor(
      "Boolean(!document.querySelector('.reader-selection-panel').hidden && " +
      "document.querySelector('.reader-selection-text').textContent.includes('Searchable sample passage'))",
      "selected passage anchor",
    );
    await click(".reader-selection-panel button", "Save highlight");
    await waitFor(
      "document.querySelector('.shelf-status')?.textContent === 'Highlight saved.'",
      "persisted highlight acknowledgement",
    );

    await click(".reader-navigation [aria-label='Next page']", "next page");
    await waitFor("document.querySelector('[aria-label=\"Go to page\"]')?.value === '2'", "second-page reading position");
    await click(".reader-trailing-controls button:last-child", "close Reader");
    await waitFor(
      "document.querySelector('.shelf-status')?.textContent.includes('PDF was closed')",
      "Reader close and progress flush",
    );

    await waitFor(
      "(async () => { const { IndexedDbShelfStore } = await import('/assets/packages/platform-adapters/index.js'); " +
      "const store = new IndexedDbShelfStore(); const documents = await store.list(); " +
      "if (!documents.ok || documents.value.length !== 1) return false; " +
      "const progress = await store.listReadingProgress(); " +
      "const annotations = await store.listAnnotations(documents.value[0].id); " +
      "return progress.ok && progress.value.length === 1 && progress.value[0].pageIndex === 1 && " +
      "annotations.ok && annotations.value.length === 1 && annotations.value[0].kind === 'highlight'; })()",
      "durable browser IndexedDB progress and annotations",
    );
    const storedBeforeOffline = await cdp.evaluate(
      "(async () => { const { IndexedDbShelfStore } = await import('/assets/packages/platform-adapters/index.js'); " +
      "const store = new IndexedDbShelfStore(); const documents = await store.list(); " +
      "const progress = await store.listReadingProgress(); " +
      "const annotations = await store.listAnnotations(documents.value[0].id); return { " +
      "ok: progress.ok && progress.value[0].pageIndex === 1 && annotations.ok && " +
      "annotations.value[0].anchor?.selectedText.includes('Searchable sample passage'), " +
      "pageIndex: progress.ok ? progress.value[0]?.pageIndex : null, " +
      "annotationCount: annotations.ok ? annotations.value.length : null }; })()",
    );
    assert.equal(storedBeforeOffline.ok, true, "IndexedDB must persist the actual Reader workflow");
    assert.equal(storedBeforeOffline.pageIndex, 1);
    assert.equal(storedBeforeOffline.annotationCount, 1);

    await cdp.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
      connectionType: "none",
    });
    await cdp.send("Page.reload");
    await waitFor(
      "Boolean(document.querySelector('.library-catalog-title') && navigator.serviceWorker.controller)",
      "offline application shell",
      30000,
    );
    await waitFor(
      "Boolean(document.querySelector('.library-card button')?.textContent.includes('Open PDF'))",
      "offline persisted library card",
      20000,
    );

    await click(".library-card button", "Open PDF while offline");
    await waitFor(
      "document.querySelector('[aria-label=\"Go to page\"]')?.value === '2' && " +
      "document.querySelector('.reader-page-mount .textLayer')?.textContent.includes('Compact landscape')",
      "offline resumed document and saved page position",
      30000,
    );

    await click(".reader-navigation [aria-label='Previous page']", "previous page while offline");
    await waitFor(
      "Boolean(document.querySelector('.reader-page-mount [aria-label=\"Saved highlight\"]'))",
      "persisted highlight overlay after offline reopen",
      20000,
    );

    await click(".reader-navigation [aria-label='Next page']", "return to saved page while offline");
    await waitFor("document.querySelector('[aria-label=\"Go to page\"]')?.value === '2'", "restored page after annotation check");

    await cdp.evaluate(
      "(() => { const input = document.querySelector('.reader-search-input'); " +
      "input.value = 'Searchable sample passage'; " +
      "document.querySelector('.reader-search-controls button').click(); })()",
    );
    const offlineSearch = await waitFor(
      "(() => { const node = document.querySelector('.reader-search-summary'); " +
      "return node && /matches in 2 pages/.test(node.textContent) && node.textContent; })()",
      "offline local text search",
      30000,
    );
    assert.match(offlineSearch, /matches in 2 pages/u);

    const offlineVerification = await cdp.evaluate(
      "(async () => { const { IndexedDbShelfStore } = await import('/assets/packages/platform-adapters/index.js'); " +
      "const store = new IndexedDbShelfStore(); const documents = await store.list(); " +
      "const progress = await store.listReadingProgress(); const annotations = documents.ok && documents.value[0] " +
      "? await store.listAnnotations(documents.value[0].id) : null; return { " +
      "controlled: navigator.serviceWorker.controller !== null, " +
      "documentCount: documents.ok ? documents.value.length : -1, " +
      "savedPage: progress.ok ? progress.value[0]?.pageIndex : null, " +
      "savedHighlight: annotations?.ok === true && annotations.value.some((item) => " +
      "item.kind === 'highlight' && item.anchor?.selectedText.includes('Searchable sample passage')) }; })()",
    );
    assert.equal(offlineVerification.controlled, true);
    assert.equal(offlineVerification.documentCount, 1);
    assert.equal(offlineVerification.savedPage, 1);
    assert.equal(offlineVerification.savedHighlight, true);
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
