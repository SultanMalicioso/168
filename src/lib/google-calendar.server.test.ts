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
import { undoChanges, type GoogleChanges } from "./google-calendar-undo";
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
        /* Google answers with the offset. */
        items: items.slice(from, from + 2).map((e) => ({
          ...e,
          start: "dateTime" in e.start ? { dateTime: `${e.start.dateTime}Z` } : e.start,
          end: "dateTime" in e.end ? { dateTime: `${e.end.dateTime}Z` } : e.end,
        })),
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
    if (method === "PATCH") {
      const time = (t: object) =>
        Object.fromEntries(Object.entries(t).filter(([, v]) => v !== null));
      const old = events.get(id!)!;
      /* Google answers this to clearing something the event doesn't have. */
      const clearsNothing = (next: object = {}, now: object = {}) =>
        Object.entries(next).some(([k, v]) => v === null && !(k in now));
      if (
        clearsNothing(body.start, old.start) ||
        clearsNothing(body.end, old.end) ||
        clearsNothing(body.extendedProperties.private, old.extendedProperties?.private)
      ) {
        return json(400, { error: { message: "Required", errors: [{ reason: "required" }] } });
      }
      const mark = { ...old.extendedProperties?.private, ...body.extendedProperties.private };
      const merged = {
        ...old,
        ...body,
        ...(body.start ? { start: time(body.start), end: time(body.end) } : {}),
        extendedProperties: { private: time(mark) },
      };
      events.set(id!, merged as GoogleEvent);
      return json(200, merged);
    }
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
    userEdits: (name: string, change: object) =>
      events.set(named(name).id, { ...named(name), ...change }),
    userAdds: (e: GoogleEvent) => events.set(e.id, e),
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
const undone = (store: unknown, changes: Partial<GoogleChanges>) =>
  undoChanges(store as Store, { removed: nothing, updated: nothing, ...changes }) as never;

