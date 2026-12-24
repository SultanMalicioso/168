import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  authorizationUrl,
  CALENDAR_SCOPE,
  CalendarMissingError,
  createState,
  exchangeCode,
  GoogleAccessRevokedError,
  isValidState,
  refreshAccessToken,
  syncCalendar,
} from "./google-calendar.server";
import type { GoogleEvent } from "./google-calendar-plan";
import type { Activity, Task } from "./time-store";

const creds = { clientId: "id", clientSecret: "secret" };
const json = (status: number, body: unknown) => Response.json(body, { status });

/** In-memory calendar: like Google, it keeps deleted ids (409 on reuse, 410 on delete). */
function fakeGoogle() {
  const events = new Map<string, GoogleEvent>();
  const writes: string[] = [];
  let missing = false;
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const id = /\/events\/([^/]+)$/.exec(url.pathname)?.[1];
    if (missing) return json(404, {});
    if (method === "GET") {
      const items = [...events.values()].filter((e) => e.status !== "cancelled");
      /* Two events per page. */
      const from = Number(url.searchParams.get("pageToken") ?? 0);
      return json(200, {
        items: items.slice(from, from + 2),
        ...(from + 2 < items.length ? { nextPageToken: String(from + 2) } : {}),
      });
    }
    writes.push(method);
    if (method === "DELETE") {
      const e = events.get(id!);
      if (!e || e.status === "cancelled") return json(410, {});
      events.set(id!, { ...e, status: "cancelled" });
      return new Response(null, { status: 204 });
    }
    const body = JSON.parse(String(init?.body)) as GoogleEvent;
    if (method === "POST" && events.has(body.id)) return json(409, {});
    events.set(body.id, body);
    return json(200, body);
  }) as typeof fetch;
  return {
    f,
    writes,
    live: () => [...events.values()].filter((e) => e.status !== "cancelled"),
    dropCalendar: () => (missing = true),
  };
}

const activity: Activity = {
  id: "a1",
  name: "Leer",
  hoursPerDay: 1,
  daysPerWeek: 1,
  dayIndices: [0],
  color: "red",
  category: "ocio",
  permanent: true,
  weekStart: "2026-12-21",
  startTime: "08:00",
};
const tasks = (n: number): Task[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `t${i}`,
    name: `Tarea ${i}`,
    status: "pending",
    priority: "low",
    dueDate: "2026-12-30",
    createdAt: 1,
  }));

const run = (g: ReturnType<typeof fakeGoogle>, a: Activity[], t: Task[]) =>
  syncCalendar(
    {
      accessToken: "x",
      calendarId: "cal@group.calendar.google.com",
      timeZone: "UTC",
      store: { activities: a, tasks: t },
      now: new Date("2026-12-23T12:00:00Z"),
    },
    g.f,
  );

describe("syncCalendar", () => {
  it("copies everything once and repeating it writes nothing", async () => {
    const g = fakeGoogle();
    assert.deepEqual(await run(g, [activity], tasks(4)), { more: false });
    assert.equal(g.live().length, 5);
    g.writes.length = 0;
    await run(g, [activity], tasks(4));
    assert.deepEqual(g.writes, []);
  });

  it("brings back an event whose id was deleted before", async () => {
    const g = fakeGoogle();
    await run(g, [activity], []);
    await run(g, [], []);
    assert.equal(g.live().length, 0);
    await run(g, [activity], []);
    assert.deepEqual(
      g.live().map((e) => [e.summary, e.status]),
      [["Leer", "confirmed"]],
    );
  });

  it("splits a big copy in several runs", async () => {
    const g = fakeGoogle();
    assert.deepEqual(await run(g, [], tasks(200)), { more: true });
    assert.deepEqual(await run(g, [], tasks(200)), { more: false });
    assert.equal(g.live().length, 200);
  });

  it("tells apart a deleted calendar", async () => {
    const g = fakeGoogle();
    g.dropCalendar();
    await assert.rejects(run(g, [activity], []), CalendarMissingError);
  });
});

describe("OAuth", () => {
  it("only asks for the calendar 168 creates", () => {
    const url = new URL(authorizationUrl(creds, "https://168.test", "s"));
    assert.equal(url.searchParams.get("scope"), CALENDAR_SCOPE);
    assert.equal(url.searchParams.get("redirect_uri"), "https://168.test/auth/google-calendar");
    assert.equal(url.searchParams.get("access_type"), "offline");
  });

  it("accepts a state only from the same user, untouched and in time", () => {
    const state = createState(creds, "u1", 1000);
    assert.equal(isValidState(creds, "u1", state, 2000), true);
    assert.equal(isValidState(creds, "u2", state, 2000), false);
    assert.equal(isValidState(creds, "u1", `9${state}`, 2000), false);
    assert.equal(isValidState(creds, "u1", state, 1000 + 11 * 60_000), false);
    assert.equal(isValidState(creds, "u1", "nada", 2000), false);
  });

  it("refuses a connection without the calendar permission", async () => {
    const reply = (scope: string) =>
      (async () =>
        json(200, { access_token: "a", refresh_token: "r", scope })) as unknown as typeof fetch;
    assert.equal(await exchangeCode(creds, "c", "https://168.test", reply("openid")), null);
    assert.deepEqual(await exchangeCode(creds, "c", "https://168.test", reply(CALENDAR_SCOPE)), {
      accessToken: "a",
      refreshToken: "r",
    });
  });

  it("recognizes revoked access", async () => {
    const f = (async () => json(400, { error: "invalid_grant" })) as unknown as typeof fetch;
    await assert.rejects(refreshAccessToken(creds, "r", f), GoogleAccessRevokedError);
  });
});
