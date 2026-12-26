import { useCallback, useEffect, useState } from "react";
import { CalendarDays, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  disconnectGoogleCalendar,
  getGoogleCalendarStatus,
  startGoogleCalendar,
  type GoogleCalendarStatus,
} from "@/lib/google-calendar.functions";
import { GOOGLE_SYNCED_EVENT, stopGoogleSync, syncGoogleNow } from "@/lib/google-calendar-sync";

const message = (e: unknown) =>
  e instanceof Error && e.message ? e.message : "No pudimos completar la acción.";

const PROBLEM = {
  revoked: "Google ya no le da acceso a 168. Volvé a conectar para seguir actualizando.",
  calendar_missing:
    "El calendario «168» ya no está en tu Google. Volvé a conectar para crearlo de nuevo.",
};

/** Link with Google Calendar, in the account page. Hidden until the server supports it. */
export function GoogleCalendarCard() {
  const [status, setStatus] = useState<GoogleCalendarStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await getGoogleCalendarStatus());
    } catch (e) {
      console.error("google calendar status", e);
    }
  }, []);

  useEffect(() => {
    void load();
    const onSynced = () => void load();
    window.addEventListener(GOOGLE_SYNCED_EVENT, onSynced);
    return () => window.removeEventListener(GOOGLE_SYNCED_EVENT, onSynced);
  }, [load]);

  if (!status?.available) return null;

  const connect = async () => {
    setBusy(true);
    try {
      const { url } = await startGoogleCalendar({ data: { origin: window.location.origin } });
      window.location.assign(url);
    } catch (e) {
      setBusy(false);
      toast.error(message(e));
    }
  };

  const sync = async () => {
    setBusy(true);
    try {
      if ((await syncGoogleNow()) === "done") toast.success("Google Calendar actualizado.");
    } catch (e) {
      toast.error(message(e));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      await disconnectGoogleCalendar();
      stopGoogleSync();
      await load();
      toast.success("Google Calendar desconectado.");
    } catch (e) {
      toast.error(message(e));
    } finally {
      setBusy(false);
    }
  };

  const working = status.connected && !status.problem;

  return (
    <section aria-labelledby="google-calendar" className="mt-6 rounded-2xl border p-6 space-y-4">
      <div>
        <h2 id="google-calendar" className="font-display text-xl flex items-center gap-2">
          <CalendarDays className="h-4 w-4" aria-hidden />
          Google Calendar
        </h2>
        <p className="text-sm text-muted-foreground mt-1">
          {status.problem
            ? PROBLEM[status.problem]
            : working
              ? "Conectado. Tus actividades con horario y tareas con fecha aparecen en el calendario «168» de tu Google."
              : "Mirá tus actividades con horario y tareas con fecha en Google Calendar. Se guardan en un calendario aparte, «168»: no vemos ni tocamos tus otros calendarios."}
        </p>
        {working && (
          <p className="text-xs text-muted-foreground mt-2">
            {status.lastSyncedAt
              ? `Última actualización: ${new Date(status.lastSyncedAt).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short", hour12: false })}. `
              : "Todavía sin actualizar. "}
            Lo que crees, borres, renombres o cambies de horario en ese calendario también cambia en
            168. Las actividades esenciales quedan solo en 168.
          </p>
        )}
      </div>

      <div className="flex gap-2">
        {working ? (
          <Button
            variant="outline"
            className="flex-1 gap-1.5"
            disabled={busy}
            onClick={() => void sync()}
          >
            {busy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="h-4 w-4" />
            )}
            Actualizar ahora
          </Button>
        ) : (
          <Button
            variant="outline"
            className="flex-1 gap-1.5"
            disabled={busy}
            onClick={() => void connect()}
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            {status.connected ? "Volver a conectar" : "Conectar Google Calendar"}
          </Button>
        )}

        {status.connected && (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="ghost" disabled={busy}>
                Desconectar
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>¿Desconectar Google Calendar?</AlertDialogTitle>
                <AlertDialogDescription>
                  Se borra el calendario «168» de tu Google, incluidos los eventos que hayas
                  agregado ahí a mano. Tus datos en 168 y tus otros calendarios no cambian.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancelar</AlertDialogCancel>
                <AlertDialogAction onClick={() => void disconnect()}>Desconectar</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </div>
    </section>
  );
}
