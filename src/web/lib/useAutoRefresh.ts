import { useEffect, useRef } from "react";

export function useAutoRefresh(refresh: () => void | Promise<void>, intervalMs: number | null = 15_000, enabled = true) {
  const refreshRef = useRef(refresh);
  const running = useRef(false);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  useEffect(() => {
    const run = async () => {
      if (!enabled || document.visibilityState !== "visible" || running.current) return;
      running.current = true;
      try {
        await refreshRef.current();
      } finally {
        running.current = false;
      }
    };
    const timer = intervalMs === null ? null : window.setInterval(() => void run(), intervalMs);
    document.addEventListener("visibilitychange", run);
    window.addEventListener("focus", run);
    return () => {
      if (timer !== null) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", run);
      window.removeEventListener("focus", run);
    };
  }, [enabled, intervalMs]);
}
