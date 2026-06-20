export type WhoopRecord = Record<string, unknown>;

export type WhoopCollection<T extends WhoopRecord> = {
  records: T[];
  next_token?: string;
};

export class WhoopApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly responseBody: string,
    readonly retryAfter?: string | null
  ) {
    super(message);
    this.name = "WhoopApiError";
  }
}

export type WhoopClientOptions = {
  accessToken: string;
  baseUrl?: string;
};

export class WhoopClient {
  private readonly baseUrl: string;

  constructor(private readonly options: WhoopClientOptions) {
    this.baseUrl =
      options.baseUrl ??
      process.env.WHOOP_API_BASE_URL ??
      "https://api.prod.whoop.com/developer/v2";
  }

  getProfile() {
    return this.get<WhoopRecord>("/user/profile/basic");
  }

  getBodyMeasurements() {
    return this.get<WhoopRecord>("/user/measurement/body");
  }

  listCycles(params: CollectionParams) {
    return this.getCollection("/cycle", params);
  }

  getCycle(id: string) {
    return this.get<WhoopRecord>(`/cycle/${encodeURIComponent(id)}`);
  }

  listRecoveries(params: CollectionParams) {
    return this.getCollection("/recovery", params);
  }

  getRecoveryForCycle(cycleId: string) {
    return this.get<WhoopRecord>(
      `/cycle/${encodeURIComponent(cycleId)}/recovery`
    );
  }

  listSleeps(params: CollectionParams) {
    return this.getCollection("/activity/sleep", params);
  }

  getSleep(id: string) {
    return this.get<WhoopRecord>(`/activity/sleep/${encodeURIComponent(id)}`);
  }

  listWorkouts(params: CollectionParams) {
    return this.getCollection("/activity/workout", params);
  }

  getWorkout(id: string) {
    return this.get<WhoopRecord>(`/activity/workout/${encodeURIComponent(id)}`);
  }

  private async getCollection(pathname: string, params: CollectionParams) {
    return this.get<WhoopCollection<WhoopRecord>>(pathname, {
      limit: String(params.limit),
      start: params.start,
      end: params.end,
      nextToken: params.nextToken,
    });
  }

  private async get<T>(
    pathname: string,
    queryParams: Record<string, string | undefined> = {}
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${pathname}`);
    for (const [key, value] of Object.entries(queryParams)) {
      if (value) {
        url.searchParams.set(key, value);
      }
    }

    const response = await fetch(url, {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${this.options.accessToken}`,
      },
    });

    if (!response.ok) {
      const body = await safeReadBody(response);
      throw new WhoopApiError(
        `WHOOP API returned ${response.status} for ${pathname}`,
        response.status,
        body,
        response.headers.get("retry-after")
      );
    }

    return (await response.json()) as T;
  }
}

export type CollectionParams = {
  start: string;
  end: string;
  limit: number;
  nextToken?: string;
};

async function safeReadBody(response: Response) {
  try {
    return await response.text();
  } catch {
    return "";
  }
}
