import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyDeletions,
  desiredEvents,
  eventIdOf,
  findDeletions,
  planSync,
  todayIn,
} from "./google-calendar-plan";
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
  ) => planSync({ activities, tasks }, existing, TZ, today);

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
    const p = planSync({ activities: [], tasks: [] }, until("20261222"), TZ, TODAY);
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
