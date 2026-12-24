import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createEmbeddedRtlPdfFixture, findDejaVuSansFont } from "../fixtures/pdf/embedded-rtl-font.mjs";
import { createPdfFixtureCorpus } from "../fixtures/pdf/create-corpus.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const webRoot = path.join(root, "dist", "web");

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
    if (message.method === "Runtime.exceptionThrown") {
      consoleErrors.push(message.params?.exceptionDetails?.exception?.description ??
        message.params?.exceptionDetails?.text ?? "Unspecified runtime exception");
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

async function withReaderBrowser(context, fixtureName, fixtureBytes, run, options = {}) {
  const chrome = await chromePath();
  if (!chrome) {
    context.skip("Chromium is unavailable; CI must provide CHROME_BIN.");
    return;
  }

  const fixturePath = path.join(webRoot, fixtureName);
  await writeFile(fixturePath, fixtureBytes);
  const fixtureUrl = "/" + fixtureName;
  const pickerInjection = [
    "(() => {",
    "  const nativeClick = HTMLInputElement.prototype.click;",
    "  HTMLInputElement.prototype.click = function () {",
    "    if (this.type === 'file' && this.accept.includes('.pdf')) {",
    "      const input = this;",
    "      void fetch(" + JSON.stringify(fixtureUrl) + ").then((response) => response.arrayBuffer()).then((bytes) => {",
    "        const transfer = new DataTransfer();",
    "        transfer.items.add(new File([bytes], " + JSON.stringify(fixtureName) + ", { type: 'application/pdf' }));",
    "        Object.defineProperty(input, 'files', { configurable: true, value: transfer.files });",
    "        input.dispatchEvent(new Event('change', { bubbles: true }));",
    "      }).catch((error) => { window.__shelfUploadError = String(error); });",
    "      return;",
    "    }",
    "    return Reflect.apply(nativeClick, this, []);",
    "  };",
    "})();",
  ].join("\n");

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
        "cache-control": "no-store",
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
  if (!address || typeof address === "string") throw new Error("Reader fixture server did not bind.");
  const origin = "http://127.0.0.1:" + String(address.port);
  const profile = await mkdtemp(path.join(os.tmpdir(), "shelf-pdf-corpus-chrome-"));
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
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: pickerInjection });
    await cdp.send("Page.navigate", { url: origin + "/" });

    async function waitFor(expression, description, timeoutMs = 30000) {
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
      let browserState = null;
      try {
        browserState = await cdp.evaluate(
          "(() => ({ status: document.querySelector('.shelf-status')?.textContent ?? null, " +
          "heading: document.querySelector('.viewer-title')?.textContent ?? null, " +
          "meta: document.querySelector('.viewer-meta')?.textContent ?? null, " +
          "pageCount: document.querySelectorAll('.reader-page-mount').length, " +
          "textLayer: document.querySelector('.reader-page-mount .textLayer')?.textContent ?? null, " +
          "textSpans: document.querySelectorAll('.reader-page-mount .textLayer span').length, " +
          "pageInput: document.querySelector('[aria-label=\\\"Go to page\\\"]')?.value ?? null }))()",
        );
      } catch (error) {
        browserState = error instanceof Error ? error.message : String(error);
      }
      throw new Error("Timed out waiting for " + description +
        (lastError instanceof Error ? ": " + lastError.message : "") +
        "; browserState=" + JSON.stringify(browserState) +
        "; consoleErrors=" + cdp.consoleErrors.join(" | "));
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
    if (options.autoOpen !== false) {
      await click(".library-card button", "Open PDF");
      await waitFor(
        "Boolean(document.querySelector('.reader-page-mount .textLayer span'))",
        "rendered PDF text layer",
        45000,
      );
    }

    await run({ cdp, waitFor, click, origin });
  } finally {
    cdp?.socket.close();
    const browserClosed = browser.exitCode !== null || browser.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => browser.once("close", resolve));
    browser.kill("SIGTERM");
    await browserClosed;
    await new Promise((resolve) => server.close(resolve));
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(fixturePath, { force: true });
  }
}

