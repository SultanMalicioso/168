import { createHmac, randomBytes } from "node:crypto";
import { planSync, todayIn, type GoogleEvent } from "@/lib/google-calendar-plan";
import type { Store } from "@/lib/time-store";
import { safeEqual } from "@/lib/rate-limit.server";

/* ------------------------------------------------------------------ *
 * Google Calendar: OAuth and API calls (server only).
 * The only permission requested is `calendar.app.created`: 168 can create
 * its own calendar and edit it, but can't see any other calendar.
 * ------------------------------------------------------------------ */

export const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.app.created";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/calendar/v3/calendars";
export const CALLBACK_PATH = "/auth/google-calendar";

const STATE_TTL_MS = 10 * 60_000;
const TIMEOUT_MS = 15_000;
/** Writes per run, so one run never outlives the server's time limit. */
const MAX_WRITES = 150;
const PARALLEL = 4;

type Fetch = typeof fetch;

export interface GoogleCredentials {
  clientId: string;
  clientSecret: string;
}

/** The user revoked access (or it expired): only connecting again fixes it. */
export class GoogleAccessRevokedError extends Error {}
/** The "168" calendar was deleted in Google. */
export class CalendarMissingError extends Error {}

class GoogleApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super(`Google ${status} ${reason}`);
  }
}

export function readGoogleCredentials(): GoogleCredentials | null {
  const clientId = process.env["GOOGLE_CALENDAR_CLIENT_ID"]?.trim();
  const clientSecret = process.env["GOOGLE_CALENDAR_CLIENT_SECRET"]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/* ---------------- OAuth ---------------- */

const signState = (c: GoogleCredentials, userId: string, payload: string) =>
  createHmac("sha256", c.clientSecret)
    .update(`168-calendar-state:${userId}:${payload}`)
    .digest("base64url");

/**
 * The state is signed for one user: a link carrying somebody else's code can't
 * connect a victim's data to the attacker's calendar.
 */
export function createState(c: GoogleCredentials, userId: string, now = Date.now()): string {
  const payload = `${now + STATE_TTL_MS}.${randomBytes(12).toString("base64url")}`;
  return `${payload}.${signState(c, userId, payload)}`;
}

export function isValidState(
  c: GoogleCredentials,
  userId: string,
  state: string,
  now = Date.now(),
): boolean {
  const cut = state.lastIndexOf(".");
  if (cut < 0) return false;
  const payload = state.slice(0, cut);
  return (
    safeEqual(state.slice(cut + 1), signState(c, userId, payload)) &&
    Number(payload.split(".")[0]) > now
  );
}

export function authorizationUrl(c: GoogleCredentials, origin: string, state: string): string {
  return `${AUTH_URL}?${new URLSearchParams({
    client_id: c.clientId,
    redirect_uri: origin + CALLBACK_PATH,
    response_type: "code",
    scope: CALENDAR_SCOPE,
    access_type: "offline",
    prompt: "consent",
    state,
  })}`;
}

async function tokenRequest(c: GoogleCredentials, params: Record<string, string>, f: Fetch) {
  const res = await f(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: c.clientId,
      client_secret: c.clientSecret,
      ...params,
    }).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (body["error"] === "invalid_grant") throw new GoogleAccessRevokedError("invalid_grant");
    throw new GoogleApiError(res.status, String(body["error"] ?? "token"));
  }
  return body;
}

export async function exchangeCode(
  c: GoogleCredentials,
  code: string,
  origin: string,
  f: Fetch = fetch,
): Promise<{ accessToken: string; refreshToken: string } | null> {
  const body = await tokenRequest(
    c,
    { grant_type: "authorization_code", code, redirect_uri: origin + CALLBACK_PATH },
    f,
  );
  const scopes = String(body["scope"] ?? "").split(" ");
  if (!scopes.includes(CALENDAR_SCOPE)) return null;
  const accessToken = body["access_token"];
  const refreshToken = body["refresh_token"];
  return typeof accessToken === "string" && typeof refreshToken === "string"
    ? { accessToken, refreshToken }
    : null;
}

export async function refreshAccessToken(
  c: GoogleCredentials,
  refreshToken: string,
  f: Fetch = fetch,
): Promise<string> {
  const body = await tokenRequest(
    c,
    { grant_type: "refresh_token", refresh_token: refreshToken },
    f,
  );
  if (typeof body["access_token"] !== "string") throw new GoogleApiError(200, "no access token");
  return body["access_token"];
}

