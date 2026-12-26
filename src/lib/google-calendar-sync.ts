import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import {
  CLOUD_SAVED_EVENT,
  CLOUD_UPDATED_EVENT,
  LOCAL_DATA_CHANGED_EVENT,
  pullChanges,
} from "@/lib/cloud-sync";
import { syncGoogleCalendar, type GoogleSyncResult } from "@/lib/google-calendar.functions";
import {
  changesMessage,
  createdMessage,
  hasChanges,
  undoChanges,
  type GoogleChanges,
} from "@/lib/google-calendar-undo";
import type { CreatedItems } from "@/lib/google-calendar-plan";
import type { Store } from "@/lib/time-store";

/* ------------------------------------------------------------------ *
 * Keeps the "168" calendar up to date from the browser: a moment after
 * the activities or tasks are saved in the cloud, it asks the server to
 * copy them to Google. The pending mark survives closing the app, so the
 * next visit finishes what was left.
 *
 * Google can't tell the browser that something changed there, so it also
 * checks when the app is opened or looked at again, and every few minutes.
 * ------------------------------------------------------------------ */

const PENDING_KEY = "week168.gcal.pending";
const STORE_KEY = "week168.v2";
const DEBOUNCE_MS = 5_000;
const RETRY_MS = 3 * 60_000;
const MAX_RUNS = 20;
const BUSY_MS = 15_000;
const CHECK_MS = 2 * 60_000;
/** Coming back to the app checks at once, but not on every glance. */
const MIN_CHECK_GAP_MS = 10_000;
const UNDO_MS = 15_000;

export const GOOGLE_SYNCED_EVENT = "week168:google-synced";

let started = false;
/** No connection for this account: stop asking until one is made. */
let off = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<GoogleSyncResult> | null = null;
let lastRunAt = 0;
let checking = false;

const setPending = (on: boolean) => {
  try {
    if (on) localStorage.setItem(PENDING_KEY, "1");
    else localStorage.removeItem(PENDING_KEY);
  } catch {
    /* storage unavailable */
  }
};

function schedule(ms: number) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void syncGoogleNow().catch(() => schedule(RETRY_MS));
  }, ms);
}

/** Puts back what came from Google; the next sync copies it there again. */
function undo(changes: GoogleChanges) {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const next = undoChanges(JSON.parse(raw) as Store, changes);
    localStorage.setItem(STORE_KEY, JSON.stringify(next));
    window.dispatchEvent(new Event(CLOUD_UPDATED_EVENT));
    window.dispatchEvent(new CustomEvent(LOCAL_DATA_CHANGED_EVENT, { detail: { key: STORE_KEY } }));
  } catch (e) {
    console.error("google calendar undo", e);
    toast.error("No pudimos deshacerlo.");
  }
}

async function showChanges(changes: GoogleChanges, created: CreatedItems) {
  const added = createdMessage(created);
  if (!added && !hasChanges(changes)) return;
  await pullChanges();
  if (added) toast(added);
  if (!hasChanges(changes)) return;
  toast(changesMessage(changes), {
    duration: UNDO_MS,
    action: { label: "Deshacer", onClick: () => undo(changes) },
  });
}

async function run(): Promise<GoogleSyncResult> {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  /* Cleared first: a save during the run marks it as pending again. */
  setPending(false);
  let result: GoogleSyncResult = "more";
  const changes: GoogleChanges = {
    removed: { tasks: [], activities: [] },
    updated: { tasks: [], activities: [] },
  };
  const created: CreatedItems = { tasks: [], activities: [] };
  try {
    for (let i = 0; result === "more" && i < MAX_RUNS; i++) {
      const reply = await syncGoogleCalendar({ data: { timeZone } });
      result = reply.result;
      for (const kind of ["removed", "updated"] as const) {
        changes[kind].tasks.push(...((reply[kind]?.tasks ?? []) as never[]));
        changes[kind].activities.push(...(reply[kind]?.activities ?? []));
      }
      created.tasks.push(...(reply.created?.tasks ?? []));
      created.activities.push(...(reply.created?.activities ?? []));
    }
  } catch (e) {
    setPending(true);
    throw e;
  } finally {
    lastRunAt = Date.now();
    await showChanges(changes, created);
  }
  if (result === "more" || result === "busy") setPending(true);
  if (result === "busy") schedule(BUSY_MS);
  off = result === "off" || result === "reconnect";
  if (result === "reconnect") {
    toast.error("Se cortó la conexión con Google Calendar. Volvé a conectarla desde tu cuenta.");
  }
  window.dispatchEvent(new Event(GOOGLE_SYNCED_EVENT));
  return result;
}

/** Runs one sync at a time; also used right after connecting. */
export async function syncGoogleNow(): Promise<GoogleSyncResult> {
  if (inFlight) await inFlight.catch(() => undefined);
  inFlight ??= run().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** Called after disconnecting. */
export function stopGoogleSync() {
  off = true;
  if (timer) clearTimeout(timer);
  timer = null;
  setPending(false);
}

/** Looks for changes made in Google. */
async function check() {
  if (off || checking || inFlight || timer || document.visibilityState !== "visible") return;
  const wait = lastRunAt + MIN_CHECK_GAP_MS - Date.now();
  if (wait > 0) {
    schedule(wait);
    return;
  }
  checking = true;
  try {
    const { data } = await supabase.auth.getSession();
    if (data.session) await syncGoogleNow();
  } catch (e) {
    console.error("google calendar check", e);
  } finally {
    checking = false;
  }
}

export function startGoogleCalendarSync() {
  if (started || typeof window === "undefined") return;
  started = true;

  window.addEventListener(CLOUD_SAVED_EVENT, (event) => {
    const keys = (event as CustomEvent<{ keys: string[] }>).detail?.keys ?? [];
    if (off || !keys.includes(STORE_KEY)) return;
    setPending(true);
    schedule(DEBOUNCE_MS);
  });

  let pending = false;
  try {
    pending = localStorage.getItem(PENDING_KEY) === "1";
  } catch {
    /* storage unavailable */
  }
  if (pending) schedule(DEBOUNCE_MS);
  else void check();

  document.addEventListener("visibilitychange", () => void check());
  window.addEventListener("focus", () => void check());
  window.setInterval(() => void check(), CHECK_MS);
}
