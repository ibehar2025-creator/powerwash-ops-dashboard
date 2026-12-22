import { createContext, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Settings, ClipboardCheck } from "lucide-react";
import { api, time, stamp } from "../lib/workforce";
import { Sheet, WorkForm } from "./WorkerTools";
import type { Entry, Signature, Handbook, DocumentKey } from "./WorkerTools";
import { salesRequest } from "../lib/sales";
type Kind = "employee" | "contractor";
type Calculation = {
  key: string;
  minutes: number;
  rate: number;
  earned: number;
  gap: number;
  due: number;
  ot: number;
  regular: number;
  overtime: number;
  premium: number;
  resolution?: { note: string };
  complete?: boolean;
};
const fields = {
  standard: "Completed service at 22% (include performed upsells)",
  first_visit: "Qualifying first visit at 32% (exclude from standard)",
  upsell: "Approved upsell sold (collected amount)",
  other: "Other creditable straight-time pay",
  premium: "Overtime premium already paid",
};
type Money = Record<keyof typeof fields, number>;
type Day = Calculation & {
  day: string;
  verified: boolean;
  work?: Entry & {
    input?: Money & {
      evidence: string;
      upsell_job?: string;
      upsell_rate?: number;
    };
  };
  assigned: {
    id: string;
    service_type: string;
    status: string;
    price: string;
    accepted: boolean;
    upsell_amount: string;
    base_commission_pct: string;
    upsell_commission_pct: string;
  }[];
};
type Person = {
  id: string;
  name: string;
  worker_type: Kind | null;
  active: boolean;
  days: Day[];
  week: Calculation;
};
type Report = {
  people: Person[];
  today: string;
  start: string;
  end: string;
  payday: string;
  docs: Handbook[];
  signatures: Signature[];
  events: {
    id: string;
    person: string;
    actor_name: string;
    day: string;
    action: string;
    note: string;
    recorded: string;
    snapshot: unknown;
  }[];
  changes: {
    id: string;
    person: string;
    kind: Kind;
    effective: string;
    changed_at: string;
    actor: string;
  }[];
};
type Save = (path: string, body: unknown) => Promise<boolean>;
const Context = createContext<{
  data?: Report;
  save: Save;
  busy: boolean;
  error: string;
} | null>(null);
const money = (n: number) => "$" + (n / 100).toFixed(2);
export function Classification({ id }: { id: string }) {
  const ctx = useContext(Context);
  const [show, open] = useState(false);
  const p = ctx?.data?.people.find((x) => x.id === id);
  if (!ctx || !p) return null;
  const label =
    p.worker_type === "contractor"
      ? "Independent Contractor"
      : p.worker_type
        ? "Employee"
        : "Classify";
  return (
    <div className="workforce">
      <button
        type="button"
        aria-label={"Classification for " + p.name}
        className="flex items-center gap-1 text-xs font-semibold text-lagoon"
        onClick={() => open(true)}
      >
        <Settings size={16} />
        {label}
      </button>
      {show && (
        <Sheet title={p.name} close={() => open(false)}>
          <p>
            Choose the classification that reflects the actual working
            relationship and applicable law. This setting controls access and
            does not establish legal status or change payroll.
          </p>
          <form
            className="space-y-4"
            onSubmit={async (e) => {
              e.preventDefault();
              if (
                await ctx.save("classify", {
                  person: id,
                  ...Object.fromEntries(new FormData(e.currentTarget)),
                })
              )
                open(false);
            }}
          >
            <label>
              Classification
              <select name="kind" required defaultValue={p.worker_type ?? ""}>
                <option value="" disabled>
                  Choose classification
                </option>
                <option value="employee">Employee</option>
                <option value="contractor">Independent Contractor</option>
              </select>
            </label>
            {!p.worker_type && (
              <label>
                Track from
                <input
                  required
                  name="effective"
                  type="date"
                  defaultValue={ctx.data?.today}
                  max={ctx.data?.today}
                />
              </label>
            )}
            <button disabled={ctx.busy} className="primary-button">
              Save classification
            </button>
          </form>
          {ctx.error && <p role="alert">{ctx.error}</p>}
          {ctx.data?.changes
            .filter((c) => c.person === id)
            .map((c) => (
              <p key={c.id}>
                {c.effective} · {c.kind} · {stamp(c.changed_at)} · Owner{" "}
                {c.actor}
              </p>
            ))}
        </Sheet>
      )}
    </div>
  );
}
function Publisher({
  data,
  save,
  busy,
}: {
  data: Report;
  save: Save;
  busy: boolean;
}) {
  const [draft, set] = useState<Handbook[]>([]);
  const [error, fail] = useState("");
  const current = (doc: DocumentKey) =>
    data.docs.find((d) => d.doc === doc) ?? {
      doc,
      version: 0,
      title: doc === "protocol" ? "Employee Protocol" : "Employee Policies",
      body: "",
    };
  return (
    <details className="border-t">
      <summary>Manage handbook versions</summary>
      <p>
        Publish only approved material changes. Each new version requires a
        fresh signature. Previous signatures stay on file.
      </p>
      <div className="my-3 flex flex-wrap gap-3">
        {(["protocol", "policies"] as const).map((key) => (
          <button
            key={key}
            className="text-button"
            onClick={() => set([current(key)])}
          >
            {current(key).title} ·{" "}
            {current(key).version ? "v" + current(key).version : "Unpublished"}
          </button>
        ))}
      </div>
      {!data.docs.length && (
        <label>
          Import private handbook (.json)
          <input
            type="file"
            accept=".json"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              try {
                const source = JSON.parse(await file.text());
                if (
                  !["protocol", "policies"].every(
                    (k) => typeof source[k] === "string" && source[k].trim(),
                  )
                )
                  throw Error();
                set(
                  [current("protocol"), current("policies")].map((d) => ({
                    ...d,
                    body: source[d.doc],
                  })),
                );
                fail("");
              } catch {
                fail("Select the two-part private handbook file.");
              }
            }}
          />
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      {!!draft.length && (
        <form
          className="space-y-3"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await save("publish", { docs: draft })) set([]);
          }}
        >
          {draft.map((d) => (
            <label key={d.doc}>
              {d.title} · v{d.version + 1}
              <textarea
                rows={12}
                required
                maxLength={120000}
                value={d.body}
                onChange={(e) =>
                  set(
                    draft.map((x) =>
                      x === d ? { ...x, body: e.target.value } : x,
                    ),
                  )
                }
              />
            </label>
          ))}
          <label>
            <input required type="checkbox" /> I reviewed the full text and
            require acknowledgment.
          </label>
          <button disabled={busy} className="primary-button">
            Publish and request signatures
          </button>{" "}
          <button type="button" onClick={() => set([])}>
            Cancel
          </button>
        </form>
      )}
    </details>
  );
}
function Verify({
  d,
  save,
  busy,
}: {
  d: Day;
  save: (body: object) => void;
  busy: boolean;
}) {
  return (
    <details>
      <summary>Review collections and creditable pay</summary>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          save({
            action: "verify",
            ...Object.fromEntries(
              Object.keys(fields).map((k) => [
                k,
                Math.round(Number(f.get(k)) * 100),
              ]),
            ),
            job: f.get("job"),
            note: f.get("note"),
            confirm: f.has("confirm"),
          });
        }}
      >
        <p>
          Use pre-tax dollars actually collected, allocated to this workday
          under the signed agreement. CRM completion can automatically mark a
          job paid. Verify receipts separately. Exclude tips, reimbursements and
          tax. Use other pay for documented exceptions and sales credits,
          without double counting. Upsells use the seller’s rate on the
          assignment, or the seller’s profile rate if another worker performed
          the job. Verify the rate against the signed agreement.
        </p>
        {(Object.keys(fields) as (keyof Money)[]).map((k) => (
          <label key={k}>
            {fields[k]}
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step=".01"
              required
              name={k}
              defaultValue={(d.work?.input?.[k] ?? 0) / 100}
            />
          </label>
        ))}
        <label>
          Completed upsell job ID, if sold
          <input name="job" defaultValue={d.work?.input?.upsell_job ?? ""} />
        </label>
        <label>
          Receipt, agreement and allocation notes
          <textarea
            required
            maxLength={1000}
            name="note"
            defaultValue={d.work?.input?.evidence}
          />
        </label>
        <label>
          <input type="checkbox" required name="confirm" /> I verified
          collections and eligibility, including seller, completion, and any
          personally obtained, signed and accepted first visit.
        </label>
        <button disabled={busy} className="primary-button">
          Verify earnings and hours
        </button>
      </form>
    </details>
  );
}
function Check({
  c,
  weekly = false,
  save,
  busy,
}: {
  c: Calculation;
  weekly?: boolean;
  save: (b: object) => void;
  busy: boolean;
}) {
  return (
    <div className={c.due && !c.resolution ? "notice" : ""}>
      <strong>
        {weekly ? "Weekly wage check" : "Daily estimate"} · {time(c.minutes)} ·{" "}
        {money(c.earned)} verified · {money(c.rate)}/h floor
      </strong>
      {weekly && (
        <p>
          {c.complete
            ? "Closed week"
            : "Provisional · open week, unverified pay or missing hours"}{" "}
          · Regular rate {money(c.regular)}/h · OT {time(c.ot)} · Premium{" "}
          {money(c.overtime)} · Already credited {money(c.premium)}
        </p>
      )}
      <p>
        {weekly ? "Potential adjustment" : "Estimated shortfall"} {money(c.due)}
        {c.resolution ? " · Resolved — " + c.resolution.note : ""}
      </p>
      {c.due > 0 && !c.resolution && c.complete && (
        <form
          className="flex flex-wrap items-end gap-2 py-2"
          onSubmit={(e) => {
            e.preventDefault();
            save({
              action: weekly ? "resolve-week" : "resolve-day",
              note: new FormData(e.currentTarget).get("note"),
            });
          }}
        >
          <label>
            Resolution note
            <input required name="note" maxLength={1000} />
          </label>
          <button disabled={busy} className="text-button">
            Resolve alert
          </button>
        </form>
      )}
    </div>
  );
}

