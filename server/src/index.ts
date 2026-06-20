import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { WhoopApiError, WhoopClient, type WhoopRecord } from "./whoop-client.js";
import {
  getWindowRange,
  parseWhoopId,
  recordToFetchDocument,
  recordsToSearchResults,
  summarizeDashboard,
  whoopUrlForId,
  type FetchableWhoopType,
  type WhoopDashboard,
} from "./whoop-format.js";

const TEMPLATE_URI = "ui://widget/whoop-dashboard-v1.html";
const MCP_PATH = "/mcp";
const WHOOP_AUTHORIZATION_URL = "https://api.prod.whoop.com/oauth/oauth2/auth";
const WHOOP_TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const TOKEN_EXPIRY_SKEW_MS = 30 * 1000;
const WHOOP_SCOPES = [
  "read:profile",
  "read:body_measurement",
  "read:cycles",
  "read:recovery",
  "read:sleep",
  "read:workout",
];

type LinkedWhoopToken = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  linkedAt: string;
  scope?: string;
  tokenType?: string;
};

const oauthStates = new Map<string, number>();
let linkedWhoopToken: LinkedWhoopToken | null = null;

const searchOutputSchema = {
  results: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      url: z.string().url(),
    })
  ),
};

const fetchOutputSchema = {
  id: z.string(),
  title: z.string(),
  text: z.string(),
  url: z.string().url(),
  metadata: z.record(z.unknown()).optional(),
};

const dashboardMetricSchema = z.object({
  label: z.string(),
  value: z.string(),
  unit: z.string().optional(),
  detail: z.string().optional(),
  status: z.enum(["good", "caution", "neutral"]),
});

const timelineItemSchema = z.object({
  id: z.string(),
  type: z.enum(["recovery", "cycle", "sleep", "workout"]),
  title: z.string(),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  primaryMetric: z.string().optional(),
  secondaryMetric: z.string().optional(),
  url: z.string().url(),
});

const dashboardSchema = z.object({
  generatedAt: z.string(),
  range: z.object({
    start: z.string(),
    end: z.string(),
    days: z.number().int().min(1).max(30),
  }),
  profile: z
    .object({
      name: z.string().optional(),
      email: z.string().optional(),
    })
    .optional(),
  metrics: z.array(dashboardMetricSchema),
  timeline: z.array(timelineItemSchema),
  notices: z.array(z.string()),
});

type ServerContext = {
  authorizationHeader?: string;
  publicBaseUrl: string;
};

function createWhoopServer(context: ServerContext) {
  const server = new McpServer(
    { name: "whoop-chatgpt-app", version: "0.1.0" },
    {
      instructions:
        "Use search and fetch for read-only WHOOP data retrieval. Use get_whoop_summary before render_whoop_dashboard when the user asks for a visual dashboard.",
    }
  );

  registerDashboardResource(server);
  registerSearchTool(server, context);
  registerFetchTool(server, context);
  registerSummaryTool(server, context);
  registerRenderTool(server, context);
  installToolsListCompatibility(server);

  return server;
}

function registerDashboardResource(server: McpServer) {
  registerAppResource(
    server,
    "whoop-dashboard",
    TEMPLATE_URI,
    {},
    async () => ({
      contents: [
        {
          uri: TEMPLATE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: readWidgetHtml(),
          _meta: {
            ui: {
              prefersBorder: true,
              csp: {
                connectDomains: [],
                resourceDomains: [],
              },
            },
            "openai/widgetDescription":
              "Shows a compact WHOOP health dashboard with recovery, strain, sleep, and workout trends from the user's authorized WHOOP data.",
          },
        },
      ],
    })
  );
}

