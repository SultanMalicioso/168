import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  deleteCalendar,
  GoogleAccessRevokedError,
  readGoogleCredentials,
  refreshAccessToken,
  revokeToken,
} from "@/lib/google-calendar.server";
import { isMissingTable } from "@/lib/pro-waitlist";

/* The stored connection of each user. Only the service role can reach it. */

export interface GoogleConnection {
  refresh_token: string;
  calendar_id: string;
  problem: string | null;
  last_synced_at: string | null;
  /** Events the last sync left in the calendar. */
  live_ids: string[] | null;
}

/** The connection, null without one, or "unavailable" if the table doesn't exist yet. */
export async function readConnection(
  userId: string,
): Promise<GoogleConnection | null | "unavailable"> {
  const { data, error } = await supabaseAdmin
    .from("google_calendar_connections")
    .select("refresh_token, calendar_id, problem, last_synced_at, live_ids")
    .eq("user_id", userId)
    .maybeSingle();
  if (isMissingTable(error)) return "unavailable";
  if (error) {
    console.error(`google calendar [read]: ${error.message}`);
    throw new Error("No pudimos leer la conexión con Google Calendar.");
  }
  return data;
}

/* Longer than the server lets one sync run. */
const LOCK_MS = 6 * 60_000;

/**
 * One sync at a time per account: with two, the changes of one could look to
 * the other as made by the user in Google. False if another one is running.
 */
export async function lockConnection(userId: string): Promise<boolean> {
  const now = Date.now();
  const { data, error } = await supabaseAdmin
    .from("google_calendar_connections")
    .update({ syncing_since: new Date(now).toISOString() })
    .eq("user_id", userId)
    .or(`syncing_since.is.null,syncing_since.lt.${new Date(now - LOCK_MS).toISOString()}`)
    .select("user_id");
  if (error) throw new Error(`google calendar [lock]: ${error.message}`);
  return data.length > 0;
}

export async function unlockConnection(userId: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from("google_calendar_connections")
    .update({ syncing_since: null })
    .eq("user_id", userId);
  if (error) console.error(`google calendar [unlock]: ${error.message}`);
}

/** Deletes the "168" calendar from Google, gives up the access and forgets it. */
export async function removeConnection(userId: string): Promise<void> {
  const connection = await readConnection(userId);
  if (!connection || connection === "unavailable") return;

  const credentials = readGoogleCredentials();
  if (credentials) {
    try {
      const token = await refreshAccessToken(credentials, connection.refresh_token);
      await deleteCalendar(token, connection.calendar_id);
      await revokeToken(connection.refresh_token).catch(() => undefined);
    } catch (e) {
      /* Access already revoked in Google: there is nothing left to undo there. */
      if (!(e instanceof GoogleAccessRevokedError)) throw e;
    }
  }

  const { error } = await supabaseAdmin
    .from("google_calendar_connections")
    .delete()
    .eq("user_id", userId);
  if (error) throw new Error(error.message);
}