describe("syncCalendar", () => {
  it("copies everything once and repeating it writes nothing", async () => {
    const g = fakeGoogle();
    const me = account([activity], tasks(4));
    assert.deepEqual(await me.run(g), {
      more: false,
      removed: nothing,
      updated: nothing,
      created: nothing,
    });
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
    assert.deepEqual(await me.run(g), {
      more: true,
      removed: nothing,
      updated: nothing,
      created: nothing,
    });
    assert.deepEqual(await me.run(g), {
      more: false,
      removed: nothing,
      updated: nothing,
      created: nothing,
    });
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

    me.state.store = undone(me.state.store, { removed });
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
    me.state.store = undone(me.state.store, { removed });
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

describe("changes made in Google", () => {
  const utc = (day: string, start: string, end: string) => ({
    start: { dateTime: `${day}T${start}:00`, timeZone: "UTC" },
    end: { dateTime: `${day}T${end}:00`, timeZone: "UTC" },
  });
  const shown = (g: ReturnType<typeof fakeGoogle>) =>
    g.live().map((e) => [e.summary, "dateTime" in e.start && e.start.dateTime.slice(11, 16)]);

  it("bring them to 168 once, keep the event's color, and can be undone", async () => {
    const g = fakeGoogle();
    const me = account([activity], tasks(1));
    await me.run(g);
    g.userEdits("Tarea 0", {
      summary: "Dentista",
      colorId: "5",
      ...utc("2026-12-29", "15:00", "16:00"),
    });
    const { updated, removed } = await me.run(g);
    assert.deepEqual(removed, nothing);
    assert.deepEqual(updated.tasks, tasks(1));
    const [t] = me.state.store.tasks;
    assert.deepEqual([t.name, t.dueDate, t.startTime], ["Dentista", "2026-12-29", "15:00"]);
    assert.equal((g.live()[1] as unknown as { colorId: string }).colorId, "5");

    g.writes.length = 0;
    assert.deepEqual((await me.run(g)).updated, nothing);
    assert.deepEqual(g.writes, []);

    me.state.store = undone(me.state.store, { updated });
    for (let i = 0; i < 2; i++) assert.deepEqual((await me.run(g)).updated, nothing);
    assert.deepEqual(shown(g), [
      ["Leer", "08:00"],
      ["Tarea 0", false],
    ]);
  });

  it("moving a series replaces its event, and undoing it puts the old one back", async () => {
    const g = fakeGoogle();
    const me = account([activity]);
    await me.run(g);
    g.userEdits("Leer", utc("2026-12-21", "20:00", "21:00"));
    const { updated } = await me.run(g);
    assert.equal(me.state.store.activities[0].startTime, "20:00");
    for (let i = 0; i < 2; i++)
      assert.deepEqual(await me.run(g), {
        more: false,
        removed: nothing,
        updated: nothing,
        created: nothing,
      });
    assert.deepEqual(shown(g), [["Leer", "20:00"]]);
    me.state.store = undone(me.state.store, { updated });
    for (let i = 0; i < 2; i++)
      assert.deepEqual(await me.run(g), {
        more: false,
        removed: nothing,
        updated: nothing,
        created: nothing,
      });
    assert.deepEqual(shown(g), [["Leer", "08:00"]]);
  });

  for (const [what, change, time] of [
    ["renamed", { summary: "Novela" }, "08:00"],
    ["moved", utc("2026-12-28", "20:00", "21:00"), "20:00"],
  ] as const) {
    it(`a series ${what} from a date on ends up as a single one`, async () => {
      const g = fakeGoogle();
      const me = account([activity]);
      await me.run(g);
      const whole = g.live()[0];
      g.userEnds("Leer", "20261227T235959Z");
      g.userAdds({
        ...whole,
        ...utc("2026-12-28", "08:00", "09:00"),
        ...change,
        id: `${whole.id}_R20261228T080000`,
      });
      const { updated, removed } = await me.run(g);
      assert.deepEqual([removed, updated.activities.length], [nothing, 1]);
      const name = "summary" in change ? change.summary : "Leer";
      assert.deepEqual(shown(g), [[name, time]]);
      assert.deepEqual(g.live()[0].recurrence, ["RRULE:FREQ=WEEKLY;BYDAY=MO"]);
      assert.deepEqual(await me.run(g), {
        more: false,
        removed: nothing,
        updated: nothing,
        created: nothing,
      });
    });
  }
});

describe("events created in Google", () => {
  const mine = {
    id: "7i7p8hr2ik19tbe1f2ohcsve9v",
    summary: "dormir",
    description: "Sin <b>celular</b>",
    colorId: "5",
    attendees: [{ email: "a@example.com" }],
    start: { dateTime: "2026-12-23T02:15:00", timeZone: "UTC" },
    end: { dateTime: "2026-12-23T11:45:00", timeZone: "UTC" },
    recurrence: ["RRULE:FREQ=DAILY"],
  };
  const created = async (event: object = mine) => {
    const g = fakeGoogle();
    const me = account([activity]);
    await me.run(g);
    g.writes.length = 0;
    g.userAdds(event as GoogleEvent);
    return { g, me, result: await me.run(g) };
  };

  it("come to 168 once and stay as the user made them", async () => {
    const { g, me, result } = await created();
    assert.deepEqual(
      result.created.activities.map((a) => a.name),
      ["dormir"],
    );
    assert.deepEqual(g.writes, ["PATCH"]);
    const { extendedProperties, ...rest } = g.live().find((e) => e.id === mine.id)!;
    assert.deepEqual(rest, mine);
    assert.equal(extendedProperties.private["app"], "168");
    g.writes.length = 0;
    assert.deepEqual((await me.run(g)).created, nothing);
    assert.deepEqual([g.writes, me.state.store.activities.length], [[], 2]);
  });

  it("follow changes and deletions both ways from then on", async () => {
    const { g, me } = await created();
    g.userEdits("dormir", { summary: "Siesta" });
    assert.equal((await me.run(g)).updated.activities.length, 1);
    assert.equal(me.state.store.activities[1].name, "Siesta");

    me.state.store = {
      ...me.state.store,
      activities: me.state.store.activities.map((a) =>
        a.name === "Siesta" ? { ...a, startTime: "03:00" } : a,
      ),
    };
    await me.run(g);
    const moved = g.live().find((e) => e.summary === "Siesta")!;
    assert.equal(moved.id, mine.id);
    /* Still from the day the user chose, not from that week's Monday. */
    assert.equal("dateTime" in moved.start && moved.start.dateTime, "2026-12-23T03:00:00");

    g.userDeletes("Siesta");
    assert.equal((await me.run(g)).removed.activities.length, 1);
    assert.equal(me.state.store.activities.length, 1);
  });

  it("deleting them in 168 deletes them in Google, and they don't come back", async () => {
    const { g, me } = await created();
    me.state.store = { ...me.state.store, activities: [activity] };
    for (let i = 0; i < 2; i++) assert.deepEqual((await me.run(g)).created, nothing);
    assert.deepEqual(
      g.live().map((e) => e.summary),
      ["Leer"],
    );
  });

  it("a run that broke before marking the event doesn't bring it twice", async () => {
    const { g, me } = await created();
    g.userAdds(mine as unknown as GoogleEvent);
    assert.deepEqual((await me.run(g)).created, nothing);
    assert.equal(me.state.store.activities.length, 2);
    assert.equal(g.live().length, 2);
    g.writes.length = 0;
    await me.run(g);
    assert.deepEqual(g.writes, []);
  });

  it("an event Google won't let 168 mark doesn't stop the rest", async (t) => {
    t.mock.method(console, "error", () => undefined);
    const g = fakeGoogle();
    const me = account([activity]);
    g.userAdds(mine as unknown as GoogleEvent);
    const f = (async (url, init) =>
      init?.method === "PATCH"
        ? json(400, { error: { errors: [{ reason: "required" }] } })
        : g.f(url, init)) as typeof fetch;
    const { created, more } = await me.run({ ...g, f });
    assert.deepEqual([created.activities.length, more], [1, false]);
    assert.ok(g.live().some((e) => e.summary === "Leer"));
    /* Retried, without bringing it again. */
    assert.deepEqual((await me.run(g)).created, nothing);
    assert.equal(g.live().find((e) => e.id === mine.id)!.extendedProperties.private["app"], "168");
  });

  it("the second half of a series split before 168 saw it ends up as one event", async () => {
    const { g, me } = await created({ ...mine, id: "aaaaa_R20261223T021500" });
    for (let i = 0; i < 2; i++) await me.run(g);
    assert.deepEqual(
      g.live().map((e) => e.summary),
      ["Leer", "dormir"],
    );
    assert.equal(me.state.store.activities.length, 2);
  });
});

describe("essential activities", () => {
  const google = (g: ReturnType<typeof fakeGoogle>) => g.live().map((e) => e.summary);
  const mark = (me: ReturnType<typeof account>, essential: boolean) => {
    me.state.store = {
      ...me.state.store,
      activities: me.state.store.activities.map((a) => ({ ...a, essential })),
    };
  };

  it("leave Google but stay in 168, and come back when unmarked", async () => {
    const g = fakeGoogle();
    const me = account([activity], tasks(1));
    await me.run(g);
    assert.deepEqual(google(g), ["Leer", "Tarea 0"]);

    mark(me, true);
    for (let i = 0; i < 2; i++) {
      const { removed, updated, created } = await me.run(g);
      assert.deepEqual([removed, updated, created], [nothing, nothing, nothing]);
      assert.deepEqual(google(g), ["Tarea 0"]);
      assert.equal(me.state.store.activities.length, 1);
    }

    mark(me, false);
    assert.deepEqual((await me.run(g)).removed, nothing);
    assert.deepEqual(google(g).sort(), ["Leer", "Tarea 0"]);
    g.writes.length = 0;
    await me.run(g);
    assert.deepEqual(g.writes, []);
  });

  for (const linked of [true, false]) {
    it(`also if created in Google, ${linked ? "linked" : "not linked yet"}`, async (t) => {
      t.mock.method(console, "error", () => undefined);
      const g = fakeGoogle();
      const me = account([]);
      g.userAdds({
        id: "7i7p8hr2ik19tbe1f2ohcsve9v",
        summary: "dormir",
        start: { dateTime: "2026-12-23T02:15:00", timeZone: "UTC" },
        end: { dateTime: "2026-12-23T11:45:00", timeZone: "UTC" },
        recurrence: ["RRULE:FREQ=DAILY"],
      } as unknown as GoogleEvent);
      const refuses = (async (url, init) =>
        init?.method === "PATCH" ? json(400, {}) : g.f(url, init)) as typeof fetch;
      await me.run(linked ? g : { ...g, f: refuses });
      assert.equal(!!g.live()[0].extendedProperties?.private["app"], linked);

      mark(me, true);
      for (let i = 0; i < 2; i++) {
        const { removed, created } = await me.run(g);
        assert.deepEqual([removed, created, google(g)], [nothing, nothing, []]);
        assert.equal(me.state.store.activities.length, 1);
      }

      mark(me, false);
      await me.run(g);
      assert.deepEqual(google(g), ["dormir"]);
    });
  }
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