function registerSearchTool(server: McpServer, context: ServerContext) {
  registerAppTool(
    server,
    "search",
    appToolConfig({
      title: "Search WHOOP data",
      description:
        "Use this when the user wants to find relevant WHOOP recovery, cycle, sleep, workout, profile, or body measurement records. The query should name the health topic or date range.",
      inputSchema: { query: z.string().default("") },
      outputSchema: searchOutputSchema,
      annotations: readOnlyAnnotations(),
      ...authToolDescriptorFields(),
      _meta: {
        ...authToolMetaFields(),
        "openai/toolInvocation/invoking": "Searching WHOOP...",
        "openai/toolInvocation/invoked": "WHOOP search complete",
      },
    }),
    async ({ query }) => {
      const client = getWhoopClient(context);
      if (!client) {
        return authRequiredResult(context, "search WHOOP data");
      }

      try {
        const { cycles, recoveries, sleeps, workouts, profile, body, notices } =
          await loadRecentWhoopData(client, 14, true);
        const structuredContent = {
          results: recordsToSearchResults({
            cycles,
            recoveries,
            sleeps,
            workouts,
            profile,
            body,
            query,
          }),
        };

        return {
          structuredContent,
          content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
          _meta: { notices, resultCount: structuredContent.results.length },
        };
      } catch (error) {
        return whoopErrorResult(error, "search WHOOP data");
      }
    }
  );
}

function registerFetchTool(server: McpServer, context: ServerContext) {
  registerAppTool(
    server,
    "fetch",
    appToolConfig({
      title: "Fetch WHOOP record",
      description:
        "Use this when the user asks for details from a WHOOP result returned by search. Pass the exact id from search.",
      inputSchema: { id: z.string().min(1) },
      outputSchema: fetchOutputSchema,
      annotations: readOnlyAnnotations(),
      ...authToolDescriptorFields(),
      _meta: {
        ...authToolMetaFields(),
        "openai/toolInvocation/invoking": "Fetching WHOOP record...",
        "openai/toolInvocation/invoked": "WHOOP record fetched",
      },
    }),
    async ({ id }) => {
      const client = getWhoopClient(context);
      if (!client) {
        return authRequiredResult(context, "fetch WHOOP records");
      }

      const parsed = parseWhoopId(id);
      if (!parsed) {
        const structuredContent = {
          id,
          title: "Unsupported WHOOP id",
          text: `The id "${id}" is not a WHOOP id returned by search.`,
          url: "https://developer.whoop.com/api/",
          metadata: { source: "whoop", type: "error" },
        };
        return {
          structuredContent,
          content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
          isError: true,
        };
      }

      try {
        const record = await fetchWhoopRecord(client, parsed.type, parsed.value);
        const url = whoopUrlForId(id) ?? "https://developer.whoop.com/api/";
        const structuredContent = recordToFetchDocument(
          id,
          parsed.type,
          titleForFetchedRecord(parsed.type, parsed.value, record),
          record,
          url
        );

        return {
          structuredContent,
          content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
          _meta: { raw: record },
        };
      } catch (error) {
        return whoopErrorResult(error, "fetch a WHOOP record");
      }
    }
  );
}

function registerSummaryTool(server: McpServer, context: ServerContext) {
  registerAppTool(
    server,
    "get_whoop_summary",
    appToolConfig({
      title: "Get WHOOP summary",
      description:
        "Use this when the user wants a concise health summary from WHOOP data. Return the structured result first, then call render_whoop_dashboard if the user asks to see an interactive dashboard.",
      inputSchema: {
        days: z.number().int().min(1).max(30).default(7),
        includeProfile: z.boolean().default(true),
      },
      outputSchema: dashboardSchema.shape,
      annotations: readOnlyAnnotations(),
      ...authToolDescriptorFields(),
      _meta: {
        ...authToolMetaFields(),
        "openai/toolInvocation/invoking": "Reading WHOOP summary...",
        "openai/toolInvocation/invoked": "WHOOP summary ready",
      },
    }),
    async ({ days, includeProfile }) => {
      const client = getWhoopClient(context);
      if (!client) {
        return authRequiredResult(context, "read WHOOP summary");
      }

      try {
        const dashboard = await getDashboard(client, days, includeProfile);
        return {
          structuredContent: dashboard,
          content: [
            {
              type: "text" as const,
              text: dashboardToText(dashboard),
            },
          ],
          _meta: {
            timelineById: Object.fromEntries(
              dashboard.timeline.map((item) => [item.id, item])
            ),
          },
        };
      } catch (error) {
        return whoopErrorResult(error, "read WHOOP summary");
      }
    }
  );
}

