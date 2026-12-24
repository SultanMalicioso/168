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

/* ------------------------------------------------------------------ *
 * What the "168" calendar in Google should contain (pure, server only).
 *
 * - An activity with a start time → one event per distinct start time,
 *   weekly if permanent, or limited to its own week.
 * - A task with a date → an event at its time, or all day without one.
 *
 * Event ids are derived from the activity / task, so the sync needs no
 * mapping table and repeating it never duplicates anything.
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

function activityEvents(a: Activity, timeZone: string, today: string): GoogleEvent[] {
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

  return [...daysByTime].map(([start, days]) => {
    const first = addDays(week, days[0]);
    const rule = `RRULE:FREQ=WEEKLY;BYDAY=${days.map((d) => BYDAY[d]).join(",")}`;
    const recurrence = a.permanent
      ? [rule]
      : days.length > 1
        ? [`${rule};COUNT=${days.length}`]
        : undefined;
    return build(`a:${a.id}:${start}`, a.permanent ? null : addDays(week, days[days.length - 1]), {
      summary: text(a.name, 200) || "Actividad",
      description: text(a.notes, 2000) || undefined,
      start: at(first, start, timeZone),
      end: at(first, start + minutes, timeZone),
      recurrence,
      transparency: "opaque",
    });
  });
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
function allTasks(store: Pick<Store, "activities" | "tasks">): Task[] {
  const byId = new Map<string, Task>();
  for (const t of [...store.tasks, ...store.activities.flatMap((a) => a.tasks ?? [])]) {
    if (t && !byId.has(t.id)) byId.set(t.id, t);
  }
  return [...byId.values()];
}

export function desiredEvents(
  store: Pick<Store, "activities" | "tasks">,
  timeZone: string,
  today: string,
): GoogleEvent[] {
  return [
    ...store.activities.flatMap((a) => activityEvents(a, timeZone, today)),
    ...allTasks(store)
      .filter((t) => !t.deletedAt && !t.archived)
      .map((t) => taskEvent(t, timeZone))
      .filter((e) => e !== null),
  ];
}

/* ---------------- what has to change ---------------- */

/**
 * Compares the calendar with what it should contain. Events the user added
 * to it by hand are never touched. Finished events stay as history (the app
 * forgets completed tasks after a day), unless their task was deleted.
 */
export function planSync(
  store: Pick<Store, "activities" | "tasks">,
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

  const ours = new Map<string, Record<string, string>>();
  for (const e of existing) {
    const props = e.extendedProperties?.private;
    if (e.recurringEventId || !props?.["key"] || eventIdOf(props["key"]) !== e.id) continue;
    ours.set(e.id, props);
  }

  const upsert = desired
    .filter((e) => ours.get(e.id)?.["hash"] !== e.extendedProperties.private["hash"])
    .map((event) => ({ event, exists: ours.has(event.id) }));

  const remove = [...ours]
    .filter(([id, props]) => {
      if (wanted.has(id)) return false;
      if (trashed.has(id)) return true;
      const historyBefore = props["key"].startsWith("t:") ? today : thisWeek;
      return !props["until"] || props["until"] >= historyBefore;
    })
    .map(([id]) => id);

  return { upsert, remove };
}
