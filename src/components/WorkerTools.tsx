import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { BookOpen, Clock3, X } from "lucide-react";
import { salesRequest } from "../lib/sales";

export type DocumentKey = "policies" | "protocol";
export type Handbook = {
  doc: DocumentKey;
  title: string;
  version: number;
  body: string;
};
export type Signature = {
  person: string;
  name: string;
  doc: DocumentKey;
  version: number;
  signed: string;
  signature: string;
};
export type Entry = {
  day: string;
  minutes: number;
  meal: number;
  extra: number;
  start_time: string | null;
  end_time: string | null;
  reviewed?: string;
  submitted: string;
};
type Mine = {
  docs: Handbook[];
  today: string;
  entries: Entry[];
  signatures: Signature[];
  missing?: { day: string }[];
};
import { api, time, stamp } from "../lib/workforce";
import { useAuth } from "../lib/authContext";
export function Sheet({
  title,
  close,
  children,
  required = false,
}: {
  required?: boolean;
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  return (
    <dialog
      ref={(el) => {
        if (el && !el.open) el.showModal();
      }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      aria-label={title}
      className="workforce m-auto w-[95vw] max-w-2xl rounded-xl bg-white text-ink shadow-xl backdrop:bg-ink/50 dark:bg-slate-900 dark:text-white"
    >
      <header className="sticky top-0 z-10 flex items-center justify-between border-b bg-inherit px-5 py-3">
        <h2 className="font-bold">{title}</h2>
        {!required && (
          <button aria-label="Close" className="icon-button" onClick={close}>
            <X size={18} />
          </button>
        )}
      </header>
      <div className="space-y-4 p-5">{children}</div>
    </dialog>
  );
}
export function WorkForm({
  entry,
  save,
  busy,
}: {
  entry?: Entry;
  save: (body: Record<string, unknown>) => void;
  busy: boolean;
}) {
  const [minutes, setMinutes] = useState(entry?.minutes);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    save({
      minutes,
      meal: Number(f.get("meal")),
      extra: Number(f.get("extra")),
      start_time: f.get("start_time"),
      end_time: f.get("end_time"),
      confirmed_zero: f.has("zero"),
      note: f.get("note"),
    });
  }
  return (
    <form className="space-y-4" onSubmit={submit}>
      <p>
        Include all required work, setup, cleanup and travel between assigned
        jobs. Enter times for a single shift when applicable. Split overnight
        shifts by date.
      </p>
      <div className="grid grid-cols-2 gap-3">
        <label>
          Start
          <input
            type="time"
            name="start_time"
            defaultValue={entry?.start_time?.slice(0, 5)}
          />
        </label>
        <label>
          End
          <input
            type="time"
            name="end_time"
            defaultValue={entry?.end_time?.slice(0, 5)}
          />
        </label>
        <label>
          Unpaid meal (min)
          <input
            type="number"
            inputMode="numeric"
            min="0"
            max="1440"
            name="meal"
            required
            defaultValue={entry?.meal ?? 0}
          />
        </label>
        <label>
          Extra work (min)
          <input
            type="number"
            inputMode="numeric"
            min="0"
            max="1440"
            name="extra"
            required
            defaultValue={entry?.extra ?? 0}
          />
        </label>
      </div>
      <label>
        Total worked (hours)
        <input
          type="number"
          required
          min="0"
          max="24"
          step="any"
          inputMode="decimal"
          placeholder="e.g. 7.5"
          defaultValue={entry ? entry.minutes / 60 : undefined}
          onChange={(e) =>
            setMinutes(
              e.target.value
                ? Math.round(Number(e.target.value) * 60)
                : undefined,
            )
          }
        />
      </label>
      <p>
        Subtract unpaid meals and count extra work outside the shift once.{" "}
        {minutes !== undefined && <strong>Reporting {time(minutes)}.</strong>}
      </p>
      {minutes === 0 && (
        <label>
          <input type="checkbox" name="zero" required /> I confirm I worked zero
          hours, including any assigned work.
        </label>
      )}
      {entry && (
        <label>
          Reason for correction
          <input name="note" maxLength={1000} required />
        </label>
      )}
      <button disabled={busy} className="primary-button">
        {entry ? "Save correction" : "Submit daily hours"}
      </button>
    </form>
  );
}
function Reader({
  doc,
  signed,
  save,
  busy,
}: {
  doc: Handbook;
  signed?: Signature;
  save: (b: Record<string, unknown>) => void;
  busy: boolean;
}) {
  return (
    <article className="space-y-3 leading-6">
      <p className="font-semibold text-lagoon">
        Version {doc.version} ·{" "}
        {signed ? "Signed " + stamp(signed.signed) : "Signature required"}
      </p>
      {doc.body.split("\n").map((line, i) =>
        line.length < 90 && !line.startsWith("•") && !line.includes("___") ? (
          <h3 key={i} className="pt-3 text-base font-bold">
            {line}
          </h3>
        ) : (
          <p className="whitespace-pre-wrap" key={i}>
            {line}
          </p>
        ),
      )}
      {!signed && (
        <form
          className="space-y-4 border-t pt-4"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            save({
              doc: doc.doc,
              version: doc.version,
              signature: String(f.get("signature")).trim(),
              confirm: f.has("confirm"),
            });
          }}
        >
          <label>
            <input type="checkbox" name="confirm" required /> I have read this
            document and agree to the acknowledgment above.
          </label>
          <label>
            Type your legal name to sign
            <input
              required
              name="signature"
              autoComplete="name"
              minLength={2}
              maxLength={150}
            />
          </label>
          <button disabled={busy} className="primary-button">
            Sign {doc.title}
          </button>
        </form>
      )}
    </article>
  );
}

