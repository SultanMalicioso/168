import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Json } from "@/integrations/supabase/types";
import type { CreatedItems, RemovedItems, UpdatedItems } from "@/lib/google-calendar-plan";
import type { Store } from "@/lib/time-store";

/* Server functions of the Google Calendar link: 168 → Google, plus what the user creates, changes or deletes in Google. */

export type GoogleCalendarProblem = "revoked" | "calendar_missing";

export interface GoogleCalendarStatus {
  /** False until the server has Google credentials and the table exists. */
  available: boolean;
  connected: boolean;
  problem: GoogleCalendarProblem | null;
  lastSyncedAt: string | null;
}

/** off: nothing to sync with. busy: another device is syncing right now. */
export type GoogleSyncResult = "off" | "reconnect" | "busy" | "more" | "done";

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function parseOrigin(value: unknown): string {
  if (typeof value === "string" && value.length <= 200) {
    try {
      const url = new URL(value);
      const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      if (url.origin === value && (url.protocol === "https:" || local)) return value;
    } catch {
      /* rejected below */
    }
  }
  throw new Error("Datos inválidos");
}

function parseTimeZone(value: unknown): string {
  if (typeof value === "string" && value.length <= 64) {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
    } catch {
      /* rejected below */
    }
  }
  throw new Error("Zona horaria inválida");
}

function parseText(value: unknown, max: number): string {
  if (typeof value === "string" && value && value.length <= max) return value;
  throw new Error("Datos inválidos");
}

/** Per-user and per-IP limits. */
async function limit(name: string, userId: string, max: number) {
  const { enforce, clientIp, WINDOW_15_MIN } = await import("@/lib/rate-limit.server");
  const { getRequest } = await import("@tanstack/react-start/server");
  enforce(`${name}:u:${userId}`, max, WINDOW_15_MIN);
  enforce(`${name}:ip:${clientIp(getRequest())}`, max * 3, WINDOW_15_MIN);
}

export const getGoogleCalendarStatus = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<GoogleCalendarStatus> => {
    await limit("gcal-status", context.userId, 60);
    const off = { available: false, connected: false, problem: null, lastSyncedAt: null };
    const { readGoogleCredentials } = await import("@/lib/google-calendar.server");
    if (!readGoogleCredentials()) return off;
    const { readConnection } = await import("@/lib/google-calendar-link.server");
    const connection = await readConnection(context.userId);
    if (connection === "unavailable") return off;
    return {
      available: true,
      connected: !!connection,
      problem: (connection?.problem as GoogleCalendarProblem | null | undefined) ?? null,
      lastSyncedAt: connection?.last_synced_at ?? null,
    };
  });

/** Where to send the user to give 168 access to its own calendar. */
export const startGoogleCalendar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    if (!isObject(input)) throw new Error("Datos inválidos");
    return { origin: parseOrigin(input.origin) };
  })
  .handler(async ({ data, context }) => {
    await limit("gcal-connect", context.userId, 20);
    const { authorizationUrl, createState, readGoogleCredentials } =
      await import("@/lib/google-calendar.server");
    const credentials = readGoogleCredentials();
    if (!credentials) throw new Error("Google Calendar todavía no está disponible.");
    return {
      url: authorizationUrl(credentials, data.origin, createState(credentials, context.userId)),
    };
  });

/** Back from Google: keeps the access and creates the "168" calendar. */
export const finishGoogleCalendar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    if (!isObject(input)) throw new Error("Datos inválidos");
    return {
      code: parseText(input.code, 2048),
      state: parseText(input.state, 256),
      origin: parseOrigin(input.origin),
      timeZone: parseTimeZone(input.timeZone),
    };
  })
  .handler(async ({ data, context }) => {
    await limit("gcal-connect", context.userId, 20);
    const google = await import("@/lib/google-calendar.server");
    const { readConnection } = await import("@/lib/google-calendar-link.server");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const credentials = google.readGoogleCredentials();
    if (!credentials) throw new Error("Google Calendar todavía no está disponible.");
    if (!google.isValidState(credentials, context.userId, data.state)) {
      throw new Error("El pedido de conexión venció. Probá de nuevo desde Tu cuenta.");
    }

    const failed = "No pudimos conectar Google Calendar. Probá de nuevo.";
    let tokens: Awaited<ReturnType<typeof google.exchangeCode>>;
    try {
      tokens = await google.exchangeCode(credentials, data.code, data.origin);
    } catch (e) {
      console.error("google calendar [exchange]", e);
      throw new Error(failed);
    }
    if (!tokens) {
      throw new Error("Falta el permiso de Google Calendar. Conectá de nuevo y aceptalo.");
    }

    const previous = await readConnection(context.userId);
    if (previous === "unavailable") throw new Error("Google Calendar todavía no está disponible.");

    let calendarId: string;
    let created = false;
    try {
      const reuse =
        previous && (await google.calendarExists(tokens.accessToken, previous.calendar_id));
      calendarId = reuse
        ? previous.calendar_id
        : await google.createCalendar(tokens.accessToken, data.timeZone);
      created = !reuse;
    } catch (e) {
      console.error("google calendar [create]", e);
      throw new Error(failed);
    }

    const { error } = await supabaseAdmin.from("google_calendar_connections").upsert(
      {
        user_id: context.userId,
        refresh_token: tokens.refreshToken,
        calendar_id: calendarId,
        time_zone: data.timeZone,
        problem: null,
        ...(created ? { live_ids: null } : {}),
      },
      { onConflict: "user_id" },
    );
    if (error) {
      console.error(`google calendar [save]: ${error.message}`);
      if (created) {
        await google.deleteCalendar(tokens.accessToken, calendarId).catch(() => undefined);
      }
      throw new Error(failed);
    }
    return { ok: true };
  });