const renderDashboardInputSchema = z.union([
  dashboardSchema.transform((dashboard) => ({
    dashboard,
    days: dashboard.range.days,
    includeProfile: Boolean(dashboard.profile),
  })),
  z
    .object({
      days: z.number().int().min(1).max(30).default(7),
      includeProfile: z.boolean().default(true),
      dashboard: dashboardSchema.optional(),
    })
    .transform((input) => ({
      dashboard: input.dashboard,
      days: input.days,
      includeProfile: input.includeProfile,
    })),
]);

function registerRenderTool(server: McpServer, context: ServerContext) {
  registerAppTool(
    server,
    "render_whoop_dashboard",
    appToolConfig({
      title: "Render WHOOP dashboard",
      description:
        "Use this when the user wants a visual WHOOP dashboard. Call this directly with days/includeProfile, or pass the exact dashboard structuredContent returned by get_whoop_summary.",
      inputSchema: renderDashboardInputSchema,
      outputSchema: dashboardSchema.shape,
      annotations: readOnlyAnnotations(),
      _meta: {
        ui: {
          resourceUri: TEMPLATE_URI,
        },
        "openai/outputTemplate": TEMPLATE_URI,
        "openai/toolInvocation/invoking": "Rendering WHOOP dashboard...",
        "openai/toolInvocation/invoked": "WHOOP dashboard rendered",
      },
    }),
    async ({ dashboard, days, includeProfile }) => {
      try {
        let renderedDashboard: WhoopDashboard;
        if (dashboard) {
          renderedDashboard = dashboard;
        } else {
          const client = getWhoopClient(context);
          if (!client) {
            return authRequiredResult(context, "render WHOOP dashboard");
          }
          renderedDashboard = await getDashboard(client, days, includeProfile);
        }

        return {
          structuredContent: renderedDashboard,
          content: [
            {
              type: "text" as const,
              text: "Rendered the WHOOP dashboard.",
            },
          ],
          _meta: {
            renderedAt: new Date().toISOString(),
          },
        };
      } catch (error) {
        return whoopErrorResult(error, "render WHOOP dashboard");
      }
    }
  );
}

function installToolsListCompatibility(server: McpServer) {
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "search",
        title: "Search WHOOP data",
        description:
          "Use this when the user wants to find relevant WHOOP recovery, cycle, sleep, workout, profile, or body measurement records. The query should name the health topic or date range.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", default: "" },
          },
          additionalProperties: false,
          $schema: "http://json-schema.org/draft-07/schema#",
        },
        outputSchema: searchOutputJsonSchema(),
        annotations: readOnlyAnnotations(),
        ...authToolDescriptorFields(),
        _meta: authToolMeta("Searching WHOOP...", "WHOOP search complete"),
      },
      {
        name: "fetch",
        title: "Fetch WHOOP record",
        description:
          "Use this when the user asks for details from a WHOOP result returned by search. Pass the exact id from search.",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", minLength: 1 },
          },
          required: ["id"],
          additionalProperties: false,
          $schema: "http://json-schema.org/draft-07/schema#",
        },
        outputSchema: fetchOutputJsonSchema(),
        annotations: readOnlyAnnotations(),
        ...authToolDescriptorFields(),
        _meta: authToolMeta("Fetching WHOOP record...", "WHOOP record fetched"),
      },
      {
        name: "get_whoop_summary",
        title: "Get WHOOP summary",
        description:
          "Use this when the user wants a concise health summary from WHOOP data. Return the structured result first, then call render_whoop_dashboard if the user asks to see an interactive dashboard.",
        inputSchema: {
          type: "object",
          properties: {
            days: { type: "integer", minimum: 1, maximum: 30, default: 7 },
            includeProfile: { type: "boolean", default: true },
          },
          additionalProperties: false,
          $schema: "http://json-schema.org/draft-07/schema#",
        },
        outputSchema: dashboardJsonSchema(),
        annotations: readOnlyAnnotations(),
        ...authToolDescriptorFields(),
        _meta: authToolMeta("Reading WHOOP summary...", "WHOOP summary ready"),
      },
      {
        name: "render_whoop_dashboard",
        title: "Render WHOOP dashboard",
        description:
          "Use this when the user wants a visual WHOOP dashboard. Call this directly with days/includeProfile, or pass the exact dashboard structuredContent returned by get_whoop_summary.",
        inputSchema: renderDashboardInputJsonSchema(),
        outputSchema: dashboardJsonSchema(),
        annotations: readOnlyAnnotations(),
        _meta: {
          ui: { resourceUri: TEMPLATE_URI },
          "ui/resourceUri": TEMPLATE_URI,
          "openai/outputTemplate": TEMPLATE_URI,
          "openai/toolInvocation/invoking": "Rendering WHOOP dashboard...",
          "openai/toolInvocation/invoked": "WHOOP dashboard rendered",
        },
      },
    ],
  }));
}