import type { SigningInbox } from "../lib/useSigningInbox";
export function WorkerTools({
  inbox,
  onExitPreview,
  fieldDashboard = false,
  preview = false,
  home,
}: {
  fieldDashboard?: boolean;
  preview?: boolean;
  onExitPreview?: () => void;
  inbox: SigningInbox;
  home: boolean;
}) {
  const { signOut } = useAuth();
  const { setOpen: setInboxOpen } = inbox;
  const [dismissed, dismiss] = useState("");
  const [mine, set] = useState<Mine>();
  const [view, open] = useState<DocumentKey | "portal" | "hours">();
  const [day, choose] = useState("");
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const [refresh, reload] = useState(0);
  useEffect(() => {
    let active = true;
    function load() {
      salesRequest<Mine>(api + (preview ? "preview" : "mine"))
        .then((m) => {
          if (active) {
            set(m);
            choose((d) => d || m.today);
            fail("");
          }
        })
        .catch((e) => {
          if (active) {
            fail(e.message);
            set(undefined);
          }
        });
    }
    function resume() {
      if (!document.hidden) {
        dismiss("");
        setInboxOpen(false);
        load();
      }
    }
    if (!preview) document.addEventListener("visibilitychange", resume);
    load();
    const timer = preview ? undefined : window.setInterval(load, 300000);
    if (!preview) window.addEventListener("focus", load);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", load);
    };
  }, [preview, refresh, setInboxOpen]);
  const { setPending, select, request } = inbox;
  useEffect(() => {
    setPending(
      (mine?.docs ?? [])
        .filter(
          (d) =>
            !mine?.signatures.some(
              (s) => s.doc === d.doc && s.version === d.version,
            ),
        )
        .map(({ doc, title, version }) => ({ doc, title, version })),
    );
    return () => setPending([]);
  }, [mine, setPending]);
  useEffect(() => {
    if (!request || !mine) return;
    if (request === "hours") {
      select(undefined);
      fail("");
      open("hours");
      return;
    }
    const d = mine.docs.find((item) => item.doc === request);
    select(undefined);
    if (!d) return;
    fail("");
    if (
      preview ||
      mine.signatures.some((s) => s.doc === d.doc && s.version === d.version)
    ) {
      open(request);
      return;
    }
    salesRequest(api + "open", "POST", { doc: request, version: d.version })
      .then(() => open(request))
      .catch((e) => fail(e.message));
  }, [mine, preview, request, select]);
  if (!mine)
    return error ? (
      <div role="alert">
        {error}{" "}
        <button className="text-button" onClick={() => reload(refresh + 1)}>
          Retry
        </button>
      </div>
    ) : null;
  const signed = (doc: Handbook) =>
    mine.signatures.find((s) => s.doc === doc.doc && s.version === doc.version);
  const pending = mine.docs.filter((d) => !signed(d));
  const doc = mine.docs.find((d) => d.doc === view);
  const entry = mine.entries.find((e) => e.day === day);
  async function save(path: string, b: Record<string, unknown>) {
    if (!mine) return;
    fail("");
    wait(true);
    try {
      if (preview) {
        if (path === "sign" && doc)
          set({
            ...mine,
            signatures: [
              ...mine.signatures,
              {
                person: "sample",
                name: "Preview",
                doc: doc.doc,
                version: doc.version,
                signed: new Date().toISOString(),
                signature: String(b.signature),
              },
            ],
          });
        if (path === "hours") {
          const clock = (t: unknown) =>
            Number(String(t).slice(0, 2)) * 60 + Number(String(t).slice(3));
          const shift = clock(b.end_time) - clock(b.start_time);
          if (
            ((b.start_time || b.end_time) &&
              (!b.start_time ||
                !b.end_time ||
                shift < Number(b.meal) ||
                shift - Number(b.meal) + Number(b.extra) !== b.minutes)) ||
            Number(b.minutes) + Number(b.meal) > 1440 ||
            Number(b.extra) > Number(b.minutes)
          ) {
            fail("Check your hours, breaks and additional minutes.");
            return;
          }
          set({
            ...mine,
            entries: [
              { ...b, day, submitted: new Date().toISOString() } as Entry,
              ...mine.entries,
            ],
          });
        }
      } else {
        await salesRequest(api + path, "POST", b);
        reload((n) => n + 1);
      }
      if (path === "sign") open("portal");
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const outstanding = pending.map((d) => d.doc + "-" + d.version).join("|");
  const required = pending.length > 0;
  const close = () => {
    dismiss(outstanding);
    open(undefined);
    fail("");
  };
  return (
    <div className="workforce mb-4">
      <div className="flex flex-wrap items-center gap-3">
        <button className="text-button gap-2" onClick={() => open("portal")}>
          <BookOpen size={17} />
          Employee Portal
        </button>
        {home && !fieldDashboard && (
          <button
            className="primary-button gap-2"
            onClick={() => open("hours")}
          >
            <Clock3 size={17} />
            Report time
          </button>
        )}
      </div>
      {!!pending.length && (
        <button
          className="mt-2 block text-left font-semibold text-amber-700 dark:text-amber-300"
          onClick={() => open("portal")}
        >
          Acknowledgment required · {pending.map((d) => d.title).join(" and ")}
        </button>
      )}
      {home &&
        (!!mine.missing?.length ||
          mine.entries.some((e) => e.day === mine.today)) && (
          <p className="mt-2 text-sm text-lagoon">
            {mine.entries.some((e) => e.day === mine.today)
              ? "Hours submitted today. "
              : ""}
            {mine.missing?.length
              ? "Missing " + mine.missing.length + " workdays."
              : ""}
          </p>
        )}
      {!inbox.open && (view || (required && dismissed !== outstanding)) && (
        <Sheet
          key={view ?? "portal"}

          title={
            (preview ? "Preview · " : "") +
            (doc?.title ??
              (view === "hours" ? "Daily hours" : "Employee Portal"))
          }
          close={close}
        >
          {preview && (
            <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-950">
              Practice only. Use a sample name. Nothing is saved or sent.
            </p>
          )}
          {preview && view === "portal" && mine.signatures.length > 0 && (
            <section className="rounded-lg border p-3">
              <h3 className="font-semibold">Owner notification preview</h3>
              {mine.signatures.map((s) => (
                <p key={s.doc} className="mt-2 text-sm">
                  Tyson signed {mine.docs.find((d) => d.doc === s.doc)?.title} ·
                  Version {s.version} · {stamp(s.signed)}
                </p>
              ))}
            </section>
          )}
          {required && view !== "hours" && (
            <div className="notice">
              {pending.length === 2
                ? "Please sign both current documents."
                : "Please sign the remaining document."}{" "}
              <button
                className="text-button"
                onClick={() => {
                  open("portal");
                  inbox.setOpen(true);
                }}
              >
                View notifications
              </button>{" "}
              <button
                className="text-button ml-3"
                onClick={() => (preview ? onExitPreview?.() : void signOut())}
              >
                {preview ? "Exit preview" : "Sign out"}
              </button>
            </div>
          )}
          {(!view || view === "portal") &&
            (["protocol", "policies"] as const).map((key) => {
              const d = mine.docs.find((x) => x.doc === key);
              return (
                <button
                  key={key}
                  className="block w-full rounded-lg border p-4 text-left"
                  disabled={!d}
                  onClick={() => inbox.select(key)}
                >
                  <strong>
                    {key === "protocol"
                      ? "Employee Protocol"
                      : "Employee Policies"}
                  </strong>
                  <span className="mt-1 block text-lagoon">
                    {d
                      ? "Version " +
                        d.version +
                        " · " +
                        (signed(d) ? "Acknowledged" : "Read and sign")
                      : "Awaiting publication"}
                  </span>
                </button>
              );
            })}
          {doc && (
            <>
              <button className="text-button" onClick={() => open("portal")}>
                ← Both documents
              </button>
              <Reader
                key={doc.doc + doc.version}
                doc={doc}
                signed={signed(doc)}
                busy={busy}
                save={(b) => save("sign", b)}
              />
            </>
          )}
          {view === "hours" && (
            <>
              {mine.missing?.map((m) => (
                <button
                  key={m.day}
                  className="text-button mr-2"
                  onClick={() => choose(m.day)}
                >
                  Missing · {m.day}
                </button>
              ))}
              <label>
                Work date
                <input
                  type="date"
                  value={day}
                  max={mine.today}
                  onChange={(e) => choose(e.target.value)}
                />
              </label>
              {entry ? (
                <p role="status">
                  {entry.reviewed ? "Reviewed" : "Submitted"} ·{" "}
                  {time(entry.minutes)} · {stamp(entry.submitted)}. Contact
                  management for corrections.
                </p>
              ) : (
                day && (
                  <WorkForm
                    key={day}
                    busy={busy}
                    save={(b) => save("hours", { ...b, day })}
                  />
                )
              )}
              <details>
                <summary>Submission history</summary>
                {mine.entries.map((e) => (
                  <p key={e.day}>
                    {e.day} · {time(e.minutes)} ·{" "}
                    {e.reviewed ? "Reviewed" : "Submitted"}
                  </p>
                ))}
              </details>
            </>
          )}
          {error && <p role="alert">{error}</p>}
        </Sheet>
      )}
    </div>
  );
}
