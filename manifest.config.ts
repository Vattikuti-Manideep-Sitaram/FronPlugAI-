import { defineManifest } from "@crxjs/vite-plugin";

export default defineManifest({
  manifest_version: 3,
  name: "Page Highlighter",
  version: "0.0.1",
  action: {
    default_title: "Highlight page",
    default_popup: "popup.html"
  },
  background: { service_worker: "src/background.ts" },
  permissions: ["contextMenus", "scripting", "activeTab","storage"],
  content_scripts: [
  { matches: ["<all_urls>"], js: ["src/content.ts"] }
],
 host_permissions: ["<all_urls>"], // needed for background fetch
options_page: "options.html" // simple page to save the API key

});
