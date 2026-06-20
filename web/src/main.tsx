import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

type DashboardMetric = {
  label: string;
  value: string;
  unit?: string;
  detail?: string;
  status: "good" | "caution" | "neutral";
};

type TimelineItem = {
  id: string;
  type: "recovery" | "cycle" | "sleep" | "workout";
  title: string;
  startedAt?: string;
  endedAt?: string;
  primaryMetric?: string;
  secondaryMetric?: string;
  url: string;
};

type WhoopDashboard = {
  generatedAt: string;
  range: {
    start: string;
    end: string;
    days: number;
  };
  profile?: {
    name?: string;
    email?: string;
  };
  metrics: DashboardMetric[];
  timeline: TimelineItem[];
  notices: string[];
};

const demoDashboard: WhoopDashboard = {
  generatedAt: "2026-06-19T19:15:00.000-05:00",
  range: {
    start: "2026-06-13T00:00:00.000-05:00",
    end: "2026-06-19T23:59:59.000-05:00",
    days: 7,
  },
  profile: {
    name: "Demo Athlete",
  },
  metrics: [
    {
      label: "Recovery",
      value: "82",
      unit: "%",
      detail: "HRV 91.3 ms, RHR 48 bpm",
      status: "good",
    },
    {
      label: "Strain",
      value: "12.4",
      detail: "Avg HR 76 bpm, max 168 bpm",
      status: "neutral",
    },
    {
      label: "Sleep performance",
      value: "91",
      unit: "%",
      detail: "Efficiency 94.0%, disturbances 6",
      status: "good",
    },
    {
      label: "Latest workout",
      value: "Zone 2 run",
      detail: "Avg HR 138 bpm",
      status: "neutral",
    },
  ],
  timeline: [
    {
      id: "demo:workout:run",
      type: "workout",
      title: "Zone 2 run",
      startedAt: "2026-06-19T17:10:00.000-05:00",
      endedAt: "2026-06-19T17:55:00.000-05:00",
      primaryMetric: "strain 8.2",
      secondaryMetric: "Avg HR 138 bpm, 6.1 km",
      url: "https://developer.whoop.com/api/",
    },
    {
      id: "demo:recovery:today",
      type: "recovery",
      title: "Recovery",
      startedAt: "2026-06-19T07:20:00.000-05:00",
      primaryMetric: "82%",
      secondaryMetric: "HRV 91.3 ms, RHR 48 bpm",
      url: "https://developer.whoop.com/api/",
    },
    {
      id: "demo:sleep:last-night",
      type: "sleep",
      title: "Sleep",
      startedAt: "2026-06-18T22:42:00.000-05:00",
      endedAt: "2026-06-19T06:58:00.000-05:00",
      primaryMetric: "91%",
      secondaryMetric: "Efficiency 94.0%, disturbances 6",
      url: "https://developer.whoop.com/api/",
    },
    {
      id: "demo:cycle:today",
      type: "cycle",
      title: "Cycle strain",
      startedAt: "2026-06-19T06:58:00.000-05:00",
      primaryMetric: "12.4",
      secondaryMetric: "Avg HR 76 bpm, max 168 bpm",
      url: "https://developer.whoop.com/api/",
    },
    {
      id: "demo:workout:lift",
      type: "workout",
      title: "Strength training",
      startedAt: "2026-06-18T18:05:00.000-05:00",
      endedAt: "2026-06-18T18:52:00.000-05:00",
      primaryMetric: "strain 7.1",
      secondaryMetric: "Avg HR 112 bpm",
      url: "https://developer.whoop.com/api/",
    },
    {
      id: "demo:recovery:yesterday",
      type: "recovery",
      title: "Recovery",
      startedAt: "2026-06-18T07:05:00.000-05:00",
      primaryMetric: "76%",
      secondaryMetric: "HRV 84.6 ms, RHR 50 bpm",
      url: "https://developer.whoop.com/api/",
    },
  ],
  notices: [],
};

type ToolResult = {
  structuredContent?: WhoopDashboard;
  _meta?: Record<string, unknown>;
};

type OpenAiBridge = {
  toolOutput?: WhoopDashboard;
  callTool?: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
  requestDisplayMode?: (input: { mode: "inline" | "pip" | "fullscreen" }) => Promise<void>;
  sendFollowUpMessage?: (input: { prompt: string; scrollToBottom?: boolean }) => Promise<void>;
  openExternal?: (input: { href: string }) => Promise<void>;
  locale?: string;
  theme?: "light" | "dark";
};