test("Chromium extracts and searches Persian/Arabic text from a real embedded TrueType font", async (context) => {
  const fontPath = await findDejaVuSansFont();
  if (fontPath === null) {
    context.skip("Install fonts-dejavu-core or set SHELF_TEST_ARABIC_FONT to a licensed TTF font.");
    return;
  }
  const fixture = await createEmbeddedRtlPdfFixture(fontPath);
  const persian = "متن فارسی برای آزمون";
  const arabic = "هذا نص عربي لاختبار القراءة";

  await withReaderBrowser(context, "reader-rtl-embedded-font.pdf", fixture, async ({ cdp, waitFor, click }) => {
    await waitFor(
      "document.querySelector('.reader-page-mount .textLayer')?.textContent.includes(" + JSON.stringify(persian) + ")",
      "embedded-font Persian text layer",
      45000,
    );
    const textLayer = await cdp.evaluate("document.querySelector('.reader-page-mount .textLayer').textContent");
    assert.ok(textLayer.includes(persian));
    assert.ok(textLayer.includes(arabic));
    assert.ok(textLayer.includes("Shelf PDF-123"), "the embedded font must also render Latin glyphs");

    await cdp.evaluate(
      "(() => { const input = document.querySelector('.reader-search-input'); " +
      "input.value = " + JSON.stringify("متن فارسی برای آزمون") + "; " +
      "document.querySelector('.reader-search-controls button').click(); })()",
    );
    const persianResults = await waitFor(
      "(() => { const node = document.querySelector('.reader-search-summary'); " +
      "return node && /matches in 1 page/.test(node.textContent) && node.textContent; })()",
      "Persian PDF text extraction and search",
      30000,
    );
    assert.match(persianResults, /matches in 1 page/u);
    const snippet = await cdp.evaluate(
      "document.querySelector('.reader-search-result-snippet')?.textContent ?? ''",
    );
    assert.ok(snippet.includes(persian), "search snippet should preserve Unicode and logical reading order");

    await cdp.evaluate(
      "(() => { const input = document.querySelector('.reader-search-input'); " +
      "input.value = " + JSON.stringify("نص عربي لاختبار القراءة") + "; " +
      "document.querySelector('.reader-search-controls button').click(); })()",
    );
    const arabicResults = await waitFor(
      "(() => { const node = document.querySelector('.reader-search-summary'); " +
      "return node && /matches in 1 page/.test(node.textContent) && node.textContent; })()",
      "Arabic PDF text extraction and search",
      30000,
    );
    assert.match(arabicResults, /matches in 1 page/u);
    const arabicSnippet = await cdp.evaluate(
      "document.querySelector('.reader-search-result-snippet')?.textContent ?? ''",
    );
    assert.ok(arabicSnippet.includes(arabic), "Arabic snippet should preserve source text");
  });
});

test("Chromium records large-PDF first-page, navigation, memory, and virtualization baselines on a throttled phone profile", async (context) => {
  const fixture = createPdfFixtureCorpus().get("large-250-pages.pdf");
  assert.ok(fixture instanceof Uint8Array);

  await withReaderBrowser(context, "reader-large-250-pages.pdf", fixture, async ({ cdp, waitFor, click }) => {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
    });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await cdp.send("Performance.enable");

    const initialHeap = await cdp.send("Runtime.getHeapUsage");
    const started = Date.now();
    await click(".library-card button", "Open the 250-page PDF");
    await waitFor(
      "document.querySelector('.reader-page-mount .textLayer')?.textContent.includes('Large document page 1')",
      "first visible page of the 250-page PDF",
      45000,
    );
    const firstPageMs = Date.now() - started;

    const pageInput = '[aria-label="Go to page"]';
    const targetPage = 250;
    const navigationStarted = Date.now();
    await cdp.evaluate(
      "(() => { const input = document.querySelector(" + JSON.stringify(pageInput) + "); " +
      "input.value = '250'; input.dispatchEvent(new Event('change', { bubbles: true })); input.blur(); })()",
    );
    await waitFor(
      "document.querySelector(" + JSON.stringify(pageInput) + ")?.value === '250' && " +
      "document.querySelector('.reader-page-mount .textLayer')?.textContent.includes('Large document page 250')",
      "navigation to page 250",
      45000,
    );
    const navigationMs = Date.now() - navigationStarted;

    const pageTwoStarted = Date.now();
    await cdp.evaluate(
      "(() => { const input = document.querySelector(" + JSON.stringify(pageInput) + "); " +
      "input.value = '2'; input.dispatchEvent(new Event('change', { bubbles: true })); input.blur(); })()",
    );
    await waitFor(
      "document.querySelector(" + JSON.stringify(pageInput) + ")?.value === '2' && " +
      "document.querySelector('.reader-page-mount .textLayer')?.textContent.includes('Large document page 2')",
      "return navigation to page 2",
      45000,
    );
    const returnNavigationMs = Date.now() - pageTwoStarted;

    const finalHeap = await cdp.send("Runtime.getHeapUsage");
    const metrics = await cdp.send("Performance.getMetrics");
    const mountedPages = await cdp.evaluate("document.querySelectorAll('.reader-page-mount').length");
    const pageCount = await cdp.evaluate("document.querySelector('.viewer-meta')?.textContent ?? ''");
    const result = {
      viewport: "390x844",
      cpuThrottle: "4x",
      pageCount: targetPage,
      firstPageMs,
      navigationToLastPageMs: navigationMs,
      navigationBackToPageTwoMs: returnNavigationMs,
      initialHeapUsedBytes: initialHeap.usedSize,
      finalHeapUsedBytes: finalHeap.usedSize,
      heapDeltaBytes: finalHeap.usedSize - initialHeap.usedSize,
      mountedPages,
      pageCountLabel: pageCount,
      jsHeapMetric: metrics.metrics?.find((metric) => metric.name === "JSHeapUsedSize")?.value ?? null,
    };
    console.log("[reader-device-performance] " + JSON.stringify(result));
    assert.ok(firstPageMs > 0);
    assert.ok(navigationMs > 0);
    assert.ok(returnNavigationMs > 0);
    assert.ok(result.finalHeapUsedBytes > 0);
    assert.ok(mountedPages <= 10, "large-document Reader must retain the configured mounted-page cap");
    assert.match(pageCount, /250 pages/u);
  }, { autoOpen: false });
});
