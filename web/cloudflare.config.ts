import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "skewcache-web",
    compatibilityDate: "2026-09-22",
    workersDev: false,
    previewUrls: false,
    assets: { notFoundHandling: "404-page" }
  }
});
