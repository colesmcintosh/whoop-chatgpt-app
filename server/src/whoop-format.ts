import type { WhoopRecord } from "./whoop-client.js";

export type SearchResult = {
  id: string;
  title: string;
  url: string;
};

export type DashboardMetric = {
  label: string;
  value: string;
  unit?: string;
  detail?: string;
  status: "good" | "caution" | "neutral";
};

export type TimelineItem = {
  id: string;
  type: "recovery" | "cycle" | "sleep" | "workout";
  title: string;
  startedAt?: string;
  endedAt?: string;
  primaryMetric?: string;
  secondaryMetric?: string;
  url: string;
};

export type WhoopDashboard = {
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

const API_RESOURCE_BASE = "https://api.prod.whoop.com/developer/v2";

export function getWindowRange(days: number) {
  const now = new Date();
  const start = new Date(now);
  start.setUTCDate(now.getUTCDate() - days);

  return {
    start: start.toISOString(),
    end: now.toISOString(),
    days,
  };
}

export function summarizeDashboard(input: {
  range: WhoopDashboard["range"];
  profile?: WhoopRecord | null;
  cycles: WhoopRecord[];
  recoveries: WhoopRecord[];
  sleeps: WhoopRecord[];
  workouts: WhoopRecord[];
  notices: string[];
}): WhoopDashboard {
  const latestRecovery = input.recoveries[0];
  const latestCycle = input.cycles[0];
  const latestSleep = input.sleeps[0];
  const latestWorkout = input.workouts[0];

  const metrics: DashboardMetric[] = [
    {
      label: "Recovery",
      value: formatNumber(readPath(latestRecovery, "score.recovery_score")),
      unit: "%",
      detail: formatRecoveryDetail(latestRecovery),
      status: scoreStatus(readNumber(readPath(latestRecovery, "score.recovery_score"))),
    },
    {
      label: "Strain",
      value: formatNumber(readPath(latestCycle, "score.strain"), 1),
      detail: formatHeartRateDetail(latestCycle),
      status: "neutral",
    },
    {
      label: "Sleep performance",
      value: formatNumber(
        readPath(latestSleep, "score.sleep_performance_percentage")
      ),
      unit: "%",
      detail: formatSleepDetail(latestSleep),
      status: scoreStatus(
        readNumber(readPath(latestSleep, "score.sleep_performance_percentage"))
      ),
    },
    {
      label: "Latest workout",
      value:
        titleCase(readString(latestWorkout?.sport_name)) ||
        (latestWorkout ? "Recorded" : "None"),
      detail: formatWorkoutDetail(latestWorkout),
      status: "neutral",
    },
  ];

  return {
    generatedAt: new Date().toISOString(),
    range: input.range,
    profile: summarizeProfile(input.profile),
    metrics,
    timeline: [
      ...input.recoveries.map(recoveryToTimelineItem),
      ...input.sleeps.map(sleepToTimelineItem),
      ...input.workouts.map(workoutToTimelineItem),
      ...input.cycles.map(cycleToTimelineItem),
    ]
      .filter((item): item is TimelineItem => Boolean(item))
      .sort(compareTimelineItems)
      .slice(0, 12),
    notices: input.notices,
  };
}

export function recordsToSearchResults(input: {
  cycles: WhoopRecord[];
  recoveries: WhoopRecord[];
  sleeps: WhoopRecord[];
  workouts: WhoopRecord[];
  profile?: WhoopRecord | null;
  body?: WhoopRecord | null;
  query: string;
}) {
  const normalizedQuery = input.query.toLowerCase();
  const wantsAll = !normalizedQuery.trim();

  const results: SearchResult[] = [];
  if (wantsAll || /profile|name|email|user/.test(normalizedQuery)) {
    results.push({
      id: "whoop:profile:basic",
      title: "WHOOP basic profile",
      url: `${API_RESOURCE_BASE}/user/profile/basic`,
    });
  }
  if (wantsAll || /body|height|weight|heart/.test(normalizedQuery)) {
    results.push({
      id: "whoop:body:measurement",
      title: "WHOOP body measurements",
      url: `${API_RESOURCE_BASE}/user/measurement/body`,
    });
  }
  if (wantsAll || /recovery|hrv|resting|spo2|skin/.test(normalizedQuery)) {
    results.push(...input.recoveries.slice(0, 8).map(recoveryToSearchResult));
  }
  if (wantsAll || /cycle|strain|day|heart/.test(normalizedQuery)) {
    results.push(...input.cycles.slice(0, 8).map(cycleToSearchResult));
  }
  if (wantsAll || /sleep|nap|respiratory|efficiency/.test(normalizedQuery)) {
    results.push(...input.sleeps.slice(0, 8).map(sleepToSearchResult));
  }
  if (wantsAll || /workout|run|ride|sport|activity/.test(normalizedQuery)) {
    results.push(...input.workouts.slice(0, 8).map(workoutToSearchResult));
  }

  return dedupeResults(results.filter(Boolean));
}

export function recordToFetchDocument(
  id: string,
  type: string,
  title: string,
  record: WhoopRecord,
  url: string
)
{
  const text = [
    title,
    "",
    readableRecordSummary(type, record),
    "",
    "Raw WHOOP JSON:",
    JSON.stringify(record, null, 2),
  ].join("\n");

  return {
    id,
    title,
    text,
    url,
    metadata: {
      source: "whoop",
      type,
    },
  };
}

export function whoopUrlForId(id: string) {
  const parsed = parseWhoopId(id);
  if (!parsed) {
    return null;
  }
  switch (parsed.type) {
    case "profile":
      return `${API_RESOURCE_BASE}/user/profile/basic`;
    case "body":
      return `${API_RESOURCE_BASE}/user/measurement/body`;
    case "cycle":
      return `${API_RESOURCE_BASE}/cycle/${parsed.value}`;
    case "recovery":
      return `${API_RESOURCE_BASE}/cycle/${parsed.value}/recovery`;
    case "sleep":
      return `${API_RESOURCE_BASE}/activity/sleep/${parsed.value}`;
    case "workout":
      return `${API_RESOURCE_BASE}/activity/workout/${parsed.value}`;
  }
}

export function parseWhoopId(id: string) {
  const parts = id.split(":");
  if (parts.length < 3 || parts[0] !== "whoop") {
    return null;
  }

  const type = parts[1];
  const value = parts.slice(2).join(":");
  if (
    !["profile", "body", "cycle", "recovery", "sleep", "workout"].includes(type)
  ) {
    return null;
  }

  return { type: type as FetchableWhoopType, value };
}

export type FetchableWhoopType =
  | "profile"
  | "body"
  | "cycle"
  | "recovery"
  | "sleep"
  | "workout";

function summarizeProfile(profile?: WhoopRecord | null) {
  if (!profile) {
    return undefined;
  }

  const first = readString(profile.first_name);
  const last = readString(profile.last_name);
  return {
    name: [first, last].filter(Boolean).join(" ") || undefined,
    email: readString(profile.email) || undefined,
  };
}

function recoveryToSearchResult(record: WhoopRecord): SearchResult {
  const cycleId = readString(record.cycle_id) || "unknown";
  const score = formatNumber(readPath(record, "score.recovery_score"));
  return {
    id: `whoop:recovery:${cycleId}`,
    title: `Recovery for cycle ${cycleId}${score !== "-" ? `: ${score}%` : ""}`,
    url: `${API_RESOURCE_BASE}/cycle/${cycleId}/recovery`,
  };
}

function cycleToSearchResult(record: WhoopRecord): SearchResult {
  const id = readString(record.id) || "unknown";
  const strain = formatNumber(readPath(record, "score.strain"), 1);
  return {
    id: `whoop:cycle:${id}`,
    title: `Cycle ${id}${strain !== "-" ? `: strain ${strain}` : ""}`,
    url: `${API_RESOURCE_BASE}/cycle/${id}`,
  };
}

function sleepToSearchResult(record: WhoopRecord): SearchResult {
  const id = readString(record.id) || "unknown";
  const score = formatNumber(readPath(record, "score.sleep_performance_percentage"));
  return {
    id: `whoop:sleep:${id}`,
    title: `Sleep ${formatDate(readString(record.start))}${
      score !== "-" ? `: ${score}% performance` : ""
    }`,
    url: `${API_RESOURCE_BASE}/activity/sleep/${id}`,
  };
}

function workoutToSearchResult(record: WhoopRecord): SearchResult {
  const id = readString(record.id) || "unknown";
  const sport = titleCase(readString(record.sport_name)) || "Workout";
  const strain = formatNumber(readPath(record, "score.strain"), 1);
  return {
    id: `whoop:workout:${id}`,
    title: `${sport} ${formatDate(readString(record.start))}${
      strain !== "-" ? `: strain ${strain}` : ""
    }`,
    url: `${API_RESOURCE_BASE}/activity/workout/${id}`,
  };
}

function recoveryToTimelineItem(record: WhoopRecord): TimelineItem {
  const cycleId = readString(record.cycle_id) || "unknown";
  return {
    id: `whoop:recovery:${cycleId}`,
    type: "recovery",
    title: "Recovery",
    startedAt: readString(record.created_at),
    primaryMetric: `${formatNumber(readPath(record, "score.recovery_score"))}%`,
    secondaryMetric: formatRecoveryDetail(record),
    url: `${API_RESOURCE_BASE}/cycle/${cycleId}/recovery`,
  };
}

function cycleToTimelineItem(record: WhoopRecord): TimelineItem {
  const id = readString(record.id) || "unknown";
  return {
    id: `whoop:cycle:${id}`,
    type: "cycle",
    title: "Cycle strain",
    startedAt: readString(record.start),
    endedAt: readString(record.end),
    primaryMetric: formatNumber(readPath(record, "score.strain"), 1),
    secondaryMetric: formatHeartRateDetail(record),
    url: `${API_RESOURCE_BASE}/cycle/${id}`,
  };
}

function sleepToTimelineItem(record: WhoopRecord): TimelineItem {
  const id = readString(record.id) || "unknown";
  return {
    id: `whoop:sleep:${id}`,
    type: "sleep",
    title: readBoolean(record.nap) ? "Nap" : "Sleep",
    startedAt: readString(record.start),
    endedAt: readString(record.end),
    primaryMetric: `${formatNumber(
      readPath(record, "score.sleep_performance_percentage")
    )}%`,
    secondaryMetric: formatSleepDetail(record),
    url: `${API_RESOURCE_BASE}/activity/sleep/${id}`,
  };
}

function workoutToTimelineItem(record: WhoopRecord): TimelineItem {
  const id = readString(record.id) || "unknown";
  return {
    id: `whoop:workout:${id}`,
    type: "workout",
    title: titleCase(readString(record.sport_name)) || "Workout",
    startedAt: readString(record.start),
    endedAt: readString(record.end),
    primaryMetric: `strain ${formatNumber(readPath(record, "score.strain"), 1)}`,
    secondaryMetric: formatWorkoutDetail(record),
    url: `${API_RESOURCE_BASE}/activity/workout/${id}`,
  };
}

function readableRecordSummary(type: string, record: WhoopRecord) {
  switch (type) {
    case "profile":
      return `Name: ${[readString(record.first_name), readString(record.last_name)]
        .filter(Boolean)
        .join(" ") || "unknown"}\nEmail: ${readString(record.email) || "unknown"}`;
    case "body":
      return `Height: ${formatNumber(record.height_meter, 2)} m\nWeight: ${formatNumber(
        record.weight_kilogram,
        1
      )} kg\nMax HR: ${formatNumber(record.max_heart_rate)} bpm`;
    case "recovery":
      return `Recovery: ${formatNumber(
        readPath(record, "score.recovery_score")
      )}%\n${formatRecoveryDetail(record)}`;
    case "cycle":
      return `Strain: ${formatNumber(
        readPath(record, "score.strain"),
        1
      )}\n${formatHeartRateDetail(record)}`;
    case "sleep":
      return `Sleep performance: ${formatNumber(
        readPath(record, "score.sleep_performance_percentage")
      )}%\n${formatSleepDetail(record)}`;
    case "workout":
      return `${titleCase(readString(record.sport_name)) || "Workout"}\n${formatWorkoutDetail(record)}`;
    default:
      return "WHOOP record";
  }
}

function formatRecoveryDetail(record?: WhoopRecord) {
  if (!record) {
    return "No recovery in this window";
  }
  const hrv = formatNumber(readPath(record, "score.hrv_rmssd_milli"), 1);
  const rhr = formatNumber(readPath(record, "score.resting_heart_rate"));
  return `HRV ${hrv} ms, RHR ${rhr} bpm`;
}

function formatHeartRateDetail(record?: WhoopRecord) {
  if (!record) {
    return "No cycle in this window";
  }
  const avg = formatNumber(readPath(record, "score.average_heart_rate"));
  const max = formatNumber(readPath(record, "score.max_heart_rate"));
  return `Avg HR ${avg} bpm, max ${max} bpm`;
}

function formatSleepDetail(record?: WhoopRecord) {
  if (!record) {
    return "No sleep in this window";
  }
  const efficiency = formatNumber(
    readPath(record, "score.sleep_efficiency_percentage"),
    1
  );
  const disturbances = formatNumber(
    readPath(record, "score.stage_summary.disturbance_count")
  );
  return `Efficiency ${efficiency}%, disturbances ${disturbances}`;
}

function formatWorkoutDetail(record?: WhoopRecord) {
  if (!record) {
    return "No workout in this window";
  }
  const avgHr = formatNumber(readPath(record, "score.average_heart_rate"));
  const distance = readNumber(readPath(record, "score.distance_meter"));
  const distanceText =
    typeof distance === "number" ? `, ${(distance / 1000).toFixed(2)} km` : "";
  return `Avg HR ${avgHr} bpm${distanceText}`;
}

function compareTimelineItems(left: TimelineItem, right: TimelineItem) {
  const leftTime = Date.parse(left.startedAt ?? "") || 0;
  const rightTime = Date.parse(right.startedAt ?? "") || 0;
  return rightTime - leftTime;
}

function dedupeResults(results: SearchResult[]) {
  const seen = new Set<string>();
  return results.filter((result) => {
    if (seen.has(result.id)) {
      return false;
    }
    seen.add(result.id);
    return true;
  });
}

function readPath(record: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, key) => {
    if (current && typeof current === "object" && key in current) {
      return (current as Record<string, unknown>)[key];
    }
    return undefined;
  }, record);
}

function readString(value: unknown) {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return String(value);
  }
  return "";
}

function readNumber(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function readBoolean(value: unknown) {
  return typeof value === "boolean" ? value : false;
}

function formatNumber(value: unknown, digits = 0) {
  const number = readNumber(value);
  return typeof number === "number" ? number.toFixed(digits) : "-";
}

function formatDate(value: string) {
  if (!value) {
    return "";
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return "";
  }
  return parsed.toISOString().slice(0, 10);
}

function scoreStatus(value: number | undefined): DashboardMetric["status"] {
  if (typeof value !== "number") {
    return "neutral";
  }
  if (value >= 67) {
    return "good";
  }
  if (value <= 33) {
    return "caution";
  }
  return "neutral";
}

function titleCase(value: string) {
  return value.replace(/\w\S*/g, (word) => {
    return `${word.charAt(0).toUpperCase()}${word.slice(1).toLowerCase()}`;
  });
}
