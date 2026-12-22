import { useEffect, useRef, useState, type ReactNode } from "react";
import { X, Phone, Navigation, DollarSign } from "lucide-react";
import type { Job, JobStatus, Customer } from "../types/business";
import { payoutCurrency } from "../lib/calculations";

export function FieldDialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      className="field-dialog rounded-xl bg-white text-ink dark:bg-slate-900 dark:text-white"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}

export function Contact({ job, phone }: { job: Job; phone?: string }) {
  const destination =
    job.address?.trim() ||
    (Number.isFinite(job.latitude) && Number.isFinite(job.longitude)
      ? job.latitude + "," + job.longitude
      : "");
  return (
    <>
      {phone?.trim() && (
        <a className="text-button gap-2" href={"tel:" + phone}>
          <Phone size={16} />
          Call
        </a>
      )}
      {destination && (
        <a
          className="text-button gap-1 !px-1"
          target="_blank"
          rel="noreferrer"
          href={
            "https://www.google.com/maps/search/?api=1&query=" +
            encodeURIComponent(destination)
          }
        >
          <Navigation size={16} />
          Directions
        </a>
      )}
    </>
  );
}
function DetailBox({
  label,
  children,
  wide = false,
}: {
  label: string;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <div
      className={`min-w-0 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-700 dark:bg-slate-800 ${wide ? "col-span-2" : ""}`}
    >
      <dt className="text-[12px] font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
        {label}
      </dt>
      <dd className="mt-0.5 font-semibold leading-5">{children}</dd>
    </div>
  );
}

const statuses: JobStatus[] = [
  "scheduled",
  "in progress",
  "completed",
  "canceled",
  "past due",
];
export function EmployeeJobModal({
  job,
  customer,
  assigned,
  onClose,
  onSave,
  onEarnings,
}: {
  job: Job;
  customer?: Customer;
  assigned: boolean;
  onClose: () => void;
  onSave: (id: string, patch: Partial<Job>) => Promise<void>;
  onEarnings: (notes?: string) => void;
}) {
  const [status, setStatus] = useState(job.status);
  const [notes, setNotes] = useState(job.notes);
  const [saving, wait] = useState(false);
  const [error, fail] = useState("");
  const phone = customer?.phone?.trim();
  const dirty = status !== job.status || notes !== job.notes;
  function close() {
    if (
      !saving &&
      (!dirty || window.confirm("Discard your changes to this job?"))
    )
      onClose();
  }
  async function save() {
    if (
      saving ||
      !dirty ||
      (status === "canceled" &&
        !window.confirm("Cancel this job and remove it from upcoming stops?"))
    )
      return;
    wait(true);
    fail("");
    try {
      await onSave(job.id, {
        ...(status !== job.status ? { status } : {}),
        ...(notes !== job.notes ? { notes } : {}),
      });
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const control =
    "mt-1 block w-full rounded-lg border border-slate-300 p-3 font-normal capitalize dark:border-slate-600";
  return (
    <FieldDialog title="Job details" onClose={close}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-xl font-bold">Job details</h2>
        <button
          aria-label="Close job details"
          className="icon-button shrink-0"
          onClick={close}
        >
          <X size={18} />
        </button>
      </div>
      <dl className="grid grid-cols-2 gap-2">
        <DetailBox label="Name" wide>
          <span className="text-lg font-bold">
            {customer?.name || "Customer"}
          </span>
          <p className="mt-1 text-sm font-normal text-slate-700 dark:text-slate-200">
            {job.address || "Address unavailable. Contact dispatch."}
          </p>
        </DetailBox>
        <div className="relative col-span-2 flex min-h-12 items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-700 dark:bg-slate-800">
          <dt className="text-[12px] font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
            Phone
          </dt>
          <dd>
            {phone ? (
              <a
                className="flex items-center gap-2 font-semibold text-lagoon after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-cyan-500 dark:text-cyan-300"
                href={"tel:" + phone}
                aria-label={"Call homeowner at " + phone}
              >
                <Phone aria-hidden size={16} />
                {phone}
              </a>
            ) : (
              <span className="text-sm text-slate-600 dark:text-slate-300">
                No phone number
              </span>
            )}
          </dd>
        </div>
        <DetailBox label="Date">
          {new Date(job.date + "T12:00").toLocaleDateString("en-US", {
            weekday: "short",
            month: "short",
            day: "numeric",
          })}
        </DetailBox>
        <DetailBox label="Time">{job.time || "TBD"}</DetailBox>
        <DetailBox label="Service">
          {job.serviceType || "Unspecified"}
        </DetailBox>
        <DetailBox label="Price">
          <span className="tabular-nums text-emerald-800 dark:text-emerald-300">
            {payoutCurrency.format(job.price)}
          </span>
        </DetailBox>
      </dl>
      {job.employeeInstructions && (
        <aside className="mt-3 rounded-lg bg-amber-50 p-3 text-amber-950">
          <strong>Instructions from manager</strong>
          <p className="whitespace-pre-wrap">{job.employeeInstructions}</p>
        </aside>
      )}
      <div className="my-3 grid auto-cols-fr grid-flow-col gap-2">
        <Contact job={job} />
        {assigned && job.status !== "canceled" && (
          <button
            className="primary-button gap-1 !px-1"
            disabled={saving || status === "canceled"}
            onClick={() => onEarnings(notes === job.notes ? undefined : notes)}
          >
            <DollarSign size={16} className="hidden min-[350px]:block" />
            Earnings &amp; tip
          </button>
        )}
      </div>
      {assigned && job.status !== "canceled" ? (
        <div className="space-y-3">
          <label className="block font-semibold">
            Status
            <select
              aria-label="Status"
              className={control}
              value={status}
              onChange={(e) => setStatus(e.target.value as JobStatus)}
            >
              {statuses.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          <label className="block font-semibold">
            Operational notes
            <textarea
              className={control + " min-h-24 normal-case"}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </label>
          {error && <p role="alert">{error}</p>}
          <button
            className="primary-button w-full"
            disabled={saving || !dirty}
            onClick={save}
          >
            {saving ? "Saving…" : "Save job update"}
          </button>
        </div>
      ) : (
        <p>
          {job.status === "canceled"
            ? "Canceled · Contact dispatch to reschedule."
            : "This job is no longer assigned to you."}
        </p>
      )}
    </FieldDialog>
  );
}
