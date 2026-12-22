import {
  CalendarDays,
  Clock,
  CheckCircle2,
  Ban,
  AlertTriangle,
} from "lucide-react";
import type { JobStatus } from "../types/business";
const badges = {
  scheduled: [
    CalendarDays,
    "bg-blue-100 text-blue-900 dark:bg-blue-950 dark:text-blue-200",
  ],
  "in progress": [
    Clock,
    "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
  ],
  completed: [
    CheckCircle2,
    "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
  ],
  canceled: [
    Ban,
    "bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-100",
  ],
  "past due": [
    AlertTriangle,
    "bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-200",
  ],
} as const;
export function JobBadge({ status }: { status: JobStatus }) {
  const [Icon, tone] = badges[status] ?? badges.scheduled;
  return (
    <span
      className={
        "inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-1 text-xs font-semibold capitalize " +
        tone
      }
    >
      <Icon aria-hidden size={13} className="shrink-0" />
      {status}
    </span>
  );
}

import { PanelsTopLeft, Waves } from "lucide-react";
export function ServiceIcon({ service }: { service: string }) {
  const Icon = /window/i.test(service) ? PanelsTopLeft : Waves;
  return <Icon size={16} className="inline" aria-hidden />;
}
