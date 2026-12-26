import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyDeletions,
  applyEdits,
  desiredEvents,
  eventIdOf,
  findDeletions,
  importEvents,
  planSync,
  todayIn,
} from "./google-calendar-plan";
import type { GoogleEvent } from "./google-calendar-plan";
import type { Activity, Task } from "./time-store";

const TZ = "America/Argentina/Buenos_Aires";
/** A Wednesday; its week starts on Monday 2026-12-21. */
const TODAY = "2026-12-23";

const activity = (over: Partial<Activity> = {}): Activity => ({
  id: "a1",
  name: "Gimnasio",
  hoursPerDay: 1,
  daysPerWeek: 2,
  dayIndices: [0, 2],
  color: "red",
  category: "deporte",
  permanent: true,
  weekStart: "2026-12-07",
  startTime: "08:00",
  ...over,
});
const task = (over: Partial<Task> = {}): Task => ({
  id: "t1",
  name: "Entregar",
  status: "pending",
  priority: "medium",
  dueDate: "2026-12-24",
  createdAt: 1,
  ...over,
});
const events = (activities: Activity[], tasks: Task[] = []) =>
  desiredEvents({ activities, tasks }, TZ, TODAY);

describe("activities", () => {
  it("a permanent one repeats every week from its first day", () => {
    const [e, ...rest] = events([activity()]);
    assert.equal(rest.length, 0);
    assert.deepEqual(e.start, { dateTime: "2026-12-07T08:00:00", timeZone: TZ });
    assert.deepEqual(e.end, { dateTime: "2026-12-07T09:00:00", timeZone: TZ });
    assert.deepEqual(e.recurrence, ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE"]);
  });

  it("one week only: one event per day, so each can be deleted on its own", () => {
    const list = events([activity({ permanent: false, weekStart: "2026-12-28" })]);
    assert.deepEqual(
      list.map((e) => [e.recurrence, (e.start as { dateTime: string }).dateTime]),
      [
        [undefined, "2026-12-28T08:00:00"],
        [undefined, "2026-12-30T08:00:00"],
      ],
    );
    const [single] = events([
      activity({ permanent: false, weekStart: "2026-12-28", dayIndices: [4] }),
    ]);
    assert.equal(single.recurrence, undefined);
    assert.deepEqual(single.start, { dateTime: "2027-01-01T08:00:00", timeZone: TZ });
  });

  it("splits days with their own start time", () => {
    const list = events([activity({ dayStartTimes: { "2": "19:30" } })]);
    assert.deepEqual(
      list.map((e) => [e.recurrence?.[0], (e.start as { dateTime: string }).dateTime]),
      [
        ["RRULE:FREQ=WEEKLY;BYDAY=MO", "2026-12-07T08:00:00"],
        ["RRULE:FREQ=WEEKLY;BYDAY=WE", "2026-12-09T19:30:00"],
      ],
    );
  });

  it("runs past midnight into the next day", () => {
    const [e] = events([activity({ startTime: "23:00", hoursPerDay: 8, dayIndices: [6] })]);
    assert.deepEqual(e.end, { dateTime: "2026-12-14T07:00:00", timeZone: TZ });
  });

  it("skips the ones without time or duration, and past weeks", () => {
    assert.deepEqual(
      events([
        activity({ startTime: undefined }),
        activity({ hoursPerDay: 0 }),
        activity({ permanent: false, weekStart: "2026-12-14" }),
      ]),
      [],
    );
  });
});

describe("essential activities", () => {
  it("have no events, with a general time or one per day", () => {
    const daily = { essential: true, dayStartTimes: { "2": "10:00" } };
    assert.deepEqual(events([activity(daily)]), []);
    assert.deepEqual(events([activity({ ...daily, permanent: false, weekStart: TODAY })]), []);
  });

  it("don't affect the others, nor the tasks", () => {
    const list = events(
      [activity({ essential: true }), activity({ id: "a2", name: "Leer", essential: false })],
      [task()],
    );
    assert.deepEqual(
      list.map((e) => e.summary),
      ["Leer", "Entregar"],
    );
  });
});

describe("tasks", () => {
  it("all day without a time, at its time otherwise", () => {
    assert.deepEqual(events([], [task()])[0].end, { date: "2026-12-25" });
    const timed = (over: Partial<Task>) => {
      const e = events([], [task(over)])[0];
      return [e.start, e.end].map((x) => (x as { dateTime: string }).dateTime.slice(11, 16));
    };
    assert.deepEqual(timed({ dueTime: "18:00" }), ["18:00", "18:30"]);
    assert.deepEqual(timed({ startTime: "10:00", estimatedMinutes: 45 }), ["10:00", "10:45"]);
    assert.deepEqual(timed({ startTime: "10:00", dueTime: "12:00" }), ["10:00", "12:00"]);
  });

  it("marks completed ones and skips trashed, archived and undated", () => {
    assert.equal(events([], [task({ status: "completed" })])[0].summary, "✓ Entregar");
    assert.deepEqual(
      events(
        [],
        [
          task({ deletedAt: 1 }),
          task({ id: "t2", archived: true }),
          task({ id: "t3", dueDate: undefined }),
          task({ id: "t4", dueDate: "2026-02-31x" }),
        ],
      ),
      [],
    );
  });

  it("includes the legacy tasks inside activities once", () => {
    const t = task();
    assert.equal(events([activity({ startTime: undefined, tasks: [t] })], [t]).length, 1);
  });
});

describe("planSync", () => {
  const plan = (
    activities: Activity[],
    tasks: Task[],
    existing: ReturnType<typeof events>,
    today = TODAY,
  ) => planSync({ activities, tasks }, existing, TZ, new Date(`${today}T15:00:00Z`));

  it("does nothing when the calendar is up to date", () => {
    const existing = events([activity()], [task()]);
    assert.deepEqual(plan([activity()], [task()], existing), {
      upsert: [],
      remove: [],
      keep: existing.map((e) => e.id),
    });
  });

  it("updates in place what changed", () => {
    const p = plan([], [task({ name: "Otro" })], events([], [task()]));
    assert.deepEqual(
      p.upsert.map((u) => [u.event.id, u.exists]),
      [[eventIdOf("t:t1"), true]],
    );
    assert.deepEqual(p.remove, []);
  });

  it("removes what is no longer planned", () => {
    const existing = events([activity()], [task()]);
    assert.equal(plan([], [], existing).remove.length, 2);
  });

  it("keeps finished events as history unless the task was deleted", () => {
    const old = events([], [task({ dueDate: "2026-12-22" })]);
    assert.deepEqual(plan([], [], old).remove, []);
    assert.equal(plan([], [task({ dueDate: "2026-12-22", deletedAt: 1 })], old).remove.length, 1);

    const week = activity({ permanent: false, weekStart: "2026-12-21" });
    const thisWeek = events([week]);
    assert.equal(plan([], [], thisWeek).remove.length, 2);
    assert.deepEqual(plan([week], [], thisWeek, "2026-12-28").remove, []);
  });

  it("never touches events the user added or changed inside a series", () => {
    const [series] = events([activity()]);
    const own = { ...series, id: "propio12345", extendedProperties: { private: {} } };
    const copied = { ...series, id: "copiado12345" };
    const occurrence = { ...series, id: `${series.id}_20261221`, recurringEventId: series.id };
    assert.deepEqual(plan([], [], [own, copied, occurrence]).remove, []);
  });

  it("uses ids Google accepts", () => {
    assert.match(eventIdOf("a:x:480"), /^[0-9a-v]{5,1024}$/);
  });
});

describe("todayIn", () => {
  it("follows the user's zone, not the server's", () => {
    const now = new Date("2026-12-24T01:00:00Z");
    assert.equal(todayIn(TZ, now), "2026-12-23");
    assert.equal(todayIn("UTC", now), "2026-12-24");
  });
});

describe("deletions made in Google", () => {
  /** Wednesday 10:00 in Buenos Aires: today's 08:00 is over, the next one is Monday. */
  const NOW = new Date("2026-12-23T13:00:00Z");
  const find = (
    a: Activity[],
    t: Task[],
    existing: ReturnType<typeof events>,
    known: string[] | null,
  ) => findDeletions({ activities: a, tasks: t }, existing, known, TZ, NOW);
  const none = { missing: [], ended: [], revived: [] };
  const until = (value: string) => {
    const [e] = events([activity()]);
    return [{ ...e, recurrence: [`RRULE:FREQ=WEEKLY;UNTIL=${value};BYDAY=MO,WE`] }];
  };

  it("counts only what was there, is still planned and is gone", () => {
    const id = eventIdOf("t:t1");
    assert.deepEqual(find([], [task()], [], [id]), { ...none, missing: [id] });
    assert.deepEqual(find([], [task()], [], null), none);
    assert.deepEqual(find([], [task()], [], []), none);
    assert.deepEqual(find([], [], [], [id]), none);
    assert.deepEqual(find([], [task()], events([], [task()]), [id]), none);
  });

  it("a series ended by the user counts once nothing is left to come", () => {
    const [{ id }] = events([activity()]);
    assert.deepEqual(find([activity()], [], until("20261223T105959Z"), [id]).ended, [id]);
    assert.deepEqual(find([activity()], [], until("20261227"), [id]).ended, [id]);
    assert.deepEqual(find([activity()], [], until("20270115T105959Z"), [id]), none);
  });

  it("a series planned again after ending it is written anew", () => {
    const [{ id }] = events([activity()]);
    assert.deepEqual(find([activity()], [], until("20261222"), []).revived, [id]);
    assert.deepEqual(find([activity()], [], until("20261222"), null), none);
  });

  it("the past of an ended series stays in Google", () => {
    const p = planSync({ activities: [], tasks: [] }, until("20261222"), TZ, NOW);
    assert.deepEqual(p, { upsert: [], remove: [], keep: [] });
  });

  it("trashes the task and removes the activity, or just the deleted day", () => {
    const store = {
      goals: [],
      activities: [
        activity({ permanent: false, weekStart: "2026-12-28", dayStartTimes: { "2": "09:00" } }),
        activity({ id: "a2" }),
        activity({ id: "a3" }),
      ],
      tasks: [task(), task({ id: "t2" })],
    };
    const { store: next, removed } = applyDeletions(
      store,
      ["t:t1", "a:a1:540:2", "a:a2:480"].map(eventIdOf),
      TZ,
      TODAY,
    );
    assert.deepEqual(
      next.tasks.map((t) => !!t.deletedAt),
      [true, false],
    );
    assert.deepEqual(
      next.activities.map((a) => [a.id, a.dayIndices, a.dayStartTimes]),
      [
        ["a1", [0], {}],
        ["a3", [0, 2], undefined],
      ],
    );
    assert.deepEqual(removed, {
      tasks: [{ id: "t1", name: "Entregar" }],
      activities: store.activities.slice(0, 2),
    });
  });
});

describe("changes made in Google", () => {
  const NOW = new Date("2026-12-23T13:00:00Z");
  /** As Google answers: with the offset, whatever 168 sent. */
  const answered = (e: GoogleEvent): GoogleEvent => {
    const time = (t: GoogleEvent["start"]) =>
      "dateTime" in t ? { ...t, dateTime: `${t.dateTime}-03:00` } : t;
    return { ...e, start: time(e.start), end: time(e.end) };
  };
  const times = (day: string, start: string, end: string, endDay = day) => ({
    start: { dateTime: `${day}T${start}:00`, timeZone: TZ },
    end: { dateTime: `${endDay}T${end}:00`, timeZone: TZ },
  });
  /** Runs the edit on the event at `index` and returns what 168 ends up with. */
  const edit = (a: Activity[], t: Task[], changes: Record<number, Partial<GoogleEvent>>) => {
    const existing = events(a, t).map((e, i) => answered({ ...e, ...changes[i] }));
    return applyEdits({ goals: [], activities: a, tasks: t }, existing, TZ, NOW);
  };
  const untouched = (r: ReturnType<typeof edit>, a: Activity[], t: Task[] = []) => {
    assert.deepEqual(r.updated, { tasks: [], activities: [] });
    assert.deepEqual([r.store.activities, r.store.tasks], [a, t]);
  };
  const schedule = (a: Activity) => [a.name, a.dayIndices, a.startTime, a.dayStartTimes];

  it("nothing changed: nothing comes back, in any kind of event", () => {
    const a = [
      activity(),
      activity({ id: "a2", dayStartTimes: { "2": "19:30" } }),
      activity({ id: "a3", permanent: false, weekStart: "2026-12-28", hoursPerDay: 1 / 3 }),
      activity({ id: "a4", startTime: "23:30", hoursPerDay: 8, dayIndices: [6] }),
      activity({ id: "a5", name: "  con espacios " }),
    ];
    const t = [
      task(),
      task({ id: "t2", dueTime: "18:00", status: "completed" }),
      task({ id: "t3", startTime: "10:00", dueTime: "12:00" }),
      task({ id: "t4", startTime: "23:50", estimatedMinutes: 45 }),
    ];
    untouched(edit(a, t, {}), a, t);
  });

  it("a weekly activity: name, time, length and days", () => {
    const { store, updated } = edit([activity()], [], {
      0: {
        summary: "Yoga",
        ...times("2026-12-08", "18:15", "19:45"),
        recurrence: ["RRULE:FREQ=WEEKLY;WKST=MO;BYDAY=TH,TU"],
      },
    });
    const [a] = store.activities;
    assert.deepEqual(schedule(a), ["Yoga", [1, 3], "18:15", undefined]);
    assert.deepEqual([a.hoursPerDay, a.daysPerWeek], [1.5, 2]);
    assert.deepEqual(updated.activities, [activity()]);
  });

  it("only the days of the event that changed", () => {
    const a = activity({ dayStartTimes: { "2": "19:30" } });
    const { store } = edit([a], [], { 1: times("2026-12-09", "20:00", "21:00") });
    assert.deepEqual(schedule(store.activities[0]), [
      "Gimnasio",
      [0, 2],
      "08:00",
      { "2": "20:00" },
    ]);
  });

  it("one day of a one-week activity moves to another day", () => {
    const a = activity({ permanent: false, weekStart: "2026-12-28" });
    const { store } = edit([a], [], { 1: times("2026-12-31", "10:00", "11:00") });
    const [b] = store.activities;
    assert.deepEqual(schedule(b), ["Gimnasio", [0, 3], "08:00", { "3": "10:00" }]);
    /* And its week, if it has a single day. */
    const single = activity({ permanent: false, weekStart: "2026-12-28", dayIndices: [0] });
    const moved = edit([single], [], { 0: times("2027-01-06", "08:00", "09:00") });
    assert.equal(moved.store.activities[0].weekStart, "2027-01-04");
    assert.deepEqual(moved.store.activities[0].dayIndices, [2]);
  });

  it("leaves alone what 168 can't represent", () => {
    const weekly = [activity()];
    for (const change of [
      { recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE"] },
      { recurrence: ["RRULE:FREQ=MONTHLY;BYDAY=1MO"] },
      { recurrence: undefined },
      { start: { date: "2026-12-07" }, end: { date: "2026-12-08" } },
    ]) {
      untouched(edit(weekly, [], { 0: { summary: "Otro", ...change } }), weekly);
    }
    const week = [activity({ permanent: false, weekStart: "2026-12-28" })];
    /* Longer just one day, onto another of its days, to another week. */
    untouched(edit(week, [], { 0: times("2026-12-28", "08:00", "10:00") }), week);
    untouched(edit(week, [], { 0: times("2026-12-30", "18:00", "19:00") }), week);
    untouched(edit(week, [], { 0: times("2027-01-04", "08:00", "09:00") }), week);
    const t = [task()];
    untouched(edit([], t, { 0: { recurrence: ["RRULE:FREQ=DAILY"] } }), [], t);
    untouched(edit([], t, { 0: { end: { date: "2026-12-27" } } }), [], t);
  });

  it("the length changes when it changed in all of its events", () => {
    const { store } = edit([activity({ permanent: false, weekStart: "2026-12-28" })], [], {
      0: times("2026-12-28", "08:00", "10:00"),
      1: times("2026-12-30", "08:00", "10:00"),
    });
    assert.equal(store.activities[0].hoursPerDay, 2);
  });

  it("tasks keep the kind of time they had", () => {
    const after = (over: Partial<Task>, change: Partial<GoogleEvent>) => {
      const t = edit([], [task(over)], { 0: change }).store.tasks[0];
      return [t.name, t.dueDate, t.startTime, t.dueTime, t.estimatedMinutes];
    };
    const at = times("2026-12-26", "15:00", "16:00");
    const day = "2026-12-26";
    assert.deepEqual(after({}, at), ["Entregar", day, "15:00", undefined, 60]);
    assert.deepEqual(after({ dueTime: "18:00" }, at), ["Entregar", day, undefined, "15:00", 60]);
    assert.deepEqual(after({ startTime: "09:00", dueTime: "10:00" }, at), [
      "Entregar",
      day,
      "15:00",
      "16:00",
      undefined,
    ]);
    assert.deepEqual(
      after({ startTime: "09:00" }, { start: { date: day }, end: { date: "2026-12-27" } }),
      ["Entregar", day, undefined, undefined, undefined],
    );
    assert.equal(after({ status: "completed" }, { summary: "✓ Listo" })[0], "Listo");
    assert.equal(after({ status: "completed" }, { summary: "Entregar" })[0], "Entregar");
    assert.equal(after({}, { summary: "" })[0], "Entregar");
  });

  it("168 wins if it changed too", () => {
    const old = answered({ ...events([], [task()])[0], summary: "Desde Google" });
    const t = [task({ name: "Desde 168" })];
    const r = applyEdits({ goals: [], activities: [], tasks: t }, [old], TZ, NOW);
    assert.deepEqual(r.store.tasks, t);
  });

  it("a series edited from a date on is an edit, not a deletion", () => {
    const [series] = events([activity()]);
    const cut = answered({
      ...series,
      recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20261227T105959Z;BYDAY=MO,WE"],
    });
    const rest = answered({
      ...series,
      id: `${series.id}_R20261228T110000`,
      ...times("2026-12-28", "20:00", "21:00"),
    });
    const store = { goals: [], activities: [activity()], tasks: [] };
    assert.deepEqual(findDeletions(store, [cut, rest], [series.id], TZ, NOW).ended, []);
    const r = applyEdits(store, [cut, rest], TZ, NOW);
    assert.equal(r.store.activities[0].startTime, "20:00");
    assert.deepEqual(r.replaced, [{ id: series.id, by: rest.id }]);
    /* Deleting the activity in 168 takes both halves away. */
    const open = { ...cut, recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20270301T105959Z;BYDAY=MO,WE"] };
    const p = planSync({ activities: [], tasks: [] }, [open, rest], TZ, NOW);
    assert.deepEqual(p.remove, [series.id, rest.id]);
  });
});

describe("events created in Google", () => {
  const now = new Date("2026-12-26T16:40:00Z");
  const time = (dateTime: string) => ({ dateTime, timeZone: TZ });
  const mine = (over: object = {}) =>
    ({
      id: "7i7p8hr2ik19tbe1f2ohcsve9v",
      summary: "dormir",
      start: time("2026-12-26T02:15:00-03:00"),
      end: time("2026-12-26T11:45:00-03:00"),
      recurrence: ["RRULE:FREQ=DAILY"],
      ...over,
    }) as unknown as GoogleEvent;
  const single = (over: object = {}) => mine({ recurrence: undefined, ...over });
  const empty = { activities: [] as Activity[], tasks: [] as Task[] };
  const bring = (list: GoogleEvent[], store = empty) => importEvents(store, list, TZ, now);

  it("a daily one becomes a permanent activity that goes on using that event", () => {
    const event = mine({ description: "Sin <b>celular</b><br>A &amp; B" });
    const { store, created } = bring([event]);
    const [a] = store.activities;
    assert.deepEqual(
      [a.name, a.hoursPerDay, a.dayIndices, a.startTime, a.permanent, a.category, a.notes],
      ["dormir", 9.5, [0, 1, 2, 3, 4, 5, 6], "02:15", true, "otro", "Sin celular\nA & B"],
    );
    assert.deepEqual(created.activities, [{ id: a.id, name: "dormir" }]);
    const plan = planSync(store, [event], TZ, now);
    assert.deepEqual(
      plan.upsert.map((u) => [u.event.id, u.exists, u.adopt]),
      [[event.id, true, true]],
    );
    assert.deepEqual(plan.remove, []);
  });

  it("a weekly one keeps its days and never starts before the user said", () => {
    const { store } = bring([
      mine({
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU,TH"],
        start: time("2027-01-12T09:00:00-03:00"),
        end: time("2027-01-12T10:00:00-03:00"),
      }),
    ]);
    assert.deepEqual(store.activities[0].dayIndices, [1, 3]);
    const [e] = desiredEvents(store, TZ, "2026-12-26");
    assert.deepEqual(e.start, time("2027-01-12T09:00:00"));
  });

  it("a single one becomes a task, with or without a time", () => {
    const { store } = bring([
      single({ id: "aaaaa", summary: "Turno" }),
      single({
        id: "bbbbb",
        summary: "",
        start: { date: "2026-12-30" },
        end: { date: "2026-12-31" },
      }),
    ]);
    assert.deepEqual(
      store.tasks.map((t) => [t.name, t.dueDate, t.startTime, t.estimatedMinutes]),
      [
        ["Turno", "2026-12-26", "02:15", 570],
        ["Sin título", "2026-12-30", undefined, 30],
      ],
    );
  });

  it("leaves in Google past ones and what 168 can't represent", () => {
    const { store, replaced } = bring([
      single({
        id: "aaaa1",
        start: time("2026-12-25T10:00:00-03:00"),
        end: time("2026-12-25T11:00:00-03:00"),
      }),
      single({ id: "aaaa2", start: { date: "2026-12-28" }, end: { date: "2026-12-31" } }),
      mine({ id: "aaaa3", recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=2"] }),
      mine({ id: "aaaa4", recurrence: ["RRULE:FREQ=DAILY;COUNT=5"] }),
      mine({ id: "aaaa5", recurrence: ["RRULE:FREQ=DAILY;UNTIL=20270110T000000Z"] }),
      single({ id: "aaaa6_20261227", recurringEventId: "aaaa6" }),
      single({ id: "aaaa7", organizer: { self: undefined } }),
    ]);
    assert.deepEqual([store.activities, store.tasks, replaced], [[], [], []]);
  });

  it("is brought only once, and never what 168 wrote or the user split", () => {
    const first = bring([mine()]).store;
    assert.deepEqual(bring([mine()], first).created, { tasks: [], activities: [] });

    const own = desiredEvents({ activities: [activity()], tasks: [task()] }, TZ, "2026-12-26");
    const half = { ...own[0], id: `${own[0].id}_R20270104T110000` };
    const forgotten = bring([...own, half]);
    assert.deepEqual(forgotten.created, { tasks: [], activities: [] });
  });

  it("an id Google wouldn't take back is replaced by 168's own event, once", () => {
    const event = mine({ id: "aaaaa_R20261226T051500" });
    const first = bring([event]);
    assert.deepEqual(first.replaced, [event.id]);
    const again = bring([event], first.store);
    assert.deepEqual([again.replaced, again.store.activities.length], [[event.id], 1]);
    const [u] = planSync(first.store, [event], TZ, now).upsert;
    assert.match(u.event.id, /^[a-v0-9]{40}$/);
    assert.equal(u.exists, false);
  });

  it("a day with its own time leaves the user's event with the usual one", () => {
    const { store } = bring([mine()]);
    const edited = { ...store.activities[0], dayStartTimes: { "0": "03:00" } };
    const list = desiredEvents({ ...store, activities: [edited] }, TZ, "2026-12-26");
    const main = list.find((e) => e.id === mine().id)!;
    assert.equal(list.length, 2);
    assert.deepEqual(main.recurrence, ["RRULE:FREQ=WEEKLY;BYDAY=TU,WE,TH,FR,SA,SU"]);
  });
});
