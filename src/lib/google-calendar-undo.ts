import type { CreatedItems, RemovedItems, UpdatedItems } from "@/lib/google-calendar-plan";
import { restoreTask, updateTask } from "@/lib/task-utils";
import type { Activity, Store } from "@/lib/time-store";

/* Undoing what a change made in Google Calendar did in 168. */

export interface GoogleChanges {
  removed: RemovedItems;
  /** As they were before. */
  updated: UpdatedItems;
}

const names = ({ tasks, activities }: { tasks: { name: string }[]; activities: Activity[] }) => [
  ...activities.map((a) => a.name),
  ...tasks.map((t) => t.name),
];

export const hasChanges = ({ removed, updated }: GoogleChanges) =>
  names(removed).length + names(updated).length > 0;

export function changesMessage({ removed, updated }: GoogleChanges): string {
  const gone = names(removed);
  const edited = names(updated);
  if (gone.length > 0 && edited.length > 0) {
    return `Trajimos ${gone.length + edited.length} cambios que hiciste en Google Calendar.`;
  }
  if (gone.length === 1) return `Se borró «${gone[0]}» porque la eliminaste en Google Calendar.`;
  if (gone.length > 1) {
    return `Se borraron ${gone.length} elementos que eliminaste en Google Calendar.`;
  }
  return edited.length === 1
    ? `Actualizamos «${edited[0]}» con lo que cambiaste en Google Calendar.`
    : `Actualizamos ${edited.length} elementos que cambiaste en Google Calendar.`;
}

/** Without undo: taking it out of 168 would delete the user's event in Google. */
export function createdMessage(created: CreatedItems): string | null {
  const [first, ...rest] = [...created.activities, ...created.tasks];
  if (!first) return null;
  return rest.length === 0
    ? `Agregamos «${first.name}», que creaste en Google Calendar.`
    : `Agregamos ${rest.length + 1} elementos que creaste en Google Calendar.`;
}

/** Puts back what Google can change of an activity; the rest stays as it is now. */
const withSchedule = (a: Activity, before: Activity): Activity => ({
  ...a,
  name: before.name,
  hoursPerDay: before.hoursPerDay,
  dayIndices: before.dayIndices,
  daysPerWeek: before.daysPerWeek,
  startTime: before.startTime,
  dayStartTimes: before.dayStartTimes,
  weekStart: before.weekStart,
});

export function undoChanges(store: Store, { removed, updated }: GoogleChanges): Store {
  let next = store;
  /* Newest first, so each one ends as it was before the first change. */
  for (const before of [...updated.activities].reverse()) {
    next = {
      ...next,
      activities: next.activities.map((a) => (a.id === before.id ? withSchedule(a, before) : a)),
    };
  }
  for (const t of [...updated.tasks].reverse()) {
    next = updateTask(next, t.id, {
      name: t.name,
      dueDate: t.dueDate,
      startTime: t.startTime,
      dueTime: t.dueTime,
      estimatedMinutes: t.estimatedMinutes,
    });
  }
  /* An activity that only lost some days is still there. */
  for (const a of removed.activities) {
    next = {
      ...next,
      activities: next.activities.some((x) => x.id === a.id)
        ? next.activities.map((x) => (x.id === a.id ? withSchedule(x, a) : x))
        : [...next.activities, a],
    };
  }
  for (const t of removed.tasks) next = restoreTask(next, t.id);
  return next;
}