async function getDashboard(
  client: WhoopClient,
  days: number,
  includeProfile: boolean
) {
  const { cycles, recoveries, sleeps, workouts, profile, notices } =
    await loadRecentWhoopData(client, days, includeProfile);

  return summarizeDashboard({
    range: getWindowRange(days),
    profile,
    cycles,
    recoveries,
    sleeps,
    workouts,
    notices,
  });
}

async function loadRecentWhoopData(
  client: WhoopClient,
  days: number,
  includeProfile: boolean
) {
  const range = getWindowRange(days);
  const params = { start: range.start, end: range.end, limit: 25 };

  const [profile, body, cycles, recoveries, sleeps, workouts] =
    await Promise.all([
      includeProfile ? optionalRequest(() => client.getProfile(), "profile") : null,
      includeProfile
        ? optionalRequest(() => client.getBodyMeasurements(), "body measurements")
        : null,
      optionalRequest(() => client.listCycles(params), "cycles"),
      optionalRequest(() => client.listRecoveries(params), "recoveries"),
      optionalRequest(() => client.listSleeps(params), "sleep"),
      optionalRequest(() => client.listWorkouts(params), "workouts"),
    ]);

  const notices = [
    ...noticesFrom(profile),
    ...noticesFrom(body),
    ...noticesFrom(cycles),
    ...noticesFrom(recoveries),
    ...noticesFrom(sleeps),
    ...noticesFrom(workouts),
  ];

  return {
    profile: valueFrom(profile),
    body: valueFrom(body),
    cycles: valueFrom(cycles)?.records ?? [],
    recoveries: valueFrom(recoveries)?.records ?? [],
    sleeps: valueFrom(sleeps)?.records ?? [],
    workouts: valueFrom(workouts)?.records ?? [],
    notices,
  };
}

async function optionalRequest<T>(fn: () => Promise<T>, label: string) {
  try {
    return { value: await fn(), notices: [] as string[] };
  } catch (error) {
    if (error instanceof WhoopApiError && [401, 403, 404].includes(error.status)) {
      return {
        value: null,
        notices: [`Could not read ${label}: WHOOP returned ${error.status}.`],
      };
    }
    throw error;
  }
}

function valueFrom<T>(
  result: { value: T | null; notices: string[] } | null
): T | null {
  return result?.value ?? null;
}

function noticesFrom(result: { notices: string[] } | null) {
  return result?.notices ?? [];
}

async function fetchWhoopRecord(
  client: WhoopClient,
  type: FetchableWhoopType,
  value: string
) {
  switch (type) {
    case "profile":
      return client.getProfile();
    case "body":
      return client.getBodyMeasurements();
    case "cycle":
      return client.getCycle(value);
    case "recovery":
      return client.getRecoveryForCycle(value);
    case "sleep":
      return client.getSleep(value);
    case "workout":
      return client.getWorkout(value);
    default:
      throw new Error(`Unsupported WHOOP record type: ${String(type)}`);
  }
}

function getWhoopClient(context: ServerContext) {
  const accessToken =
    bearerTokenFromHeader(context.authorizationHeader) ??
    envValue("WHOOP_ACCESS_TOKEN") ??
    linkedWhoopAccessToken();

  if (!accessToken) {
    return null;
  }

  return new WhoopClient({ accessToken });
}

function linkedWhoopAccessToken() {
  if (!linkedWhoopToken) {
    return null;
  }

  if (
    linkedWhoopToken.expiresAt &&
    Date.now() + TOKEN_EXPIRY_SKEW_MS >= linkedWhoopToken.expiresAt
  ) {
    linkedWhoopToken = null;
    return null;
  }

  return linkedWhoopToken.accessToken;
}

