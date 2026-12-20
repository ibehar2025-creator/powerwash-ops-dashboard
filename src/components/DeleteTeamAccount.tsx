import { useState } from "react";
import { Trash2 } from "lucide-react";

export function DeleteTeamAccount({ name, disabled, onDelete }: { name: string; disabled: boolean; onDelete: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  if (!open) return <button type="button" className="mt-3 text-sm font-semibold text-rose-600 hover:underline dark:text-rose-300" disabled={disabled} onClick={() => setOpen(true)}><Trash2 size={15} className="mr-1 inline" />Delete account</button>;
  return <div className="mt-4 space-y-3 rounded-lg border border-rose-300 p-3 dark:border-rose-800">
    <p className="text-sm font-semibold text-rose-700 dark:text-rose-300">Delete {name}'s account?</p>
    <p className="text-xs leading-5 text-slate-500 dark:text-slate-400">This permanently removes their sign-in and personal profile and signs them out. Job assignments, earnings and payments remain linked to an anonymized account; check any unpaid amounts and future assignments first. They can sign up again if they have a valid signup code.</p>
    <label className="block text-xs font-semibold">Type DELETE to confirm<input className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base text-ink dark:border-slate-700 dark:bg-slate-950 dark:text-white" value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" /></label>
    <div className="flex gap-2"><button type="button" className="text-button flex-1" disabled={disabled} onClick={() => { setOpen(false); setConfirmation(""); }}>Cancel</button><button type="button" className="flex-1 rounded-lg bg-rose-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-50" disabled={disabled || confirmation !== "DELETE"} onClick={() => void onDelete()}>Delete forever</button></div>
  </div>;
}