declare global {
  interface Window {
    openai?: OpenAiBridge;
    __WHOOP_DEMO__?: boolean;
  }
}

let rpcId = 0;
const pendingRequests = new Map<
  number,
  {
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
  }
>();

window.addEventListener(
  "message",
  (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || message.jsonrpc !== "2.0" || typeof message.id !== "number") {
      return;
    }

    const pending = pendingRequests.get(message.id);
    if (!pending) return;
    pendingRequests.delete(message.id);

    if (message.error) {
      pending.reject(message.error);
      return;
    }

    pending.resolve(message.result);
  },
  { passive: true }
);

function rpcNotify(method: string, params: Record<string, unknown>) {
  window.parent.postMessage({ jsonrpc: "2.0", method, params }, "*");
}

function rpcRequest(method: string, params: Record<string, unknown>) {
  return new Promise<unknown>((resolve, reject) => {
    const id = ++rpcId;
    pendingRequests.set(id, { resolve, reject });
    window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
  });
}

const bridgeReady = initializeBridge();

async function initializeBridge() {
  try {
    await rpcRequest("ui/initialize", {
      appInfo: { name: "whoop-dashboard", version: "0.1.0" },
      appCapabilities: {},
      protocolVersion: "2026-01-26",
    });
    rpcNotify("ui/notifications/initialized", {});
  } catch {
    // Local browser previews do not have a host bridge. The widget still renders
    // from window.openai.toolOutput or the empty state.
  }
}

async function callTool(name: string, args: Record<string, unknown>) {
  if (window.openai?.callTool) {
    return window.openai.callTool(name, args);
  }

  await bridgeReady;
  return rpcRequest("tools/call", { name, arguments: args }) as Promise<ToolResult>;
}

function useToolOutput() {
  const [dashboard, setDashboard] = useState<WhoopDashboard | null>(getInitialDashboard());

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const message = event.data;
      if (!message || message.jsonrpc !== "2.0") return;
      if (message.method !== "ui/notifications/tool-result") return;

      const next = message.params?.structuredContent;
      if (isDashboard(next)) {
        setDashboard(next);
      }
    };

    const handleGlobals = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      const next = detail?.globals?.toolOutput ?? window.openai?.toolOutput;
      if (isDashboard(next)) {
        setDashboard(next);
      }
    };

    window.addEventListener("message", handleMessage, { passive: true });
    window.addEventListener("openai:set_globals", handleGlobals, { passive: true });

    return () => {
      window.removeEventListener("message", handleMessage);
      window.removeEventListener("openai:set_globals", handleGlobals);
    };
  }, []);

  return [dashboard, setDashboard] as const;
}

function getInitialDashboard() {
  if (isDashboard(window.openai?.toolOutput)) {
    return window.openai.toolOutput;
  }

  const params = new URLSearchParams(window.location.search);
  if (window.__WHOOP_DEMO__ || params.get("demo") === "1") {
    return demoDashboard;
  }

  return null;
}

