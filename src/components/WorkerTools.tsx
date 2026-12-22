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
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const minutes = Math.round(Number(f.get("hours")) * 60);
    if (
      minutes === 0 &&
      !window.confirm("Confirm you worked zero hours on this day?")
    )
      return;
    save({
      minutes,
      confirmed_zero: minutes === 0,
      ...(entry ? { note: f.get("note") } : {}),
    });
  }
  return (
    <form className="space-y-4" onSubmit={submit}>
      <label>
        Total hours worked
        <input
          name="hours"
          type="number"
          required
          min="0"
          max="24"
          step="any"
          inputMode="decimal"
          placeholder="e.g. 7.5"
          defaultValue={
            entry ? Number((entry.minutes / 60).toFixed(2)) : undefined
          }
        />
      </label>
      {entry && (
        <label>
          Reason for correction
          <input name="note" maxLength={1000} required />
        </label>
      )}
      <button disabled={busy} className="primary-button">
        {entry ? "Save correction" : "Submit hours"}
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

  portalActive,
  fieldDashboard = false,
  preview = false,
  home,
}: {
  portalActive: boolean;
  fieldDashboard?: boolean;
  preview?: boolean;

  inbox: SigningInbox;
  home: boolean;
}) {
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
      choose(mine.today);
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
      if (path === "sign") {
        if (portalActive) close();
        else open("portal");
      }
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
  const documentCards = (["protocol", "policies"] as const).map((key) => {
    const d = mine.docs.find((x) => x.doc === key);
    return (
      <button
        key={key}
        className="block w-full rounded-lg border border-slate-200 bg-white p-4 text-left hover:border-lagoon dark:border-slate-700 dark:bg-slate-900 dark:hover:border-lagoon"
        disabled={!d}
        onClick={() => inbox.select(key)}
      >
        <strong className="flex items-center gap-2 text-base">
          <BookOpen size={18} className="text-lagoon" />
          {key === "protocol" ? "Employee Protocol" : "Employee Policies"}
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
  });
  return (
    <div className="workforce">
      {portalActive && (
        <section className="mx-auto max-w-4xl space-y-4">
          <p className="font-semibold">
            {required
              ? "Read and sign the outstanding documents."
              : "Both documents acknowledged."}
          </p>
          <div className="grid gap-4 sm:grid-cols-2">{documentCards}</div>
          {!view && error && <p role="alert">{error}</p>}
        </section>
      )}
      {home && !fieldDashboard && (
        <button
          className="primary-button gap-2"
          onClick={() => inbox.select("hours")}
        >
          <Clock3 size={17} />
          Report time
        </button>
      )}
      {home && !!pending.length && (
        <button
          className="my-2 block text-left font-semibold text-amber-700 dark:text-amber-300"
          onClick={() => open("portal")}
        >
          Acknowledgment required · {pending.map((d) => d.title).join(" and ")}
        </button>
      )}
      {home && mine.entries.some((e) => e.day === mine.today) && (
        <p className="my-2 text-sm text-lagoon">Hours submitted today.</p>
      )}
      {home &&
        mine.missing
          ?.filter((m) => m.day < mine.today)
          .map((m) => (
            <button
              key={m.day}
              className="my-2 mr-2 text-button"
              onClick={() => {
                choose(m.day);
                fail("");
                open("hours");
              }}
            >
              Missing hours · {m.day}
            </button>
          ))}
      {!inbox.open &&
        (view || (!portalActive && required && dismissed !== outstanding)) && (
          <Sheet
            key={view ?? "portal"}

            title={
              doc?.title ??
              (view === "hours" ? "Report time · " + day : "Employee Portal")
            }
            close={close}
          >
            {required && view !== "hours" && (
              <div className="notice">
                {pending.length === 2
                  ? "Please sign both current documents."
                  : "Please sign the remaining document."}
              </div>
            )}
            {(!view || view === "portal") && documentCards}
            {doc && (
              <>
                <button
                  className="text-button"
                  onClick={() => (portalActive ? close() : open("portal"))}
                >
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
              </>
            )}
            {error && <p role="alert">{error}</p>}
          </Sheet>
        )}
    </div>
  );
}
