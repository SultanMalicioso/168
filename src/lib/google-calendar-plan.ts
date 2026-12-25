import { createHash } from "node:crypto";
import {
  activityDays,
  mondayKeyOf,
  startTimeOn,
  type Activity,
  type Store,
  type Task,
} from "@/lib/time-store";
import { formatTime, parseTime } from "@/lib/schedule-conflicts";
import { trashTask, updateTask } from "@/lib/task-utils";

/* ------------------------------------------------------------------ *
 * What the "168" calendar in Google should contain (pure, server only).
 *
 * - A permanent activity with a start time → one weekly event per distinct
 *   start time. One-week activities → one event per day.
 * - A task with a date → an event at its time, or all day without one.
 *
 * Event ids are derived from the activity / task, so the sync needs no
 * mapping table and repeating it never duplicates anything.
 *
 * Deleting an event in Google deletes it in 168 too. To tell that apart from
 * 168's own deletions, each sync remembers which events it left there: one
 * that was there, is still planned and is now gone was deleted by the user.
 *
 * Names and times changed in Google come back too. Each event carries a hash of
 * what 168 wrote: if 168 would write the same today but the event says something
 * else, the user changed it there. If both changed, 168 wins. What 168 can't
 * represent (every two weeks, a single date of a series…) stays only in Google.
 * ------------------------------------------------------------------ */

const DAY_MS = 86_400_000;
const DEFAULT_TASK_MINUTES = 30;
const BYDAY = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

type EventTime = { date: string } | { dateTime: string; timeZone: string };

export interface GoogleEvent {
  id: string;
  status?: string;
  summary: string;
  description?: string;
  start: EventTime;
  end: EventTime;
  recurrence?: string[];
  transparency?: "opaque" | "transparent";
  extendedProperties: { private: Record<string, string> };
  /** Only on single occurrences the user changed inside a series. */
  recurringEventId?: string;
}

export interface SyncPlan {
  upsert: { event: GoogleEvent; exists: boolean }[];
  remove: string[];
  /** Planned events that are already in the calendar. */
  keep: string[];
}

type Plannable = Pick<Store, "activities" | "tasks">;

/** What an event stands for in the app. */
type Source = { taskId: string } | { activityId: string; days: number[] };

interface Planned {
  event: GoogleEvent;
  source: Source;
}

/** What was deleted in 168 because the user deleted it in Google. */
export interface RemovedItems {
  tasks: { id: string; name: string }[];
  /** As they were, so the deletion can be undone. */
  activities: Activity[];
}

/** What changed in 168 because the user changed it in Google, as it was before. */
export interface UpdatedItems {
  tasks: Task[];
  activities: Activity[];
}

/* ---------------- dates as yyyy-mm-dd, independent of the server's zone ---------------- */

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const isDate = (v: unknown): v is string =>
  typeof v === "string" && DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

