import { toast } from "sonner";
import { CLOUD_SAVED_EVENT } from "@/lib/cloud-sync";
import { syncGoogleCalendar, type GoogleSyncResult } from "@/lib/google-calendar.functions";

/* ------------------------------------------------------------------ *
 * Keeps the "168" calendar up to date from the browser: a moment after
 * the activities or tasks are saved in the cloud, it asks the server to
 * copy them to Google. The pending mark survives closing the app, so the
 * next visit finishes what was left.
 * ------------------------------------------------------------------ */

const PENDING_KEY = "week168.gcal.pending";
const STORE_KEY = "week168.v2";
const DEBOUNCE_MS = 5_000;
const RETRY_MS = 3 * 60_000;
const MAX_RUNS = 20;

export const GOOGLE_SYNCED_EVENT = "week168:google-synced";

let started = false;
/** No connection for this account: stop asking until one is made. */
let off = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<GoogleSyncResult> | null = null;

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

async function run(): Promise<GoogleSyncResult> {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  /* Cleared first: a save during the run marks it as pending again. */
  setPending(false);
  let result: GoogleSyncResult = "more";
  try {
    for (let i = 0; result === "more" && i < MAX_RUNS; i++) {
      ({ result } = await syncGoogleCalendar({ data: { timeZone } }));
    }
  } catch (e) {
    setPending(true);
    throw e;
  }
  if (result === "more") setPending(true);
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
}
