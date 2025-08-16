// src/background.ts
chrome.runtime.onInstalled.addListener(() => {
  console.log("Installed/Updated -> creating context menu");
  chrome.contextMenus.create({
    id: "hello",
    title: "Say Hello",
    contexts: ["all"]
  });
});

// In dev, workers can be restarted; ensure the menu exists:
chrome.runtime.onStartup?.addListener(async () => {
  console.log("Startup -> (dev) ensure context menu exists");
  try {
    await chrome.contextMenus.removeAll();
  } catch {}
  chrome.contextMenus.create({
    id: "hello",
    title: "Say Hello",
    contexts: ["all"]
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "hello" && tab?.id) {
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => alert("Hello from background!") // visible signal
    });
  }
});

// Store incoming errors under "errors:<tabId>"
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== "PAGE_ERROR") return;
  const tabId = sender.tab?.id;
  if (!tabId) return;

  const key = `errors:${tabId}`;
  const payload = {
    ...msg.payload,          // evtType, message, stack, level, url, etc
    tabId,
    tabUrl: sender.tab?.url ?? null,
    ts: Date.now()
  };

  chrome.storage.local.get([key], (res) => {
    const arr = Array.isArray(res[key]) ? res[key] : [];
    arr.push(payload);

    // Keep only last N to avoid unbounded growth
    const MAX = 500;
    if (arr.length > MAX) arr.splice(0, arr.length - MAX);

    chrome.storage.local.set({ [key]: arr });
  });
});

// --- add these helpers near the top of background.ts ---
async function execInPage<T>(tabId: number, func: (...args: any[]) => T | Promise<T>, args: any[] = [], world: "MAIN" | "ISOLATED" = "MAIN"): Promise<T> {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args, world });
  return res?.result as T;
}

async function fetchSourceSnippet(tabId: number, url: string, line: number, context = 3) {
  try {
    const { text } = await execInPage<{ text: string }>(
      tabId,
      async (u: string) => {
        const r = await fetch(u, { cache: "force-cache" });
        const t = await r.text();
        return { text: t };
      },
      [url],
      "MAIN"
    );

    const lines = text.split(/\r?\n/);
    const startLine = Math.max(1, line - context);
    const endLine = Math.min(lines.length, line + context);
    const snippetText = lines.slice(startLine - 1, endLine).join("\n");

    return { ok: true, startLine, endLine, highlightLine: line, text: snippetText };
  } catch (e: any) {
    return { ok: false, error: String(e) };
  }
}

// --- replace your summarizeTabErrors with this one ---
async function summarizeTabErrors(tabId: number) {
  const key = `errors:${tabId}`;
  const { [key]: raw = [], OPENAI_API_KEY } = await chrome.storage.local.get([key, "OPENAI_API_KEY"]);
  if (!OPENAI_API_KEY) throw new Error("No OpenAI API key set (open Options).");

  // compact error list (as before)
  const recent = (Array.isArray(raw) ? raw : []).slice(-60).map((e: any) => ({
    t: e.evtType, lvl: e.level, msg: e.message,
    file: e.filename, ln: e.lineno, col: e.colno,
    url: e.url, ts: e.ts,
    top: e.stack ? String(e.stack).split("\n").slice(0, 4).join("\n") : null
  }));

  // gather code snippets for errors that have a file + line
  const snippetMap: Record<string, any> = {};
  for (const e of recent) {
    if (!e?.file || !e?.ln) continue;
    const id = `${e.file}:${e.ln}`;
    if (snippetMap[id]) continue;
    snippetMap[id] = await fetchSourceSnippet(tabId, e.file, e.ln, 3);
  }

  // single payload the model can reason over
  const payload = { errors: recent, snippets: snippetMap };

  // ask for STRICT JSON ONLY
  const prompt = [
    "You are a senior front-end engineer.",
    "From the provided browser errors and code snippets, produce a STRICT JSON object (no prose).",
    "Schema:",
    "{",
    '  "overview": string[],',
    '  "issues": [',
    "    {",
    '      "title": string,',
    '      "file": string | null,',
    '      "line": number | null,',
    '      "column": number | null,',
    '      "message": string | null,',
    '      "cause": string,',
    '      "fix": string,',
    '      "confidence": number,',
    '      "snippet": { "startLine": number, "endLine": number, "highlightLine": number, "text": string } | null',
    "    }",
    "  ]",
    "}",
    "",
    "Rules:",
    "- Keep overview to 2–4 concise bullets.",
    "- For each issue, identify the exact faulting line if possible (use snippet highlightLine).",
    "- Fix should be an actionable change (what to edit/replace).",
    "- If insufficient data, set fields to null rather than guessing wildly.",
    "",
    "Input JSON follows:",
    JSON.stringify(payload)
  ].join("\n");

  const resp = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      input: prompt,
      temperature: 0.1
    })
  });

  if (!resp.ok) throw new Error(`OpenAI HTTP ${resp.status}`);
  const data = await resp.json();

  const jsonText =
    data.output_text ||
    (data.output?.[0]?.content?.[0]?.text ?? "{}");

  // store and return for the popup
  await chrome.storage.local.set({ [`summary:${tabId}`]: jsonText });
  return jsonText;
}
// Message entry point from popup/DevTools
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "SUMMARIZE_ERRORS" && msg.tabId) {
    console.log(sender)
    summarizeTabErrors(msg.tabId)
      .then(text => sendResponse({ ok: true, text }))
      .catch(err => sendResponse({ ok: false, error: String(err) }));
    return true; // keep channel open
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "DEBUG_KEYS") {
    chrome.storage.local.get(["OPENAI_API_KEY"], (r) => {
      sendResponse({ hasKey: !!r.OPENAI_API_KEY, value: r.OPENAI_API_KEY || "" });
    });
    return true; // keep channel open for async response
  }
});

