import { useEffect } from "react";
import { pendingJobIds } from "./api";
import type { Job } from "../types/business";
export function useJobSync(
  jobs: Job[] | undefined,
  clear: (ids: Set<string>) => void,
) {
  const key = JSON.stringify(
    jobs?.filter((j) => j.syncPending).map((j) => j.id) ?? [],
  );
  useEffect(() => {
    if (key === "[]") return;
    let active = true;
    let delay = 4000;
    async function poll() {
      if (!document.hidden) {
        try {
          const ids = await pendingJobIds();
          if (active && Array.isArray(ids)) {
            const done = new Set<string>(
              (JSON.parse(key) as string[]).filter((id) => !ids.includes(id)),
            );
            if (done.size) clear(done);
          }
        } catch {
          /* The saved job stays pending until confirmed. */
        }
      }
      delay = Math.min(delay * 2, 60000);
      if (active) timer = setTimeout(poll, delay);
    }
    let timer = setTimeout(poll, delay);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [key, clear]);
  return key !== "[]";
}