function App() {
  const [dashboard, setDashboard] = useToolOutput();
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedType, setSelectedType] = useState<TimelineItem["type"] | "all">("all");

  const filteredTimeline = useMemo(() => {
    if (!dashboard) return [];
    if (selectedType === "all") return dashboard.timeline;
    return dashboard.timeline.filter((item) => item.type === selectedType);
  }, [dashboard, selectedType]);

  const refresh = async () => {
    if (!dashboard || isRefreshing) return;
    setIsRefreshing(true);
    setError(null);

    try {
      const result = await callTool("get_whoop_summary", {
        days: dashboard.range.days,
        includeProfile: Boolean(dashboard.profile),
      });
      if (isDashboard(result?.structuredContent)) {
        setDashboard(result.structuredContent);
      }
    } catch (refreshError) {
      setError(formatError(refreshError));
    } finally {
      setIsRefreshing(false);
    }
  };

  const openFullScreen = async () => {
    await window.openai?.requestDisplayMode?.({ mode: "fullscreen" });
  };

  const askForInterpretation = async () => {
    const days = dashboard?.range.days ?? 7;
    const prompt = `Interpret my WHOOP recovery, sleep, strain, and workouts from the last ${days} days. Focus on patterns and practical next steps.`;
    if (window.openai?.sendFollowUpMessage) {
      await window.openai.sendFollowUpMessage({ prompt });
      return;
    }
    rpcNotify("ui/message", {
      role: "user",
      content: [{ type: "text", text: prompt }],
    });
  };

  if (!dashboard) {
    return (
      <main className="shell empty">
        <section className="emptyPanel">
          <p className="eyebrow">WHOOP</p>
          <h1>No dashboard loaded</h1>
          <p>Ask ChatGPT for a WHOOP summary or dashboard to load your latest health data.</p>
        </section>
      </main>
    );
  }

  return (
    <main className="shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">WHOOP</p>
          <h1>{dashboard.profile?.name ? `${dashboard.profile.name}'s dashboard` : "Health dashboard"}</h1>
          <p className="subtle">
            {formatDateRange(dashboard.range.start, dashboard.range.end)} · generated{" "}
            {formatTime(dashboard.generatedAt)}
          </p>
        </div>
        <div className="actions" aria-label="Dashboard actions">
          <button type="button" onClick={refresh} disabled={isRefreshing}>
            {isRefreshing ? "Refreshing" : "Refresh"}
          </button>
          <button type="button" onClick={askForInterpretation}>
            Interpret
          </button>
          <button type="button" onClick={openFullScreen}>
            Fullscreen
          </button>
        </div>
      </header>

      {error ? <p className="error">{error}</p> : null}
      {dashboard.notices.length ? (
        <div className="noticeList">
          {dashboard.notices.map((notice) => (
            <p key={notice}>{notice}</p>
          ))}
        </div>
      ) : null}

      <section className="metrics" aria-label="WHOOP metrics">
        {dashboard.metrics.map((metric) => (
          <article className={`metric ${metric.status}`} key={metric.label}>
            <span className="metricLabel">{metric.label}</span>
            <strong>
              {metric.value}
              {metric.unit ? <small>{metric.unit}</small> : null}
            </strong>
            <span className="metricDetail">{metric.detail}</span>
          </article>
        ))}
      </section>

      <section className="timelineHeader">
        <h2>Recent records</h2>
        <div className="segments" role="tablist" aria-label="Filter timeline">
          {(["all", "recovery", "sleep", "workout", "cycle"] as const).map((type) => (
            <button
              key={type}
              type="button"
              className={selectedType === type ? "active" : ""}
              onClick={() => setSelectedType(type)}
            >
              {type}
            </button>
          ))}
        </div>
      </section>

      <section className="timeline" aria-label="Recent WHOOP records">
        {filteredTimeline.map((item) => (
          <article className="timelineItem" key={item.id}>
            <div className={`typeMark ${item.type}`} aria-hidden="true" />
            <div>
              <h3>{item.title}</h3>
              <p>{formatTimelineRange(item)}</p>
            </div>
            <div className="timelineMetric">
              <strong>{item.primaryMetric ?? "-"}</strong>
              <span>{item.secondaryMetric}</span>
            </div>
          </article>
        ))}
      </section>
    </main>
  );
}

function isDashboard(value: unknown): value is WhoopDashboard {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<WhoopDashboard>;
  return (
    Boolean(candidate.range) &&
    Array.isArray(candidate.metrics) &&
    Array.isArray(candidate.timeline) &&
    Array.isArray(candidate.notices)
  );
}

function formatDateRange(start: string, end: string) {
  return `${formatDate(start)} to ${formatDate(end)}`;
}

function formatDate(value?: string) {
  if (!value) return "unknown";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
  }).format(date);
}

function formatTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "just now";
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function formatTimelineRange(item: TimelineItem) {
  if (!item.startedAt) return "No timestamp";
  const start = new Date(item.startedAt);
  const end = item.endedAt ? new Date(item.endedAt) : null;
  if (Number.isNaN(start.getTime())) return "No timestamp";
  const date = formatDate(item.startedAt);
  if (!end || Number.isNaN(end.getTime())) return date;

  const minutes = Math.max(1, Math.round((end.getTime() - start.getTime()) / 60000));
  if (minutes >= 60) {
    return `${date} · ${(minutes / 60).toFixed(1)} hr`;
  }
  return `${date} · ${minutes} min`;
}

function formatError(error: unknown) {
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return "Could not refresh WHOOP data.";
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