const addDays = (key: string, days: number) =>
  new Date(Date.parse(`${key}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** Today's date in `timeZone`. */
export const todayIn = (timeZone: string, now = new Date()): string => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return `${p["year"]}-${p["month"]}-${p["day"]}`;
};

/** Local date and time `minutes` after the midnight that starts `day`. */
function at(day: string, minutes: number, timeZone: string): EventTime {
  const ms = Date.parse(`${day}T00:00:00Z`) + minutes * 60_000;
  return { dateTime: new Date(ms).toISOString().slice(0, 19), timeZone };
}

/* ---------------- events ---------------- */

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

/** Google accepts ids in base32hex (0-9, a-v): a hex digest fits. */
export const eventIdOf = (key: string) => sha(`168:${key}`).slice(0, 40);

const taskKey = (id: string) => `t:${id}`;

const text = (value: unknown, max: number) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

function build(
  key: string,
  /** Last day of a finite event; none for a weekly one without end. */
  until: string | null,
  body: Omit<GoogleEvent, "id" | "extendedProperties">,
): GoogleEvent {
  return {
    ...body,
    id: eventIdOf(key),
    extendedProperties: {
      private: {
        app: "168",
        key,
        hash: sha(JSON.stringify(body)).slice(0, 16),
        ...(until ? { until } : {}),
      },
    },
  };
}

function activityEvents(a: Activity, timeZone: string, today: string): Planned[] {
  const minutes = Math.round(Math.min(24, Math.max(0, Number(a.hoursPerDay) || 0)) * 60);
  if (minutes === 0) return [];

  const thisWeek = mondayKeyOf(today);
  let week = isDate(a.weekStart) ? mondayKeyOf(a.weekStart) : thisWeek;
  if (a.permanent) {
    /* Permanent activities show every week: never start them in the future. */
    if (week > thisWeek) week = thisWeek;
  } else if (week < thisWeek) {
    return [];
  }

  const daysByTime = new Map<number, number[]>();
  for (const day of [...activityDays(a)].sort((x, y) => x - y)) {
    const start = parseTime(startTimeOn(a, day));
    if (start === null) continue;
    daysByTime.set(start, [...(daysByTime.get(start) ?? []), day]);
  }

  const plan = (key: string, start: number, days: number[]): Planned => {
    const first = addDays(week, days[0]);
    return {
      source: { activityId: a.id, days },
      event: build(key, a.permanent ? null : first, {
        summary: text(a.name, 200) || "Actividad",
        description: text(a.notes, 2000) || undefined,
        start: at(first, start, timeZone),
        end: at(first, start + minutes, timeZone),
        recurrence: a.permanent
          ? [`RRULE:FREQ=WEEKLY;BYDAY=${days.map((d) => BYDAY[d]).join(",")}`]
          : undefined,
        transparency: "opaque",
      }),
    };
  };

  return [...daysByTime].flatMap(([start, days]) =>
    a.permanent
      ? [plan(`a:${a.id}:${start}`, start, days)]
      : days.map((day) => plan(`a:${a.id}:${start}:${day}`, start, [day])),
  );
}

function taskEvent(t: Task, timeZone: string): GoogleEvent | null {
  if (!isDate(t.dueDate)) return null;
  const name = text(t.name, 200) || "Tarea";
  const details = [text(t.description, 1000), text(t.notes, 1000)].filter(Boolean).join("\n\n");
  const common = {
    summary: t.status === "completed" ? `✓ ${name}` : name,
    description: details || undefined,
  };

  /* A lone "due time" is the task's time, as in the app's reminders. */
  const due = parseTime(t.dueTime);
  const start = parseTime(t.startTime) ?? due;
  if (start === null) {
    return build(taskKey(t.id), t.dueDate, {
      ...common,
      start: { date: t.dueDate },
      end: { date: addDays(t.dueDate, 1) },
      transparency: "transparent",
    });
  }
  const estimated = Math.round(Number(t.estimatedMinutes) || 0);
  const minutes =
    due !== null && due > start ? due - start : estimated > 0 ? estimated : DEFAULT_TASK_MINUTES;
  return build(taskKey(t.id), t.dueDate, {
    ...common,
    start: at(t.dueDate, start, timeZone),
    end: at(t.dueDate, start + minutes, timeZone),
    transparency: "opaque",
  });
}

/** Standalone tasks plus the legacy ones stored inside activities, once each. */
function allTasks(store: Plannable): Task[] {
  const byId = new Map<string, Task>();
  for (const t of [...store.tasks, ...store.activities.flatMap((a) => a.tasks ?? [])]) {
    if (t && !byId.has(t.id)) byId.set(t.id, t);
  }
  return [...byId.values()];
}

function plannedEvents(store: Plannable, timeZone: string, today: string): Planned[] {
  return [
    ...store.activities.flatMap((a) => activityEvents(a, timeZone, today)),
    ...allTasks(store)
      .filter((t) => !t.deletedAt && !t.archived)
      .flatMap((t) => {
        const event = taskEvent(t, timeZone);
        return event ? [{ event, source: { taskId: t.id } }] : [];
      }),
  ];
}

export const desiredEvents = (store: Plannable, timeZone: string, today: string): GoogleEvent[] =>
  plannedEvents(store, timeZone, today).map((p) => p.event);

/* ---------------- deletions made in Google ---------------- */

/** Properties of the events 168 made; not the user's own, copies or single occurrences. */
function ownEvents(existing: GoogleEvent[]): Map<string, Record<string, string>> {
  const ours = new Map<string, Record<string, string>>();
  for (const e of existing) {
    const props = e.extendedProperties?.private;
    if (e.recurringEventId || !props?.["key"] || eventIdOf(props["key"]) !== e.id) continue;
    ours.set(e.id, props);
  }
  return ours;
}

/** "yyyy-mm-ddThh:mm" on the user's clock, to compare as text. */
function localMinute(date: Date, timeZone: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(date)
      .map((x) => [x.type, x.value]),
  );
  return `${p["year"]}-${p["month"]}-${p["day"]}T${p["hour"]}:${p["minute"]}`;
}

/**
 * Deleting "this and following events" leaves the series there with an end
 * (UNTIL), which 168 never writes. Null without one; user's clock otherwise.
 */
function seriesEnd(e: GoogleEvent, timeZone: string): string | null {
  const m = /UNTIL=(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?/.exec(
    e.recurrence?.join(";") ?? "",
  );
  if (!m) return null;
  return m[4]
    ? localMinute(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])), timeZone)
    : `${m[1]}-${m[2]}-${m[3]}T23:59`;
}

/** Date and time on the user's clock; null for an all-day event. */
function localTime(t: EventTime, timeZone: string): string | null {
  if (!("dateTime" in t) || !t.dateTime) return null;
  /* Google answers with an offset; 168 writes the user's clock as is. */
  return /(Z|[+-]\d{2}:\d{2})$/.test(t.dateTime)
    ? localMinute(new Date(t.dateTime), timeZone)
    : t.dateTime.slice(0, 16);
}

const weekdayOf = (day: string) => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;

/** Days of a plain weekly (or daily) repetition; null if it is anything else. */
function weeklyDays(e: GoogleEvent, startDay: string): number[] | null {
  const rules = (e.recurrence ?? []).filter((r) => !r.startsWith("EXDATE"));
  if (rules.length !== 1 || !rules[0].startsWith("RRULE:")) return null;
  const parts = Object.fromEntries(
    rules[0]
      .slice("RRULE:".length)
      .split(";")
      .map((p) => p.split("=")),
  ) as Record<string, string | undefined>;
  const { FREQ, INTERVAL = "1", BYDAY: byDay, WKST: _wkst, UNTIL: _until, ...others } = parts;
  if (INTERVAL !== "1" || Object.keys(others).length > 0) return null;
  if (FREQ === "DAILY" && !byDay) return [0, 1, 2, 3, 4, 5, 6];
  if (FREQ !== "WEEKLY") return null;
  const days = byDay ? byDay.split(",").map((d) => BYDAY.indexOf(d)) : [weekdayOf(startDay)];
  return days.includes(-1) ? null : days.sort((x, y) => x - y);
}

/** Whether the user ended this series and nothing is left to come. */
function isOver(e: GoogleEvent, timeZone: string, now: Date): boolean {
  const end = seriesEnd(e, timeZone);
  const start = e.start && localTime(e.start, timeZone);
  if (!end || !start) return false;
  const from = localMinute(now, timeZone);
  const days = weeklyDays(e, start.slice(0, 10));
  if (!days) return end <= from;
  for (let i = 0; i <= 7; i++) {
    const day = addDays(from.slice(0, 10), i);
    const next = day + start.slice(10);
    if (days.includes(weekdayOf(day)) && next > from) return next > end;
  }
  return false;
}

/**
 * Editing "this and following events" ends the series and starts another one,
 * with the id "<id>_R<date>" and a copy of its properties.
 */
const continues = (e: GoogleEvent, id: string) =>
  !e.recurringEventId && e.id !== id && e.id.startsWith(`${id}_R`);

function continuationOf(
  planned: GoogleEvent,
  existing: GoogleEvent[],
  timeZone: string,
): GoogleEvent | undefined {
  const { key } = planned.extendedProperties.private;
  return existing
    .filter(
      (e) =>
        e.recurrence &&
        !seriesEnd(e, timeZone) &&
        (continues(e, planned.id) ||
          (!e.recurringEventId &&
            e.id !== planned.id &&
            e.extendedProperties?.private?.["key"] === key)),
    )
    .sort((a, b) => (a.id < b.id ? 1 : -1))[0];
}

export interface GoogleDeletions {
  /** Gone from the list: confirm each one with Google before believing it. */
  missing: string[];
  /** Series the user ended. */
  ended: string[];
  /** Series ended before, but planned again since (undone): write them anew. */
  revived: string[];
}

export function findDeletions(
  store: Plannable,
  existing: GoogleEvent[],
  /** Events the last sync left in the calendar; null if it isn't known. */
  known: string[] | null,
  timeZone: string,
  now: Date,
): GoogleDeletions {
  const byId = new Map(existing.map((e) => [e.id, e]));
  const before = new Set(known ?? []);
  const out: GoogleDeletions = { missing: [], ended: [], revived: [] };
  for (const planned of plannedEvents(store, timeZone, todayIn(timeZone, now))) {
    const { id } = planned.event;
    const found = byId.get(id);
    if (!found) {
      if (before.has(id)) out.missing.push(id);
    } else if (planned.event.recurrence && isOver(found, timeZone, now)) {
      /* Edited from a date on, not deleted. */
      if (continuationOf(planned.event, existing, timeZone)) continue;
      if (before.has(id)) out.ended.push(id);
      else if (known) out.revived.push(id);
    }
  }
  return out;
}

/**
 * Deletes in 168 what those events stand for: tasks go to the trash, and an
 * activity loses the event's days, or goes away when it has no days left.
 */
export function applyDeletions<S extends Plannable>(
  store: S,
  ids: string[],
  timeZone: string,
  today: string,
): { store: S; removed: RemovedItems } {
  const gone = new Set(ids);
  const removed: RemovedItems = { tasks: [], activities: [] };
  const daysGone = new Map<string, Set<number>>();
  let next = store;

  for (const { event, source } of plannedEvents(store, timeZone, today)) {
    if (!gone.has(event.id)) continue;
    if ("taskId" in source) {
      const task = allTasks(store).find((t) => t.id === source.taskId);
      removed.tasks.push({ id: source.taskId, name: task?.name ?? "Tarea" });
      next = trashTask(next as unknown as Store, source.taskId) as unknown as S;
    } else {
      const days = daysGone.get(source.activityId) ?? new Set<number>();
      source.days.forEach((d) => days.add(d));
      daysGone.set(source.activityId, days);
    }
  }

  const activities = next.activities.flatMap((a) => {
    const days = daysGone.get(a.id);
    if (!days) return [a];
    removed.activities.push(a);
    const left = [...activityDays(a)].filter((d) => !days.has(d)).sort((x, y) => x - y);
    if (left.length === 0) return [];
    const times = Object.entries(a.dayStartTimes ?? {}).filter(([d]) => !days.has(Number(d)));
    return [
      {
        ...a,
        dayIndices: left,
        daysPerWeek: left.length,
        ...(a.dayStartTimes ? { dayStartTimes: Object.fromEntries(times) } : {}),
      },
    ];
  });
  return { store: { ...next, activities }, removed };
}

/* ---------------- changes made in Google ---------------- */

/** What an event says, in the user's clock, whoever wrote it. */
interface Reading {
  name: string;
  day: string;
  /** Minutes after midnight; null for all day. */
  start: number | null;
  minutes: number;
  /** Weekdays it repeats on; null if it doesn't repeat. */
  days: number[] | null;
}

const DAY_MINUTES = 24 * 60;
const minutesOf = (local: string) => Date.parse(`${local}:00Z`) / 60_000;

/** Null for anything 168 can't represent. */
function read(e: GoogleEvent, timeZone: string): Reading | null {
  if (!e.start || !e.end) return null;
  const name = text(e.summary, 200);
  const from = localTime(e.start, timeZone);
  const to = localTime(e.end, timeZone);
  if (from && to) {
    const day = from.slice(0, 10);
    const minutes = minutesOf(to) - minutesOf(from);
    const days = e.recurrence ? weeklyDays(e, day) : null;
    if ((e.recurrence && !days) || minutes <= 0 || minutes > DAY_MINUTES) return null;
    return { name, day, start: parseTime(from.slice(11)), minutes, days };
  }
  if (!("date" in e.start) || !("date" in e.end) || e.recurrence) return null;
  if (!isDate(e.start.date) || e.end.date !== addDays(e.start.date, 1)) return null;
  return { name, day: e.start.date, start: null, minutes: DAY_MINUTES, days: null };
}

interface Edit {
  source: Source;
  before: Reading;
  after: Reading;
}

function editedTask(t: Task, { before, after }: Edit): Partial<Task> | null {
  if (after.days) return null;
  const patch: Partial<Task> = {};
  const done = t.status === "completed";
  const name = done ? after.name.replace(/^✓\s*/, "") : after.name;
  if (name && after.name !== before.name && name !== t.name) patch.name = name;
  if (after.day !== before.day) patch.dueDate = after.day;
  if (after.start === before.start && after.minutes === before.minutes) return patch;

  if (after.start === null) return { ...patch, startTime: undefined, dueTime: undefined };

  const hadStart = parseTime(t.startTime) !== null;
  const hadDue = parseTime(t.dueTime) !== null;
  if (hadStart && hadDue) {
    const due = after.start + after.minutes;
    if (due >= DAY_MINUTES) return null;
    return { ...patch, startTime: formatTime(after.start), dueTime: formatTime(due) };
  }
  patch[hadDue ? "dueTime" : "startTime"] = formatTime(after.start);
  const usual = Math.round(Number(t.estimatedMinutes) || 0) || DEFAULT_TASK_MINUTES;
  if (after.minutes !== usual) patch.estimatedMinutes = after.minutes;
  return patch;
}

/** `minutes` is the length of all its events in Google; null if they differ. */
function editedActivity(
  a: Activity,
  edits: Edit[],
  minutes: number | null,
  thisWeek: string,
): Activity {
  let next = a;
  const all = [...activityDays(a)];
  const daysOf = (e: Edit) => ("days" in e.source ? e.source.days : []);
  const fixed = new Set(all.filter((d) => !edits.some((e) => daysOf(e).includes(d))));

  for (const edit of edits) {
    const { before, after } = edit;
    const from = daysOf(edit);
    const only = from.length === all.length;
    const week = mondayKeyOf(after.day);
    const to = a.permanent ? after.days : after.days ? null : [weekdayOf(after.day)];
    const otherWeek = !a.permanent && week !== mondayKeyOf(before.day);

    /* 168 has one length for every day, one time per day and one week. */
    const fits =
      to &&
      after.start !== null &&
      (after.minutes === before.minutes || after.minutes === minutes) &&
      !to.some((d) => fixed.has(d)) &&
      (!otherWeek || (only && week >= thisWeek));
    if (!fits) {
      from.forEach((d) => fixed.add(d));
      continue;
    }

    if (after.name && after.name !== before.name) next = { ...next, name: after.name };
    if (after.minutes !== before.minutes) next = { ...next, hoursPerDay: after.minutes / 60 };
    if (otherWeek) next = { ...next, weekStart: week };

    const moved = to.join() !== from.join();
    if (!moved && after.start === before.start) continue;
    const time = formatTime(after.start!);
    if (only) {
      next = { ...next, startTime: time, dayStartTimes: undefined };
    } else {
      const times = Object.entries(next.dayStartTimes ?? {}).filter(
        ([d]) => !from.includes(Number(d)),
      );
      next = {
        ...next,
        dayStartTimes: {
          ...Object.fromEntries(times),
          ...Object.fromEntries(to.map((d) => [d, time])),
        },
      };
    }
    if (moved) {
      const days = new Set([...activityDays(next)].filter((d) => !from.includes(d)).concat(to));
      next = { ...next, dayIndices: [...days].sort((x, y) => x - y), daysPerWeek: days.size };
    }
  }
  return next;
}

export interface GoogleEdits<S> {
  store: S;
  updated: UpdatedItems;
  /** Series replaced by the user's edit "from this one on": 168 rewrites them whole. */
  replaced: { id: string; by: string }[];
}

/** Brings to 168 the names and times the user changed in Google. */
export function applyEdits<S extends Plannable>(
  store: S,
  existing: GoogleEvent[],
  timeZone: string,
  now: Date,
): GoogleEdits<S> {
  const today = todayIn(timeZone, now);
  const byId = new Map(existing.map((e) => [e.id, e]));
  const updated: UpdatedItems = { tasks: [], activities: [] };
  const edits = new Map<string, Edit[]>();
  const lengths = new Map<string, Set<number>>();
  const splits: { id: string; by: string; owner: string; stale: boolean }[] = [];
  const ownerOf = (s: Source) => ("taskId" in s ? `t:${s.taskId}` : `a:${s.activityId}`);

  for (const { event, source } of plannedEvents(store, timeZone, today)) {
    const found = byId.get(event.id);
    if (!found) continue;
    const owner = ownerOf(source);
    const split =
      event.recurrence && isOver(found, timeZone, now)
        ? continuationOf(event, existing, timeZone)
        : undefined;
    /* 168 changed it too since it last wrote it: 168 wins. */
    const stale =
      found.extendedProperties?.private?.["hash"] !== event.extendedProperties.private["hash"];
    if (split) splits.push({ id: event.id, by: split.id, owner, stale });

    const before = read(event, timeZone);
    /* A series with an end the user chose isn't one of ours any more. */
    const live = split ?? (seriesEnd(found, timeZone) ? undefined : found);
    const after = live && read(live, timeZone);
    if (!before || stale) continue;
    const seen = lengths.get(owner) ?? new Set<number>();
    lengths.set(owner, seen.add((after ?? before).minutes));
    if (!after || JSON.stringify(after) === JSON.stringify(before)) continue;
    edits.set(owner, [...(edits.get(owner) ?? []), { source, before, after }]);
  }

  let next = store;
  const changed = new Set<string>();
  for (const [owner, list] of edits) {
    const id = owner.slice(2);
    if (owner.startsWith("t:")) {
      const task = allTasks(store).find((t) => t.id === id);
      const patch = task && editedTask(task, list[0]);
      if (!task || !patch || Object.keys(patch).length === 0) continue;
      next = updateTask(next as unknown as Store, id, patch) as unknown as S;
      updated.tasks.push(task);
    } else {
      const activity = next.activities.find((a) => a.id === id);
      if (!activity) continue;
      const seen = [...(lengths.get(owner) ?? [])];
      const edited = editedActivity(
        activity,
        list,
        seen.length === 1 ? seen[0] : null,
        mondayKeyOf(today),
      );
      if (edited === activity) continue;
      next = { ...next, activities: next.activities.map((a) => (a.id === id ? edited : a)) };
      updated.activities.push(activity);
    }
    changed.add(owner);
  }

  return {
    store: next,
    updated,
    replaced: splits
      .filter((x) => x.stale || changed.has(x.owner))
      .map(({ id, by }) => ({ id, by })),
  };
}

/* ---------------- what has to change ---------------- */

/**
 * Compares the calendar with what it should contain. Events the user added
 * to it by hand are never touched. Finished events stay as history (the app
 * forgets completed tasks after a day), unless their task was deleted.
 */
export function planSync(
  store: Plannable,
  existing: GoogleEvent[],
  timeZone: string,
  now: Date,
): SyncPlan {
  const today = todayIn(timeZone, now);
  const desired = desiredEvents(store, timeZone, today);
  const wanted = new Set(desired.map((e) => e.id));
  const trashed = new Set(
    allTasks(store)
      .filter((t) => t.deletedAt)
      .map((t) => eventIdOf(taskKey(t.id))),
  );
  const thisWeek = mondayKeyOf(today);

  const ours = ownEvents(existing);

  /* The past of a series the user ended is theirs: it stays. */
  const ended = new Set(existing.filter((e) => isOver(e, timeZone, now)).map((e) => e.id));

  const upsert = desired
    .filter((e) => ours.get(e.id)?.["hash"] !== e.extendedProperties.private["hash"])
    .map((event) => ({ event, exists: ours.has(event.id) }));

  const remove = [...ours]
    .filter(([id, props]) => {
      if (wanted.has(id) || ended.has(id)) return false;
      if (trashed.has(id)) return true;
      const historyBefore = props["key"].startsWith("t:") ? today : thisWeek;
      return !props["until"] || props["until"] >= historyBefore;
    })
    .map(([id]) => id);

  /* What continues a series that is no longer planned goes with it. */
  for (const e of existing) {
    const key = e.extendedProperties?.private?.["key"];
    if (!key || wanted.has(eventIdOf(key)) || ended.has(e.id)) continue;
    if (continues(e, eventIdOf(key))) remove.push(e.id);
  }

  return { upsert, remove, keep: [...ours.keys()].filter((id) => wanted.has(id)) };
}
