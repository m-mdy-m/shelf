import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const webRoot = path.join(root, "dist", "web");
const harnessHtml = `<!doctype html><meta charset="utf-8"><title>Shelf IndexedDB persistence harness</title><script type="module" src="/reader-persistence-harness.js"></script>`;
const harnessJs = String.raw`import { IndexedDbShelfStore } from "/assets/packages/platform-adapters/browser/indexeddb-store.js";

const databaseName = "shelf-indexeddb-restore-e2e";

function requireOk(result, label) {
  if (!result.ok) throw new Error(label + ": " + result.error.message);
  return result.value;
}

function makeDocument(id, title, updatedAt) {
  return {
    id,
    metadata: {
      title,
      authors: ["Shelf E2E"],
      language: "en",
      pageCount: 8,
      pdfTitle: null,
      pdfSubject: null,
    },
    source: {
      kind: "imported-copy",
      displayName: id + ".pdf",
      mediaType: "application/pdf",
      sizeBytes: 1200,
      modifiedAt: null,
    },
    fingerprint: "sha256-chain-v1:" + id,
    createdAt: 100,
    updatedAt,
  };
}

function makeProgress(documentId, pageIndex, updatedAt) {
  return {
    documentId,
    pageIndex,
    scrollOffset: 0.25,
    zoom: 1.25,
    readingMode: "single-page",
    updatedAt,
  };
}

async function verifyAfterReload() {
  const store = new IndexedDbShelfStore(indexedDB, databaseName);
  const documents = requireOk(await store.list(), "reopened documents");
  const progress = requireOk(await store.listReadingProgress(), "reopened progress");
  const bookmarks = requireOk(await store.listBookmarks("doc-primary"), "reopened bookmarks");
  const annotations = requireOk(await store.listAnnotations("doc-primary"), "reopened annotations");
  const quotes = requireOk(await store.listQuotes("doc-primary"), "reopened quotes");
  const entry = requireOk(await store.getLibraryEntry("doc-primary"), "reopened library entry");
  const views = requireOk(await store.listSavedLibraryViews(), "reopened saved views");
  const locator = requireOk(await store.getLocator("doc-primary"), "reopened source locator");
  const copy = await store.getCopy("primary-copy");
  return {
    ok: documents.length === 1 &&
      documents[0].metadata.title === "Restored primary document" &&
      progress.length === 1 && progress[0].pageIndex === 4 &&
      bookmarks.length === 1 && annotations.length === 1 && quotes.length === 1 &&
      entry !== null && entry.titleOverride === "Primary override" &&
      views.length === 1 && views[0].name === "Currently reading" &&
      locator !== null && locator.value === "primary-copy" &&
      copy !== null && await copy.blob.text() === "PRIMARY_PRIVATE_PDF_BYTES",
    documents: documents.length,
    title: documents[0]?.metadata.title ?? null,
    pageIndex: progress[0]?.pageIndex ?? null,
    bookmarks: bookmarks.length,
    annotations: annotations.length,
    quotes: quotes.length,
    libraryEntry: entry?.titleOverride ?? null,
    savedViews: views.length,
    sourceCopyRetained: copy !== null,
  };
}

async function runRestoreChecks() {
  const store = new IndexedDbShelfStore(indexedDB, databaseName);
  const primary = makeDocument("doc-primary", "Original primary document", 101);
  const secondary = makeDocument("doc-secondary", "Document to remove", 102);
  const primaryProgress = makeProgress("doc-primary", 2, 201);
  const secondaryProgress = makeProgress("doc-secondary", 1, 202);

  requireOk(await store.save(primary), "save primary document");
  requireOk(await store.save(secondary), "save secondary document");
  requireOk(await store.save(primaryProgress), "save primary progress");
  requireOk(await store.save(secondaryProgress), "save secondary progress");
  requireOk(await store.saveBookmark({
    id: "bookmark-primary",
    documentId: "doc-primary",
    pageIndex: 2,
    label: "Primary bookmark",
    anchor: null,
    createdAt: 301,
  }), "save bookmark");
  requireOk(await store.saveAnnotation({
    id: "annotation-primary",
    documentId: "doc-primary",
    pageIndex: 2,
    kind: "highlight",
    color: "yellow",
    anchor: null,
    rectangles: [{ x: 0.1, y: 0.2, width: 0.4, height: 0.05 }],
    createdAt: 302,
    updatedAt: 303,
  }), "save annotation");
  requireOk(await store.saveQuote({
    id: "quote-primary",
    documentId: "doc-primary",
    pageIndex: 2,
    text: "A source-linked passage",
    attribution: null,
    annotationId: "annotation-primary",
    anchor: null,
    tags: ["e2e"],
    createdAt: 304,
    updatedAt: 305,
  }), "save quote");
  requireOk(await store.saveLibraryEntry({
    documentId: "doc-primary",
    titleOverride: "Primary override",
    authorsOverride: ["E2E Reader"],
    summaryOverride: "A local-only summary.",
    tags: ["test", "reader"],
    readingStatus: "reading",
    readmeMarkdown: "# Primary\\n\\nPrivate library notes.",
    lastOpenedAt: 306,
    createdAt: 307,
    updatedAt: 308,
  }), "save library entry");
  requireOk(await store.saveSavedLibraryView({
    id: "view-reading",
    name: "Currently reading",
    filters: {
      query: "",
      status: "reading",
      author: "",
      tag: "all",
      progress: "in-progress",
      format: "all",
      sort: "last-opened",
    },
    createdAt: 309,
    updatedAt: 310,
  }), "save library view");

  requireOk(await store.saveLocator("doc-primary", {
    kind: "browser-handle",
    providerId: "shelf-browser-copy",
    value: "primary-copy",
    persistence: "reopenable",
  }), "save primary source locator");
  requireOk(await store.saveLocator("doc-secondary", {
    kind: "browser-handle",
    providerId: "shelf-browser-copy",
    value: "secondary-copy",
    persistence: "reopenable",
  }), "save secondary source locator");
  await store.saveCopy("primary-copy", {
    blob: new Blob(["PRIMARY_PRIVATE_PDF_BYTES"], { type: "application/pdf" }),
    displayName: "primary.pdf",
    mediaType: "application/pdf",
    modifiedAt: null,
  });
  await store.saveCopy("secondary-copy", {
    blob: new Blob(["SECONDARY_PRIVATE_PDF_BYTES"], { type: "application/pdf" }),
    displayName: "secondary.pdf",
    mediaType: "application/pdf",
    modifiedAt: null,
  });

  const exported = requireOk(await store.exportReaderData(), "export browser IndexedDB");
  const exportedJson = JSON.stringify(exported);
  if (exported.documents.length !== 2 ||
      exportedJson.includes("primary-copy") ||
      exportedJson.includes("PRIMARY_PRIVATE_PDF_BYTES") ||
      exportedJson.includes("private-locator")) {
    throw new Error("Export included opaque file access data or omitted a document.");
  }

  const replacement = structuredClone(exported);
  replacement.documents = [{
    ...primary,
    metadata: { ...primary.metadata, title: "Restored primary document" },
    updatedAt: 900,
  }];
  replacement.readingProgress = [makeProgress("doc-primary", 4, 901)];
  replacement.bookmarks = replacement.bookmarks.filter((item) => item.documentId === "doc-primary");
  replacement.annotations = replacement.annotations.filter((item) => item.documentId === "doc-primary");
  replacement.quotes = replacement.quotes.filter((item) => item.documentId === "doc-primary");
  replacement.libraryEntries = replacement.libraryEntries.filter((item) => item.documentId === "doc-primary");

  const originalPut = IDBObjectStore.prototype.put;
  let abortInjected = false;
  IDBObjectStore.prototype.put = function (value, key) {
    const request = originalPut.call(this, value, key);
    if (!abortInjected && this.name === "documents") {
      abortInjected = true;
      this.transaction.abort();
    }
    return request;
  };

  let rejectedAsWriteFailure = false;
  try {
    const failedRestore = await store.restoreReaderData(replacement);
    rejectedAsWriteFailure = !failedRestore.ok &&
      failedRestore.error.code === "write-failed";
  } finally {
    IDBObjectStore.prototype.put = originalPut;
  }

  const afterAbortDocuments = requireOk(await store.list(), "documents after injected abort");
  const afterAbortProgress = requireOk(await store.listReadingProgress(), "progress after injected abort");
  const afterAbortLocator = requireOk(await store.getLocator("doc-secondary"), "secondary locator after abort");
  const afterAbortCopy = await store.getCopy("secondary-copy");
  const rollbackPreserved = afterAbortDocuments.length === 2 &&
    afterAbortDocuments.some((item) => item.id === "doc-primary" && item.metadata.title === "Original primary document") &&
    afterAbortDocuments.some((item) => item.id === "doc-secondary") &&
    afterAbortProgress.length === 2 &&
    afterAbortProgress.find((item) => item.documentId === "doc-primary")?.pageIndex === 2 &&
    afterAbortLocator?.value === "secondary-copy" &&
    afterAbortCopy !== null && await afterAbortCopy.blob.text() === "SECONDARY_PRIVATE_PDF_BYTES";

  const restored = requireOk(await store.restoreReaderData(replacement), "successful browser restore");
  const finalDocuments = requireOk(await store.list(), "documents after restore");
  const finalProgress = requireOk(await store.listReadingProgress(), "progress after restore");
  const finalLocator = requireOk(await store.getLocator("doc-primary"), "primary locator after restore");
  const removedLocator = requireOk(await store.getLocator("doc-secondary"), "removed locator after restore");
  const primaryCopy = await store.getCopy("primary-copy");
  const removedCopy = await store.getCopy("secondary-copy");
  const finalStateIsCorrect = finalDocuments.length === 1 &&
    finalDocuments[0].metadata.title === "Restored primary document" &&
    finalProgress.length === 1 && finalProgress[0].pageIndex === 4 &&
    finalLocator?.value === "primary-copy" && removedLocator === null &&
    primaryCopy !== null && await primaryCopy.blob.text() === "PRIMARY_PRIVATE_PDF_BYTES" &&
    removedCopy === null;

  return {
    ok: abortInjected && rejectedAsWriteFailure && rollbackPreserved && finalStateIsCorrect,
    abortInjected,
    rejectedAsWriteFailure,
    rollbackPreserved,
    finalStateIsCorrect,
    restoreSummary: restored,
    documentCountAfterAbort: afterAbortDocuments.length,
    documentCountAfterRestore: finalDocuments.length,
    removedDocumentSourcePurged: removedLocator === null && removedCopy === null,
  };
}

const phase = new URLSearchParams(location.search).get("phase");
try {
  window.__shelfPersistenceE2E = phase === "verify"
    ? { phase, ...(await verifyAfterReload()) }
    : { phase: "restore", ...(await runRestoreChecks()) };
} catch (error) {
  window.__shelfPersistenceE2E = {
    phase: phase ?? "restore",
    ok: false,
    error: error instanceof Error ? error.stack ?? error.message : String(error),
  };
}
`;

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
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      }
      return result.result?.value;
    },
  };
}

