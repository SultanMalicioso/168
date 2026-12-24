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
  StoreChangedError,
  syncCalendar,
} from "./google-calendar.server";
import type { GoogleEvent } from "./google-calendar-plan";
import { restoreRemoved } from "./google-calendar-undo";
import type { Activity, Store, Task } from "./time-store";

const creds = { clientId: "id", clientSecret: "secret" };
const json = (status: number, body: unknown) => Response.json(body, { status });

/** In-memory calendar: like Google, it keeps deleted ids (409 on reuse, 410 on delete). */
function fakeGoogle() {
  const events = new Map<string, GoogleEvent>();
  const writes: string[] = [];
  const hidden = new Set<string>();
  let missing = false;
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const id = /\/events\/([^/]+)$/.exec(url.pathname)?.[1];
    if (missing) return json(404, {});
    if (method === "GET" && id) return events.has(id) ? json(200, events.get(id)) : json(404, {});
    if (method === "GET") {
      const items = [...events.values()].filter(
        (e) => e.status !== "cancelled" && !hidden.has(e.id),
      );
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
  const named = (summary: string) => [...events.values()].find((e) => e.summary === summary)!;
  return {
    f,
    userDeletes: (name: string) =>
      events.set(named(name).id, { ...named(name), status: "cancelled" }),
    userEnds: (name: string, until: string) =>
      events.set(named(name).id, {
        ...named(name),
        recurrence: [`RRULE:FREQ=WEEKLY;UNTIL=${until};BYDAY=MO`],
      }),
    hideFromList: (name: string) => hidden.add(named(name).id),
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

/** The account's side: what the app stores and what the last sync remembered. */
function account(activities: Activity[], tasks: Task[] = []) {
  const state = {
    store: { goals: [], activities, tasks },
    known: null as string[] | null,
    changedMeanwhile: false,
  };
  const run = (g: ReturnType<typeof fakeGoogle>) =>
    syncCalendar(
      {
        accessToken: "x",
        calendarId: "cal@group.calendar.google.com",
        timeZone: "UTC",
        store: state.store,
        known: state.known,
        saveStore: async (store) => {
          if (state.changedMeanwhile) throw new StoreChangedError();
          state.store = store;
        },
        saveKnown: async (ids) => {
          state.known = ids;
        },
        now: new Date("2026-12-23T12:00:00Z"),
      },
      g.f,
    );
  return { state, run };
}
const nothing = { tasks: [], activities: [] };

describe("syncCalendar", () => {
  it("copies everything once and repeating it writes nothing", async () => {
    const g = fakeGoogle();
    const me = account([activity], tasks(4));
    assert.deepEqual(await me.run(g), { more: false, removed: nothing });
    assert.equal(g.live().length, 5);
    g.writes.length = 0;
    await me.run(g);
    assert.deepEqual(g.writes, []);
  });

  it("brings back an event whose id was deleted before", async () => {
    const g = fakeGoogle();
    const me = account([activity]);
    await me.run(g);
    me.state.store = { ...me.state.store, activities: [] };
    await me.run(g);
    assert.equal(g.live().length, 0);
    me.state.store = { ...me.state.store, activities: [activity] };
    assert.deepEqual((await me.run(g)).removed, nothing);
    assert.deepEqual(
      g.live().map((e) => [e.summary, e.status]),
      [["Leer", "confirmed"]],
    );
  });

  it("splits a big copy in several runs", async () => {
    const g = fakeGoogle();
    const me = account([], tasks(200));
    assert.deepEqual(await me.run(g), { more: true, removed: nothing });
    assert.deepEqual(await me.run(g), { more: false, removed: nothing });
    assert.equal(g.live().length, 200);
  });

  it("tells apart a deleted calendar", async () => {
    const g = fakeGoogle();
    const me = account([activity]);
    await me.run(g);
    g.dropCalendar();
    await assert.rejects(me.run(g), CalendarMissingError);
    assert.equal(me.state.store.activities.length, 1);
  });

  it("deletes in 168 what was deleted in Google, and undoing it brings it back", async () => {
    const g = fakeGoogle();
    const me = account([activity], tasks(2));
    await me.run(g);
    g.userDeletes("Leer");
    g.userDeletes("Tarea 1");
    const { removed } = await me.run(g);
    assert.deepEqual(removed, {
      activities: [activity],
      tasks: [{ id: "t1", name: "Tarea 1" }],
    });
    assert.deepEqual(me.state.store.activities, []);
    assert.deepEqual(
      me.state.store.tasks.map((t) => !!t.deletedAt),
      [false, true],
    );
    assert.deepEqual((await me.run(g)).removed, nothing);
    assert.equal(g.live().length, 1);

    me.state.store = restoreRemoved(me.state.store as unknown as Store, removed) as never;
    assert.deepEqual((await me.run(g)).removed, nothing);
    assert.deepEqual((await me.run(g)).removed, nothing);
    assert.equal(g.live().length, 3);
    assert.equal(me.state.store.activities.length, 1);
  });

  it("undoing a series ended in Google writes it whole again", async () => {
    const g = fakeGoogle();
    const me = account([activity]);
    await me.run(g);
    g.userEnds("Leer", "20261220T235959Z");
    const { removed } = await me.run(g);
    assert.equal(removed.activities.length, 1);
    /* Its past stays there. */
    await me.run(g);
    assert.equal(g.live().length, 1);
    me.state.store = restoreRemoved(me.state.store as unknown as Store, removed) as never;
    for (let i = 0; i < 2; i++) assert.deepEqual((await me.run(g)).removed, nothing);
    assert.deepEqual(g.live()[0].recurrence, ["RRULE:FREQ=WEEKLY;BYDAY=MO"]);
  });

  it("never deletes for a list that comes back incomplete", async () => {
    const g = fakeGoogle();
    const me = account([activity], tasks(3));
    await me.run(g);
    g.hideFromList("Leer");
    assert.deepEqual((await me.run(g)).removed, nothing);
    assert.equal(me.state.store.activities.length, 1);
  });

  it("changes nothing if the account's data changed meanwhile", async () => {
    const g = fakeGoogle();
    const me = account([activity], tasks(1));
    await me.run(g);
    g.userDeletes("Leer");
    me.state.changedMeanwhile = true;
    g.writes.length = 0;
    await assert.rejects(me.run(g), StoreChangedError);
    assert.deepEqual(g.writes, []);
    me.state.changedMeanwhile = false;
    assert.equal((await me.run(g)).removed.activities.length, 1);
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