function bearerTokenFromHeader(header: string | undefined) {
  const match = header?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function authRequiredResult(context: ServerContext, action: string) {
  if (!advertiseOAuthToChatGPT()) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Authentication required to ${action}. Link WHOOP locally at ${context.publicBaseUrl}/oauth/start or set WHOOP_ACCESS_TOKEN for local development.`,
        },
      ],
      isError: true,
    };
  }

  const challenge = `Bearer resource_metadata="${context.publicBaseUrl}/.well-known/oauth-protected-resource", error="invalid_token", error_description="Link WHOOP or configure WHOOP_ACCESS_TOKEN to ${action}."`;
  return {
    content: [
      {
        type: "text" as const,
        text: `Authentication required to ${action}. Link WHOOP through OAuth or set WHOOP_ACCESS_TOKEN for local development.`,
      },
    ],
    isError: true,
    _meta: {
      "mcp/www_authenticate": [challenge],
    },
  };
}

function whoopErrorResult(error: unknown, action: string) {
  if (error instanceof WhoopApiError) {
    const retry = error.retryAfter ? ` Retry after ${error.retryAfter}s.` : "";
    return {
      content: [
        {
          type: "text" as const,
          text: `Could not ${action}: WHOOP returned ${error.status}.${retry}`,
        },
      ],
      isError: true,
      _meta: {
        status: error.status,
        responseBody: error.responseBody.slice(0, 1000),
      },
    };
  }

  return {
    content: [
      {
        type: "text" as const,
        text: `Could not ${action}: ${error instanceof Error ? error.message : "unknown error"}`,
      },
    ],
    isError: true,
  };
}

function readOnlyAnnotations() {
  return {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  };
}

function authToolMeta(invoking: string, invoked: string) {
  return {
    ...authToolMetaFields(),
    "openai/toolInvocation/invoking": invoking,
    "openai/toolInvocation/invoked": invoked,
  };
}

function searchOutputJsonSchema() {
  return {
    type: "object",
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            url: { type: "string", format: "uri" },
          },
          required: ["id", "title", "url"],
          additionalProperties: false,
        },
      },
    },
    required: ["results"],
    additionalProperties: false,
    $schema: "http://json-schema.org/draft-07/schema#",
  };
}

function fetchOutputJsonSchema() {
  return {
    type: "object",
    properties: {
      id: { type: "string" },
      title: { type: "string" },
      text: { type: "string" },
      url: { type: "string", format: "uri" },
      metadata: { type: "object", additionalProperties: true },
    },
    required: ["id", "title", "text", "url"],
    additionalProperties: false,
    $schema: "http://json-schema.org/draft-07/schema#",
  };
}

function renderDashboardInputJsonSchema() {
  return {
    anyOf: [
      {
        type: "object",
        description:
          "Preferred for visual dashboard requests. Use days/includeProfile and let the tool load the dashboard.",
        properties: {
          days: {
            type: "integer",
            minimum: 1,
            maximum: 30,
            default: 7,
            description: "Number of recent days to include.",
          },
          includeProfile: {
            type: "boolean",
            default: true,
            description: "Whether to include the authorized WHOOP profile.",
          },
          dashboard: {
            ...dashboardJsonSchema(),
            description:
              "Optional precomputed dashboard from get_whoop_summary.",
          },
        },
        additionalProperties: false,
      },
      {
        ...dashboardJsonSchema(),
        description:
          "Accepted for compatibility: the exact dashboard structuredContent object returned by get_whoop_summary.",
      },
    ],
    $schema: "http://json-schema.org/draft-07/schema#",
  };
}

function dashboardJsonSchema() {
  return {
    type: "object",
    properties: {
      generatedAt: { type: "string" },
      range: {
        type: "object",
        properties: {
          start: { type: "string" },
          end: { type: "string" },
          days: { type: "integer", minimum: 1, maximum: 30 },
        },
        required: ["start", "end", "days"],
        additionalProperties: false,
      },
      profile: {
        type: "object",
        properties: {
          name: { type: "string" },
          email: { type: "string" },
        },
        additionalProperties: false,
      },
      metrics: {
        type: "array",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            value: { type: "string" },
            unit: { type: "string" },
            detail: { type: "string" },
            status: { type: "string", enum: ["good", "caution", "neutral"] },
          },
          required: ["label", "value", "status"],
          additionalProperties: false,
        },
      },
      timeline: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            type: {
              type: "string",
              enum: ["recovery", "cycle", "sleep", "workout"],
            },
            title: { type: "string" },
            startedAt: { type: "string" },
            endedAt: { type: "string" },
            primaryMetric: { type: "string" },
            secondaryMetric: { type: "string" },
            url: { type: "string", format: "uri" },
          },
          required: ["id", "type", "title", "url"],
          additionalProperties: false,
        },
      },
      notices: { type: "array", items: { type: "string" } },
    },
    required: ["generatedAt", "range", "metrics", "timeline", "notices"],
    additionalProperties: false,
    $schema: "http://json-schema.org/draft-07/schema#",
  };
}

function appToolConfig<T extends Record<string, unknown>>(config: T) {
  return config;
}

function authToolDescriptorFields() {
  return advertiseOAuthToChatGPT()
    ? { securitySchemes: whoopSecuritySchemes() }
    : {};
}

function authToolMetaFields() {
  return advertiseOAuthToChatGPT()
    ? { securitySchemes: whoopSecuritySchemes() }
    : {};
}

function advertiseOAuthToChatGPT() {
  return envValue("CHATGPT_APP_AUTH") !== "none";
}

function whoopSecuritySchemes() {
  return [
    {
      type: "oauth2" as const,
      scopes: WHOOP_SCOPES,
    },
  ];
}

function dashboardToText(dashboard: WhoopDashboard) {
  const profile = dashboard.profile?.name
    ? ` for ${dashboard.profile.name}`
    : "";
  const metrics = dashboard.metrics
    .map((metric) => {
      const unit = metric.unit ?? "";
      return `${metric.label}: ${metric.value}${unit}`;
    })
    .join("; ");
  return `WHOOP summary${profile} covering the last ${dashboard.range.days} days. ${metrics}.`;
}

function titleForFetchedRecord(type: string, value: string, record: WhoopRecord) {
  switch (type) {
    case "profile":
      return "WHOOP basic profile";
    case "body":
      return "WHOOP body measurements";
    case "cycle":
      return `WHOOP cycle ${value}`;
    case "recovery":
      return `WHOOP recovery for cycle ${value}`;
    case "sleep":
      return `WHOOP sleep ${value}`;
    case "workout":
      return `WHOOP workout ${readString(record.sport_name) || value}`;
    default:
      return `WHOOP ${type} ${value}`;
  }
}

function readString(value: unknown) {
  return typeof value === "string" ? value : "";
}

function readWidgetHtml() {
  const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const js = readFileSync(resolve(root, "web/dist/whoop-widget.js"), "utf8");
  const css = readOptionalFile(resolve(root, "web/dist/whoop-widget.css"));

  return `
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>WHOOP Dashboard</title>
    <style>${css}</style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module">${js}</script>
  </body>
</html>
  `.trim();
}

function readOptionalFile(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function getPublicBaseUrl(req: IncomingMessage) {
  if (process.env.PUBLIC_BASE_URL) {
    return process.env.PUBLIC_BASE_URL.replace(/\/$/, "");
  }

  const host = req.headers.host ?? `localhost:${PORT}`;
  return `http://${host}`;
}

async function handleOAuthStart(req: IncomingMessage, res: ServerResponse) {
  const publicBaseUrl = getPublicBaseUrl(req);
  const config = getOAuthConfig(publicBaseUrl);
  if (!config.ok) {
    writeHtml(
      res,
      500,
      oauthHtmlPage(
        "WHOOP OAuth is not configured",
        `Missing ${config.missing.join(", ")} in .env. Add the values, restart the server, then open /oauth/start again.`
      )
    );
    return;
  }

  const state = createOAuthState();
  const authUrl = new URL(WHOOP_AUTHORIZATION_URL);
  authUrl.searchParams.set("client_id", config.clientId);
  authUrl.searchParams.set("redirect_uri", config.redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", WHOOP_SCOPES.join(" "));
  authUrl.searchParams.set("state", state);

  res.writeHead(302, {
    location: authUrl.toString(),
    ...corsHeaders(),
  });
  res.end();
}

async function handleOAuthCallback(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
) {
  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    writeHtml(
      res,
      400,
      oauthHtmlPage(
        "WHOOP authorization was not completed",
        `${oauthError}: ${url.searchParams.get("error_description") ?? "No description was provided."}`
      )
    );
    return;
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state || !consumeOAuthState(state)) {
    writeHtml(
      res,
      400,
      oauthHtmlPage(
        "Invalid WHOOP OAuth callback",
        "The callback was missing a valid authorization code or state. Start again from /oauth/start."
      )
    );
    return;
  }

  const config = getOAuthConfig(getPublicBaseUrl(req));
  if (!config.ok) {
    writeHtml(
      res,
      500,
      oauthHtmlPage(
        "WHOOP OAuth is not configured",
        `Missing ${config.missing.join(", ")} in .env. Add the values, restart the server, then open /oauth/start again.`
      )
    );
    return;
  }

  try {
    linkedWhoopToken = await exchangeWhoopCode(code, config);
    writeHtml(
      res,
      200,
      oauthHtmlPage(
        "WHOOP is linked",
        "The local MCP server has an in-memory WHOOP access token. You can return to MCP Inspector or ChatGPT and call search or get_whoop_summary."
      )
    );
  } catch (error) {
    writeHtml(
      res,
      502,
      oauthHtmlPage(
        "WHOOP token exchange failed",
        error instanceof Error ? error.message : "Unknown token exchange error."
      )
    );
  }
}

function oauthStatus(publicBaseUrl: string) {
  const config = getOAuthConfig(publicBaseUrl);
  return {
    linked: Boolean(linkedWhoopAccessToken()),
    linkedAt: linkedWhoopToken?.linkedAt,
    expiresAt: linkedWhoopToken?.expiresAt
      ? new Date(linkedWhoopToken.expiresAt).toISOString()
      : undefined,
    scope: linkedWhoopToken?.scope,
    hasStaticAccessToken: Boolean(envValue("WHOOP_ACCESS_TOKEN")),
    oauthConfigured: config.ok,
    missingConfig: config.ok ? [] : config.missing,
    startUrl: `${publicBaseUrl}/oauth/start`,
  };
}

async function exchangeWhoopCode(
  code: string,
  config: OAuthConfig
): Promise<LinkedWhoopToken> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.redirectUri,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });

  const response = await fetch(WHOOP_TOKEN_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
  });

  if (!response.ok) {
    const responseBody = await safeReadResponseBody(response);
    throw new Error(
      `WHOOP returned ${response.status} while exchanging the OAuth code: ${responseBody.slice(0, 500)}`
    );
  }

  const payload = (await response.json()) as Record<string, unknown>;
  const accessToken = readString(payload.access_token);
  if (!accessToken) {
    throw new Error("WHOOP token response did not include an access_token.");
  }

  const expiresIn = readPositiveNumber(payload.expires_in);
  return {
    accessToken,
    refreshToken: readString(payload.refresh_token) || undefined,
    expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : undefined,
    linkedAt: new Date().toISOString(),
    scope: readString(payload.scope) || undefined,
    tokenType: readString(payload.token_type) || undefined,
  };
}

type OAuthConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

function getOAuthConfig(publicBaseUrl: string):
  | ({ ok: true } & OAuthConfig)
  | { ok: false; missing: string[] } {
  const clientId = envValue("WHOOP_CLIENT_ID");
  const clientSecret = envValue("WHOOP_CLIENT_SECRET");
  const redirectUri =
    envValue("WHOOP_REDIRECT_URI") ?? `${publicBaseUrl}/oauth/callback`;
  const missing = [
    clientId ? null : "WHOOP_CLIENT_ID",
    clientSecret ? null : "WHOOP_CLIENT_SECRET",
  ].filter((value): value is string => Boolean(value));

  if (missing.length > 0) {
    return { ok: false, missing };
  }

  if (!clientId || !clientSecret) {
    return { ok: false, missing: ["WHOOP_CLIENT_ID", "WHOOP_CLIENT_SECRET"] };
  }

  return {
    ok: true,
    clientId,
    clientSecret,
    redirectUri,
  };
}

function createOAuthState() {
  purgeExpiredOAuthStates();
  const state = randomBytes(24).toString("base64url");
  oauthStates.set(state, Date.now() + OAUTH_STATE_TTL_MS);
  return state;
}

function consumeOAuthState(state: string) {
  purgeExpiredOAuthStates();
  const expiresAt = oauthStates.get(state);
  oauthStates.delete(state);
  return Boolean(expiresAt && expiresAt > Date.now());
}