/**
 * Copies the account's saved activities and tasks to the "168" calendar, and
 * brings to 168 what the user created, changed or deleted there.
 */
export const syncGoogleCalendar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    if (!isObject(input)) throw new Error("Datos inválidos");
    return { timeZone: parseTimeZone(input.timeZone) };
  })
  .handler(
    async ({
      data,
      context,
    }): Promise<{
      result: GoogleSyncResult;
      removed?: RemovedItems;
      updated?: UpdatedItems;
      created?: CreatedItems;
    }> => {
      await limit("gcal-sync", context.userId, 90);
      const google = await import("@/lib/google-calendar.server");
      const { lockConnection, readConnection, unlockConnection } =
        await import("@/lib/google-calendar-link.server");
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { userId } = context;

      const credentials = google.readGoogleCredentials();
      if (!credentials) return { result: "off" };
      const found = await readConnection(userId);
      if (!found || found === "unavailable" || found.problem) return { result: "off" };
      if (!(await lockConnection(userId))) return { result: "busy" };

      const save = async (patch: {
        problem?: GoogleCalendarProblem;
        last_synced_at?: string;
        time_zone?: string;
        live_ids?: string[];
      }) => {
        const { error } = await supabaseAdmin
          .from("google_calendar_connections")
          .update(patch)
          .eq("user_id", userId);
        if (error) throw new Error(`google calendar [update]: ${error.message}`);
      };

      try {
        /* Read again: another sync may have finished just before the lock. */
        const connection = await readConnection(userId);
        if (!connection || connection === "unavailable") return { result: "off" };

        const { data: row, error } = await context.supabase
          .from("user_data")
          .select("value, updated_at")
          .eq("user_id", userId)
          .eq("key", "week168.v2")
          .maybeSingle();
        if (error) throw new Error(error.message);
        const saved = row?.value as unknown as Partial<Store> | null | undefined;
        /* Nothing saved yet: never read that as "delete every event". */
        if (!row || !saved || !Array.isArray(saved.activities)) return { result: "done" };

        const accessToken = await google.refreshAccessToken(credentials, connection.refresh_token);
        const { more, removed, updated, created } = await google.syncCalendar({
          accessToken,
          calendarId: connection.calendar_id,
          timeZone: data.timeZone,
          known: connection.live_ids,
          store: {
            ...saved,
            activities: saved.activities,
            tasks: Array.isArray(saved.tasks) ? saved.tasks : [],
          },
          saveKnown: (ids) => save({ live_ids: ids }),
          /* Only over the version that was read: a device may have just saved. */
          saveStore: async (store) => {
            const { data: updated, error: saveError } = await context.supabase
              .from("user_data")
              .update({ value: store as unknown as Json, updated_at: new Date().toISOString() })
              .eq("user_id", userId)
              .eq("key", "week168.v2")
              .eq("updated_at", row.updated_at)
              .select("key");
            if (saveError) throw new Error(saveError.message);
            if (updated.length === 0) throw new google.StoreChangedError();
          },
        });
        if (!more) {
          await save({ last_synced_at: new Date().toISOString(), time_zone: data.timeZone });
        }
        return { result: more ? "more" : "done", removed, updated, created };
      } catch (e) {
        if (e instanceof google.StoreChangedError) return { result: "more" };
        const problem =
          e instanceof google.GoogleAccessRevokedError
            ? "revoked"
            : e instanceof google.CalendarMissingError
              ? "calendar_missing"
              : null;
        if (problem) {
          await save({ problem });
          return { result: "reconnect" };
        }
        console.error("google calendar [sync]", e);
        throw new Error("No pudimos actualizar Google Calendar. Probá de nuevo en unos minutos.");
      } finally {
        await unlockConnection(userId);
      }
    },
  );

export const disconnectGoogleCalendar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await limit("gcal-disconnect", context.userId, 10);
    const { removeConnection } = await import("@/lib/google-calendar-link.server");
    try {
      await removeConnection(context.userId);
    } catch (e) {
      console.error("google calendar [disconnect]", e);
      throw new Error("No pudimos desconectar Google Calendar. Probá de nuevo.");
    }
    return { ok: true };
  });
