import { createHash } from "node:crypto";
import {
  activityDays,
  mondayKeyOf,
  startTimeOn,
  type Activity,
  type Store,
  type Task,
} from "@/lib/time-store";
import { parseTime } from "@/lib/schedule-conflicts";
import { trashTask } from "@/lib/task-utils";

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

/** Whether the user ended the series and nothing is left to come. */
function isCutShort(existing: GoogleEvent, planned: Planned, timeZone: string, now: Date) {
  if (!planned.event.recurrence || !("days" in planned.source)) return false;
  const end = seriesEnd(existing, timeZone);
  if (!end) return false;
  const start = "dateTime" in planned.event.start ? planned.event.start.dateTime.slice(10, 16) : "";
  const from = localMinute(now, timeZone);
  for (let i = 0; i <= 7; i++) {
    const day = addDays(from.slice(0, 10), i);
    const weekday = (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
    if (planned.source.days.includes(weekday) && day + start > from) return day + start > end;
  }
  return false;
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
    } else if (isCutShort(found, planned, timeZone, now)) {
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
  today: string,
): SyncPlan {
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
  const ended = new Set(
    existing
      .filter((e) => (seriesEnd(e, timeZone)?.slice(0, 10) ?? "9999") <= today)
      .map((e) => e.id),
  );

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

  return { upsert, remove, keep: [...ours.keys()].filter((id) => wanted.has(id)) };
}
