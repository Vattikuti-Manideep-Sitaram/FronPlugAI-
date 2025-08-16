import { useEffect, useState } from "react";

type ErrorRecord = {
  evtType: "error" | "unhandledrejection" | "console" | "ready";
  message?: string;
  stack?: string | null;
  level?: "error" | "warn";
  args?: any[];
  filename?: string;
  lineno?: number;
  colno?: number;
  url?: string;
  time?: number;
  tabId?: number;
  tabUrl?: string | null;
  ts?: number;
};

// --- Clean report types ---
type Snippet = { startLine: number; endLine: number; highlightLine: number; text: string };
type CleanIssue = {
  title: string;
  file?: string | null;
  line?: number | null;
  column?: number | null;
  message?: string | null;
  cause: string;
  fix: string;
  confidence: number; // can be 0-1 or 0-100 from model
  snippet?: Snippet | null;
};
type CleanReport = { overview: string[]; issues: CleanIssue[] };

// --- helpers to parse JSON even if fenced or noisy ---
function tryParseCleanReport(text: string): CleanReport | null {
  const candidates: string[] = [];
  const trimmed = (text || "").trim();

  // 1) ```json ... ``` fenced code
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fence && fence[1]) candidates.push(fence[1].trim());

  // 2) Whole text as-is
  candidates.push(trimmed);

  // 3) First balanced-looking JSON block
  const fi = trimmed.indexOf("{");
  const li = trimmed.lastIndexOf("}");
  if (fi !== -1 && li !== -1 && li > fi) {
    candidates.push(trimmed.slice(fi, li + 1));
  }

  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (parsed && Array.isArray(parsed.overview) && Array.isArray(parsed.issues)) {
        return parsed as CleanReport;
      }
    } catch {
      // continue
    }
  }
  return null;
}

function formatConfidence(v: number | undefined): string {
  if (v == null) return "—";
  const num = Number(v);
  // support either 0-1 or 0-100 scales
  const pct = num <= 1 ? Math.round(num * 100) : Math.round(num);
  return `${Math.max(0, Math.min(100, pct))}%`;
}