test("Chromium exercises real IndexedDB export, atomic restore rollback, and reload persistence", async (context) => {
  const chrome = await chromePath();
  if (!chrome) {
    context.skip("Chromium is unavailable; CI must provide CHROME_BIN.");
    return;
  }

  const htmlPath = path.join(webRoot, "reader-persistence-harness.html");
  const jsPath = path.join(webRoot, "reader-persistence-harness.js");
  await writeFile(htmlPath, harnessHtml);
  await writeFile(jsPath, harnessJs);

  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname);
      const file = path.resolve(webRoot, "." + pathname);
      if (!file.startsWith(webRoot + path.sep)) {
        response.writeHead(403).end();
        return;
      }
      const content = await readFile(file);
      const contentType = file.endsWith(".js") ? "text/javascript" : "text/html";
      response.writeHead(200, { "content-type": contentType });
      response.end(content);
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
  if (!address || typeof address === "string") throw new Error("Persistence E2E server did not bind.");

  const profile = await mkdtemp(path.join(os.tmpdir(), "shelf-idb-chrome-"));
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
      "http://127.0.0.1:" + debugPort + "/json/new?" +
      encodeURIComponent("http://127.0.0.1:" + String(address.port) + "/reader-persistence-harness.html"),
      { method: "PUT" },
    );
    if (!targetResponse.ok) throw new Error("Could not create Chrome target: " + targetResponse.status);
    const target = await targetResponse.json();
    cdp = cdpConnection(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", {
      url: "http://127.0.0.1:" + String(address.port) + "/reader-persistence-harness.html",
    });

    async function waitForHarness() {
      const started = Date.now();
      while (Date.now() - started < 15000) {
        const result = await cdp.evaluate("window.__shelfPersistenceE2E ?? null");
        if (result !== null) return result;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("Shelf IndexedDB persistence harness did not finish.");
    }

    const restored = await waitForHarness();
    assert.equal(restored.ok, true, restored.error ?? JSON.stringify(restored));
    assert.equal(restored.abortInjected, true);
    assert.equal(restored.rejectedAsWriteFailure, true);
    assert.equal(restored.rollbackPreserved, true, "an aborted restore must leave all prior records and source bytes intact");
    assert.equal(restored.finalStateIsCorrect, true, "successful restore must replace portable records atomically");
    assert.equal(restored.removedDocumentSourcePurged, true);

    await cdp.send("Page.navigate", {
      url: "http://127.0.0.1:" + String(address.port) + "/reader-persistence-harness.html?phase=verify",
    });
    const reopened = await waitForHarness();
    assert.equal(reopened.ok, true, reopened.error ?? JSON.stringify(reopened));
    assert.equal(reopened.phase, "verify");
    assert.equal(reopened.documents, 1);
    assert.equal(reopened.title, "Restored primary document");
    assert.equal(reopened.pageIndex, 4);
    assert.equal(reopened.bookmarks, 1);
    assert.equal(reopened.annotations, 1);
    assert.equal(reopened.quotes, 1);
    assert.equal(reopened.libraryEntry, "Primary override");
    assert.equal(reopened.savedViews, 1);
    assert.equal(reopened.sourceCopyRetained, true);
  } finally {
    cdp?.socket.close();
    const browserClosed = browser.exitCode !== null || browser.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => browser.once("close", resolve));
    browser.kill("SIGTERM");
    await browserClosed;
    await new Promise((resolve) => server.close(resolve));
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(htmlPath, { force: true });
    await rm(jsPath, { force: true });
  }
});
