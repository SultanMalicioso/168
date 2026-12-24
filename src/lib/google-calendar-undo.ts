import type { RemovedItems } from "@/lib/google-calendar-plan";
import { restoreTask } from "@/lib/task-utils";
import type { Store } from "@/lib/time-store";

/* Undoing what a deletion made in Google Calendar removed from 168. */

export const hasRemoved = (r: RemovedItems) => r.tasks.length + r.activities.length > 0;

export function removedMessage({ tasks, activities }: RemovedItems): string {
  const names = [...activities.map((a) => a.name), ...tasks.map((t) => t.name)];
  return names.length === 1
    ? `Se borró «${names[0]}» porque la eliminaste en Google Calendar.`
    : `Se borraron ${names.length} elementos que eliminaste en Google Calendar.`;
}

export function restoreRemoved(store: Store, removed: RemovedItems): Store {
  let next = store;
  /* An activity that only lost some days is still there: put the old one back. */
  for (const a of removed.activities) {
    next = {
      ...next,
      activities: next.activities.some((x) => x.id === a.id)
        ? next.activities.map((x) =>
            x.id === a.id
              ? {
                  ...x,
                  dayIndices: a.dayIndices,
                  daysPerWeek: a.daysPerWeek,
                  dayStartTimes: a.dayStartTimes,
                }
              : x,
          )
        : [...next.activities, a],
    };
  }
  for (const t of removed.tasks) next = restoreTask(next, t.id);
  return next;
}