export async function revokeToken(token: string, f: Fetch = fetch): Promise<void> {
  await f(REVOKE_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/* ---------------- Calendar API ---------------- */

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function api<T>(
  accessToken: string,
  method: string,
  path: string,
  body: unknown,
  f: Fetch,
  retryMs = 1000,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await f(API + path, {
      method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T;

    const error = (await res.json().catch(() => null)) as {
      error?: { errors?: { reason?: string }[] };
    } | null;
    const reason = error?.error?.errors?.[0]?.reason ?? "";
    const busy =
      res.status === 429 || res.status >= 500 || /rateLimitExceeded|quotaExceeded/i.test(reason);
    if (!busy || attempt >= 2) throw new GoogleApiError(res.status, reason);
    await wait(retryMs * 2 ** attempt);
  }
}

const isGone = (e: unknown) =>
  e instanceof GoogleApiError && (e.status === 404 || e.status === 410);

export async function createCalendar(
  accessToken: string,
  timeZone: string,
  f: Fetch = fetch,
): Promise<string> {
  const created = await api<{ id: string }>(
    accessToken,
    "POST",
    "",
    { summary: "168", description: "Tus actividades y tareas de 168.", timeZone },
    f,
  );
  return created.id;
}

export async function calendarExists(accessToken: string, id: string, f: Fetch = fetch) {
  try {
    await api(accessToken, "GET", `/${encodeURIComponent(id)}`, undefined, f);
    return true;
  } catch (e) {
    if (isGone(e)) return false;
    throw e;
  }
}

export async function deleteCalendar(accessToken: string, id: string, f: Fetch = fetch) {
  try {
    await api(accessToken, "DELETE", `/${encodeURIComponent(id)}`, undefined, f);
  } catch (e) {
    if (!isGone(e)) throw e;
  }
}

async function listEvents(accessToken: string, base: string, f: Fetch): Promise<GoogleEvent[]> {
  const out: GoogleEvent[] = [];
  let pageToken: string | undefined;
  do {
    const query = new URLSearchParams({
      maxResults: "2500",
      privateExtendedProperty: "app=168",
      fields: "nextPageToken,items(id,recurringEventId,extendedProperties/private)",
      ...(pageToken ? { pageToken } : {}),
    });
    const page = await api<{ items?: GoogleEvent[]; nextPageToken?: string }>(
      accessToken,
      "GET",
      `${base}?${query}`,
      undefined,
      f,
    );
    out.push(...(page.items ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return out;
}

async function saveEvent(
  accessToken: string,
  base: string,
  event: GoogleEvent,
  exists: boolean,
  f: Fetch,
) {
  const update = () =>
    api(accessToken, "PUT", `${base}/${event.id}`, { ...event, status: "confirmed" }, f);
  if (exists) return update();
  try {
    return await api(accessToken, "POST", base, event, f);
  } catch (e) {
    /* The id was used before (Google keeps deleted events): bring it back. */
    if (e instanceof GoogleApiError && e.status === 409) return update();
    throw e;
  }
}

/** Runs one sync. `more` is true when there are changes left for another run. */
export async function syncCalendar(
  input: {
    accessToken: string;
    calendarId: string;
    timeZone: string;
    store: Pick<Store, "activities" | "tasks">;
    now?: Date;
  },
  f: Fetch = fetch,
): Promise<{ more: boolean }> {
  const { accessToken, calendarId, timeZone, store, now } = input;
  const base = `/${encodeURIComponent(calendarId)}/events`;

  let existing: GoogleEvent[];
  try {
    existing = await listEvents(accessToken, base, f);
  } catch (e) {
    if (isGone(e)) throw new CalendarMissingError();
    throw e;
  }

  const plan = planSync(store, existing, timeZone, todayIn(timeZone, now));
  const jobs: (() => Promise<unknown>)[] = [
    ...plan.remove.map((id) => async () => {
      try {
        await api(accessToken, "DELETE", `${base}/${id}`, undefined, f);
      } catch (e) {
        if (!isGone(e)) throw e;
      }
    }),
    ...plan.upsert.map(
      ({ event, exists }) =>
        () =>
          saveEvent(accessToken, base, event, exists, f),
    ),
  ];
  const batch = jobs.slice(0, MAX_WRITES);
  for (let i = 0; i < batch.length; i += PARALLEL) {
    await Promise.all(batch.slice(i, i + PARALLEL).map((job) => job()));
  }
  return { more: jobs.length > batch.length };
}
