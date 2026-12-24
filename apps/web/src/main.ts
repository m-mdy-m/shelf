import { mountShelf } from "./application.js";

const root = document.querySelector<HTMLElement>("#app");

if (root === null) {
  throw new Error("Shelf application root (#app) was not found.");
}

mountShelf(root);

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  void navigator.serviceWorker.register("/service-worker.js", { scope: "/" })
    .catch(() => undefined);
}
