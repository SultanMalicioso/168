import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { finishGoogleCalendar } from "@/lib/google-calendar.functions";
import { syncGoogleNow } from "@/lib/google-calendar-sync";

/** Google sends the user back here after they accept (or cancel). */
export const Route = createFileRoute("/auth_/google-calendar")({
  ssr: false,
  head: () => ({
    meta: [{ title: "Conectando Google Calendar · 168" }, { name: "robots", content: "noindex" }],
  }),
  component: GoogleCalendarCallback,
});

function GoogleCalendarCallback() {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  /* The code works once: don't send it twice if the effect runs again. */
  const sent = useRef(false);

  useEffect(() => {
    if (sent.current) return;
    sent.current = true;

    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const state = params.get("state");
    window.history.replaceState(null, "", window.location.pathname);
    if (!code || !state) {
      setError(
        params.get("error") === "access_denied"
          ? "Cancelaste la conexión con Google Calendar."
          : "No pudimos conectar Google Calendar.",
      );
      return;
    }

    void (async () => {
      try {
        await finishGoogleCalendar({
          data: {
            code,
            state,
            origin: window.location.origin,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : "No pudimos conectar Google Calendar.");
        return;
      }
      /* Connected: if this first copy fails, it is retried on the next visit. */
      await syncGoogleNow().catch(() => undefined);
      void navigate({ to: "/auth", replace: true });
    })();
  }, [navigate]);

  return (
    <div className="min-h-screen bg-background flex items-center justify-center px-4">
      <div className="text-center space-y-3">
        {error ? (
          <>
            <p className="text-sm text-muted-foreground">{error}</p>
            <button
              className="text-sm underline underline-offset-4"
              onClick={() => void navigate({ to: "/auth", replace: true })}
            >
              Volver a tu cuenta
            </button>
          </>
        ) : (
          <>
            <Loader2 className="h-6 w-6 animate-spin mx-auto text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              Conectando y copiando tu semana a Google Calendar…
            </p>
          </>
        )}
      </div>
    </div>
  );
}