function Review({
  person: p,
  data,
  save,
  busy,
  filter,
}: {
  person: Person;
  data: Report;
  save: Save;
  busy: boolean;
  filter: string;
}) {
  const signatures = data.signatures.filter((s) => s.person === p.id);
  const [archive, showArchive] = useState<Handbook>();
  const [archiveError, setArchiveError] = useState("");
  const review = (day: string, key: string, b: object) =>
    save("review", { person: p.id, day, key, ...b });
  return (
    <article className="space-y-3 border-t py-4">
      <h3 className="text-base font-bold">
        {p.name} · {p.worker_type ?? "Unclassified"} {!p.active && "· Inactive"}
      </h3>
      {p.worker_type === "employee" &&
        data.docs.map((d) => {
          const s = signatures.find(
            (x) => x.doc === d.doc && x.version === d.version,
          );
          return (
            <p key={d.doc}>
              {d.title} v{d.version} ·{" "}
              <strong>{s ? stamp(s.signed) : "Signature required"}</strong>
            </p>
          );
        })}
      {!!signatures.length && (
        <details>
          <summary>Signature history</summary>
          {archiveError && <p role="alert">{archiveError}</p>}
          {archive && (
            <Sheet
              title={archive.title + " v" + archive.version}
              close={() => showArchive(undefined)}
            >
              <p className="whitespace-pre-wrap">{archive.body}</p>
            </Sheet>
          )}
          {signatures.map((s) => (
            <p key={s.doc + s.version}>
              {s.name} ·{" "}
              <button
                className="font-semibold text-lagoon underline"
                onClick={async () => {
                  try {
                    setArchiveError("");
                    showArchive(
                      await salesRequest<Handbook>(
                        api + "archive?doc=" + s.doc + "&version=" + s.version,
                      ),
                    );
                  } catch (e) {
                    setArchiveError((e as Error).message);
                  }
                }}
              >
                {s.doc} v{s.version}
              </button>{" "}
              · Signed by {s.signature} · {stamp(s.signed)}
            </p>
          ))}
        </details>
      )}
      {!!p.days.length && (
        <>
          <Check
            key={p.week.key}
            c={p.week}
            weekly
            busy={busy}
            save={(b) => review(data.start, p.week.key, b)}
          />
          {p.days
            .filter((d) => !filter || d.day === filter)
            .map((d) => (
              <div key={d.key} className="rounded-lg border p-3">
                <strong>
                  {d.day} ·{" "}
                  {d.work
                    ? d.work.reviewed
                      ? "Reviewed"
                      : "Submitted"
                    : d.assigned.some((j) => j.status === "completed")
                      ? "Missing hours"
                      : "Scheduled · no submission"}
                </strong>
                {d.assigned.map((j) => (
                  <p key={j.id}>
                    {j.id} · {j.service_type} · {j.status} · ${j.price} · CRM
                    rates {Math.round(+j.base_commission_pct * 100)}% /{" "}
                    {Math.round(+j.upsell_commission_pct * 10000) / 100}%{" "}
                    {j.accepted && "· Signed contract"}{" "}
                    {Number(j.upsell_amount) > 0 &&
                      "· Upsell $" + j.upsell_amount}
                  </p>
                ))}
                {d.work && (
                  <>
                    <p>
                      {stamp(d.work.submitted)} ·{" "}
                      {d.work.start_time?.slice(0, 5)}{" "}
                      {d.work.end_time && "to " + d.work.end_time.slice(0, 5)} ·
                      Meal {d.work.meal} min · Extra {d.work.extra} min
                    </p>
                    {!!d.work.input?.upsell && (
                      <p>
                        Verified upsell rate ·{" "}
                        {Math.round(
                          (d.work.input.upsell_rate ?? 0.15) * 10000,
                        ) / 100}
                        %
                      </p>
                    )}
                    {!d.verified && (
                      <p className="notice">
                        Earnings unverified. The warning assumes no credit until
                        review.
                      </p>
                    )}
                    <Check
                      c={{ ...d, complete: d.verified }}
                      save={(b) => review(d.day, d.key, b)}
                      busy={busy}
                    />
                    <Verify
                      d={d}
                      save={(b) => review(d.day, d.key, b)}
                      busy={busy}
                    />
                    <details>
                      <summary>Correct hours</summary>
                      <WorkForm
                        entry={d.work}
                        busy={busy}
                        save={(b) =>
                          review(d.day, d.key, { ...b, action: "correct" })
                        }
                      />
                    </details>
                  </>
                )}
              </div>
            ))}
        </>
      )}
      <details>
        <summary>Week audit trail</summary>
        {data.events
          .filter((e) => e.person === p.id)
          .map((e) => (
            <details key={e.id}>
              <summary>
                {e.day} · {e.action} · {e.actor_name} · {stamp(e.recorded)} ·{" "}
                {e.note}
              </summary>
              <pre className="whitespace-pre-wrap text-xs">
                {JSON.stringify(e.snapshot, null, 2)}
              </pre>
            </details>
          ))}
      </details>
    </article>
  );
}
export function Workforce({
  visible,
  children,
  refreshTeam,
}: {
  refreshTeam: () => Promise<void>;
  visible: boolean;
  children: ReactNode;
}) {
  const [data, set] = useState<Report>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [day, choose] = useState("");
  const [single, limit] = useState(false);
  const [person, select] = useState("");
  const [refresh, reload] = useState(0);
  useEffect(() => {
    if (!visible) return;
    let active = true;
    salesRequest<Report>(api + "admin?day=" + day)
      .then((r) => {
        if (!Array.isArray(r?.people))
          throw Error("Employee records unavailable");
        if (active) {
          set(r);
          fail("");
        }
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, [visible, refresh, day]);
  async function save(path: string, body: unknown) {
    wait(true);
    fail("");
    try {
      await salesRequest(api + path, "POST", body);
      reload((n) => n + 1);
      if (path === "classify") void refreshTeam().catch(() => undefined);
      return true;
    } catch (e) {
      fail((e as Error).message);
      return false;
    } finally {
      wait(false);
    }
  }
  const people =
    data?.people.filter(
      (p) =>
        p.worker_type === "employee" ||
        p.days.length ||
        data.signatures.some((s) => s.person === p.id),
    ) ?? [];
  const alerts = people.filter(
    (p) =>
      (p.week.due && !p.week.resolution) ||
      p.days.some((d) => (d.due && !d.resolution) || !d.verified),
  ).length;
  return (
    <Context.Provider value={{ data, save, busy, error }}>
      {children}
      {visible && (
        <div className="workforce mt-4 rounded-lg border bg-white px-4 dark:border-slate-700 dark:bg-slate-900">
          {error && (
            <p role="alert">
              {error}{" "}
              <button onClick={() => reload((n) => n + 1)}>Refresh</button>
            </p>
          )}
          {data && (
            <details>
              <summary>
                <ClipboardCheck size={17} className="mr-2 inline text-lagoon" />
                Employee records · {alerts} people to review this week ·{" "}
                {people.reduce(
                  (n, p) =>
                    n +
                    (p.active && p.worker_type === "employee"
                      ? data.docs.filter(
                          (d) =>
                            !data.signatures.some(
                              (s) =>
                                s.person === p.id &&
                                s.doc === d.doc &&
                                s.version === d.version,
                            ),
                        ).length
                      : 0),
                  0,
                )}{" "}
                outstanding signatures
              </summary>
              <Publisher data={data} save={save} busy={busy} />
              <div className="my-4 grid gap-3 sm:grid-cols-2">
                <label>
                  Person
                  <select
                    value={person}
                    onChange={(e) => select(e.target.value)}
                  >
                    <option value="">All employee records</option>
                    {people.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Date in pay period
                  <input
                    type="date"
                    max={data.today}
                    value={day || data.today}
                    onChange={(e) => choose(e.target.value)}
                  />
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={single}
                    onChange={(e) => limit(e.target.checked)}
                  />{" "}
                  Only show this date’s entries
                </label>
                <button
                  className="text-button"
                  onClick={() => reload((n) => n + 1)}
                >
                  Refresh records
                </button>
              </div>
              <p className="font-semibold">
                Week and pay period {data.start} – {data.end} · Tuesday payday{" "}
                {data.payday}
              </p>
              <p className="mb-4">
                Daily warnings are estimates. Weekly checks assume covered,
                nonexempt Texas work and all submitted time. Verify missing
                hours and credits. Resolution records a decision only. Payroll
                stays unchanged.
              </p>
              {people
                .filter((p) => !person || person === p.id)
                .map((p) => (
                  <Review
                    key={p.id}
                    person={p}
                    data={data}
                    save={save}
                    busy={busy}
                    filter={single ? day || data.today : ""}
                  />
                ))}
            </details>
          )}
        </div>
      )}
    </Context.Provider>
  );
}