function purgeExpiredOAuthStates() {
  const now = Date.now();
  for (const [state, expiresAt] of oauthStates) {
    if (expiresAt <= now) {
      oauthStates.delete(state);
    }
  }
}

function envValue(name: string) {
  const value = process.env[name]?.trim();
  return value || null;
}

function readPositiveNumber(value: unknown) {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

async function safeReadResponseBody(response: Response) {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

function oauthHtmlPage(title: string, message: string) {
  return `
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>
      body {
        margin: 0;
        background: #f7f8f5;
        color: #18211f;
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      main {
        max-width: 640px;
        margin: 12vh auto;
        padding: 0 24px;
      }
      h1 { font-size: 32px; line-height: 1.1; }
      p { color: #56655f; line-height: 1.5; }
      a { color: #0f7a58; }
    </style>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(message)}</p>
      <p><a href="/oauth/status">Check OAuth status</a></p>
    </main>
  </body>
</html>
  `.trim();
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const PORT = Number(process.env.PORT ?? 8787);

const httpServer = createServer(async (req, res) => {
  if (!req.url) {
    res.writeHead(400).end("Missing URL");
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);

  if (req.method === "GET" && url.pathname === "/") {
    writeJson(res, 200, {
      name: "whoop-chatgpt-app",
      mcp: MCP_PATH,
      status: "ok",
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/oauth/start") {
    await handleOAuthStart(req, res);
    return;
  }

  if (req.method === "GET" && url.pathname === "/oauth/callback") {
    await handleOAuthCallback(req, res, url);
    return;
  }

  if (req.method === "GET" && url.pathname === "/oauth/status") {
    writeJson(res, 200, oauthStatus(getPublicBaseUrl(req)));
    return;
  }

  if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") {
    writeJson(res, 200, protectedResourceMetadata(getPublicBaseUrl(req)));
    return;
  }

  if (req.method === "OPTIONS" && url.pathname.startsWith(MCP_PATH)) {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  if (url.pathname === MCP_PATH && isMcpMethod(req.method)) {
    await handleMcpRequest(req, res);
    return;
  }

  res.writeHead(404).end("Not Found");
});

async function handleMcpRequest(req: IncomingMessage, res: ServerResponse) {
  const context: ServerContext = {
    authorizationHeader: req.headers.authorization,
    publicBaseUrl: getPublicBaseUrl(req),
  };
  const server = createWhoopServer(context);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on("close", () => {
    transport.close();
    server.close();
  });

  try {
    for (const [key, value] of Object.entries(corsHeaders())) {
      res.setHeader(key, value);
    }
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch (error) {
    console.error("Error handling MCP request:", error);
    if (!res.headersSent) {
      res.writeHead(500).end("Internal server error");
    }
  }
}

function protectedResourceMetadata(publicBaseUrl: string) {
  const authorizationServer = process.env.AUTHORIZATION_SERVER_URL;
  return {
    resource: publicBaseUrl,
    authorization_servers: authorizationServer ? [authorizationServer] : [],
    scopes_supported: WHOOP_SCOPES,
    resource_documentation: "https://developer.whoop.com/docs/developing/oauth/",
  };
}

function isMcpMethod(method: string | undefined) {
  return method === "POST" || method === "GET" || method === "DELETE";
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, mcp-session-id, authorization",
    "Access-Control-Expose-Headers": "Mcp-Session-Id",
  };
}

function writeJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json",
    ...corsHeaders(),
  });
  res.end(JSON.stringify(body));
}

function writeHtml(res: ServerResponse, status: number, html: string) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    ...corsHeaders(),
  });
  res.end(html);
}

httpServer.listen(PORT, () => {
  console.log(`WHOOP MCP server listening on http://localhost:${PORT}${MCP_PATH}`);
});