export default function App() {
  const [tabId, setTabId] = useState<number | null>(null);
  const [items, setItems] = useState<ErrorRecord[]>([]);
  const [summary, setSummary] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<CleanReport | null>(null);

  const key = tabId != null ? `errors:${tabId}` : null;

  // 1) Get active tab id
  useEffect(() => {
    chrome.tabs.query({ active: true, currentWindow: true }, ([t]) => {
      setTabId(t?.id ?? null);
    });
  }, []);

  // 2) Load initial errors + subscribe to changes
  useEffect(() => {
    if (!key) return;
    chrome.storage.local.get([key], (res) => setItems(res[key] ?? []));
    const onChanged = (
      changes: { [k: string]: chrome.storage.StorageChange },
      areaName: string
    ) => {
      if (areaName === "local" && changes[key]) {
        setItems(changes[key].newValue ?? []);
      }
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, [key]);

  // Summarize (parse clean report if present)
  const summarize = async () => {
    if (tabId == null) return;
    setLoading(true);
    setSummary("");
    setReport(null);
    try {
      const res = await chrome.runtime.sendMessage({ type: "SUMMARIZE_ERRORS", tabId });
      if (!res?.ok) throw new Error(res?.error || "Summarization failed");

      const text = res.text || "";
      setSummary(text);

      const parsed = tryParseCleanReport(text);
      if (parsed) setReport(parsed);
    } catch (e: any) {
      alert(e.message || String(e));
    } finally {
      setLoading(false);
    }
  };

  // 3) Start capture: inject bridge (isolated) + hook (MAIN)
  const startCapture = async () => {
    if (tabId == null) return;

    // A) Bridge: listens for window.postMessage and forwards to background
    const bridgeFn = () => {
      // @ts-ignore
      if ((window as any).__EXT_BRIDGE_INSTALLED) return;
      // @ts-ignore
      (window as any).__EXT_BRIDGE_INSTALLED = true;

      window.addEventListener("message", (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || data.source !== "page-error-hook") return;
        try {
          // @ts-ignore
          chrome.runtime?.sendMessage({ type: "PAGE_ERROR", payload: data });
        } catch {}
      });
    };

    // B) Hook: installs in MAIN world and taps errors + console
    const hookFn = () => {
      // @ts-ignore
      if ((window as any).__EXT_ERROR_HOOK) return;
      // @ts-ignore
      (window as any).__EXT_ERROR_HOOK = true;

      const post = (evtType: string, payload: any) => {
        window.postMessage(
          {
            source: "page-error-hook",
            evtType,
            url: location.href,
            time: Date.now(),
            ...payload
          },
          "*"
        );
      };

      // window.onerror
      window.addEventListener(
        "error",
        (e: ErrorEvent) => {
          post("error", {
            message: e.message,
            filename: e.filename,
            lineno: e.lineno,
            colno: e.colno,
            stack: (e as any)?.error?.stack ?? null
          });
        },
        true
      );

      // unhandledrejection
      window.addEventListener(
        "unhandledrejection",
        (e: PromiseRejectionEvent) => {
          const r: any = e.reason;
          const message =
            typeof r === "string"
              ? r
              : r?.message ?? (r ? String(r) : "Unknown rejection");
          const stack = r?.stack ?? null;
          post("unhandledrejection", { message, stack });
        },
        true
      );

      // Patch console.error / console.warn
      const patch = (level: "error" | "warn") => {
        const orig = console[level];
        console[level] = function (...args: any[]) {
          try {
            const serialized = args.map((a) => {
              if (a instanceof Error) {
                return {
                  __isError: true,
                  name: a.name,
                  message: a.message,
                  stack: a.stack
                };
              }
              try {
                return JSON.parse(JSON.stringify(a));
              } catch {
                return String(a);
              }
            });
            post("console", { level, args: serialized });
          } catch {}
          return orig.apply(this, args as any);
        };
      };
      patch("error");
      patch("warn");

      post("ready", {});
    };

    await chrome.scripting.executeScript({
      target: { tabId },
      func: bridgeFn
      // (isolated world by default)
    });

    await chrome.scripting.executeScript({
      target: { tabId },
      func: hookFn,
      world: "MAIN" // <-- see the real page's errors
    });
  };

  const clearForTab = () => {
    if (!key) return;
    chrome.storage.local.set({ [key]: [] });
  };

  // --- UI helpers ---
  const SnippetBlock = ({ sn }: { sn: Snippet }) => {
    const lines = sn.text.split("\n");
    return (
      <pre style={{ background: "#fafafa", padding: 8, overflow: "auto", marginTop: 8 }}>
        {lines.map((ln, idx) => {
          const n = sn.startLine + idx;
          const isHot = n === sn.highlightLine;
          return (
            <div key={idx} style={{ background: isHot ? "#fff3cd" : undefined }}>
              <span style={{ display: "inline-block", width: 36, opacity: 0.6 }}>
                {n.toString().padStart(3, " ")}
              </span>
              {ln}
            </div>
          );
        })}
      </pre>
    );
  };

  return (
    <div style={{ padding: 12, minWidth: 320, fontFamily: "ui-sans-serif" }}>
      <h3 style={{ marginTop: 0 }}>Tab Error Capture</h3>

      <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
        <button onClick={startCapture}>Start capture</button>
        <button onClick={clearForTab} disabled={!items.length}>Clear</button>
      </div>

      {!items.length ? (
        <p style={{ color: "#666" }}>
          Click <b>Start capture</b>, then reproduce an error on the page.
        </p>
      ) : (
        <ul style={{ listStyle: "none", padding: 0, margin: 0, maxHeight: 360, overflow: "auto" }}>
          {items
            .slice()
            .reverse()
            .map((it, i) => (
              <li key={i} style={{ padding: "8px 6px", borderBottom: "1px solid #eee" }}>
                <div style={{ fontSize: 12, color: "#555" }}>
                  {new Date(it.ts ?? Date.now()).toLocaleTimeString()} — {it.evtType}
                  {it.level ? ` (${it.level})` : ""}
                </div>
                {it.message && <div style={{ fontWeight: 600 }}>{it.message}</div>}
                {(it.filename || it.lineno || it.colno) && (
                  <div style={{ fontSize: 12, color: "#777" }}>
                    {it.filename ?? ""}{it.lineno ? `:${it.lineno}` : ""}{it.colno ? `:${it.colno}` : ""}
                  </div>
                )}
                {it.stack && (
                  <pre style={{ whiteSpace: "pre-wrap", fontSize: 12, margin: "6px 0 0" }}>
                    {String(it.stack).split("\n").slice(0, 5).join("\n")}
                  </pre>
                )}
                {it.args && it.args.length > 0 && (
                  <pre style={{ whiteSpace: "pre-wrap", fontSize: 12, margin: "6px 0 0" }}>
                    {JSON.stringify(it.args, null, 2)}
                  </pre>
                )}
              </li>
            ))}
        </ul>
      )}

      <div style={{ marginTop: 10, display: "flex", gap: 8 }}>
        <button onClick={summarize} disabled={loading || tabId == null}>
          {loading ? "Summarizing..." : "Summarize with OpenAI"}
        </button>
        <a href="options.html" target="_blank" rel="noreferrer" style={{ fontSize: 12 }}>
          Configure API key
        </a>
      </div>

      {/* Clean Report (preferred) */}
      {report && (
        <div style={{ marginTop: 8 }}>
          <h4 style={{ margin: "8px 0 4px" }}>Clean Report</h4>

          {/* Overview */}
          <ul style={{ marginTop: 0 }}>
            {report.overview.map((b, i) => <li key={i}>{b}</li>)}
          </ul>

          {/* Issues */}
          {report.issues.map((iss, i) => (
            <div key={i} style={{ border: "1px solid #eee", borderRadius: 8, padding: 10, marginTop: 10 }}>
              <div style={{ fontWeight: 700 }}>{iss.title}</div>
              <div style={{ fontSize: 12, color: "#666", marginTop: 4 }}>
                {iss.file ? iss.file : "unknown file"}
                {typeof iss.line === "number" ? `:${iss.line}` : ""}
                {typeof iss.column === "number" ? `:${iss.column}` : ""}
              </div>
              {iss.message && <div style={{ marginTop: 6 }}><b>Error:</b> {iss.message}</div>}
              {iss.snippet && <SnippetBlock sn={iss.snippet} />}
              <div style={{ marginTop: 6 }}><b>Likely cause:</b> {iss.cause}</div>
              <div style={{ marginTop: 6 }}><b>Suggested fix:</b> {iss.fix}</div>
              <div style={{ marginTop: 6, fontSize: 12, color: "#777" }}>
                Confidence: {formatConfidence(iss.confidence)}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Fallback: raw summary text */}
      {!report && summary && (
        <div style={{ marginTop: 8 }}>
          <h4 style={{ margin: "8px 0 4px" }}>Summary</h4>
          <pre style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>{summary}</pre>
        </div>
      )}
    </div>
  );
}
