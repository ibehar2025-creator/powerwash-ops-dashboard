import { useState } from "react";
import type { DocumentKey } from "../components/WorkerTools";

export type Reminder = { doc: DocumentKey; title: string; version: number };
export function useSigningInbox() {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<Reminder[]>([]);
  const [request, select] = useState<DocumentKey | "hours">();
  return { open, setOpen, pending, setPending, request, select };
}
export type SigningInbox = ReturnType<typeof useSigningInbox>;
