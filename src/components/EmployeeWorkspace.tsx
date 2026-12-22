import { useJobSync } from "../lib/useJobSync";
import { useSigningInbox, type SigningInbox } from "../lib/useSigningInbox";
import { SigningReminders } from "./SigningReminders";
import { WorkerTools } from "./WorkerTools";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { FormEvent } from "react";
import {
  BookOpen,
  Clock3,
  BadgeDollarSign,
  Bell,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  DollarSign,
  FileSignature,
  Home,
  MapPinned,
  Menu,
  Plus,
  Sparkles,
  RefreshCw,
  X,
} from "lucide-react";
import {
  createEmployeePreview,
  previewEarnings,
  previewContract,
} from "../lib/employeePreview";
import { ProfileMenu } from "./ProfileMenu";
import { EmployeePayrollStatements } from "./EmployeePayrollStatements";
import { EmployeeContractFlow } from "./EmployeeContractFlow";
import {
  ReimbursementDetails,
  ReimbursementEditor,
  ReimbursementForm,
  ReimbursementHistory,
} from "./Reimbursements";
import {
  reimbursementDraft,
  reimbursementPayload,
} from "../lib/reimbursements";
import {
  loadEmployeePayroll,
  loadEmployeeWorkspace,
  loadReadNotificationKeys,
  markNotificationsRead,
  saveEmployeeJobPatch,
  submitEmployeeEarnings,
} from "../lib/api";
import type { EmployeeWorkspaceSnapshot } from "../lib/api";
import { useAuth } from "../lib/authContext";
import { EmployeeJobModal, Contact, FieldDialog } from "./FieldJob";
import { JobBadge, ServiceIcon } from "./JobStatus";
import {
  payoutCurrency as currency,
  isoToday,
  jobDisplayStatus,
  isUpcomingJob,
} from "../lib/calculations";
import {
  loadThemePreference,
  saveThemePreference,
  themeIsDark,
} from "../lib/themePreference";
import type {
  ContractSubmission,
  EarningSubmission,
  Job,
  JobAssignment,
  PayrollRun,
} from "../types/business";

type EmployeeTab =
  "home" | "schedule" | "map" | "earnings" | "contracts" | "portal";
const tabs: Array<{ id: EmployeeTab; label: string; icon: typeof Home }> = [
  { id: "home", label: "Home", icon: Home },
  { id: "schedule", label: "Schedule", icon: CalendarDays },
  { id: "map", label: "Map", icon: MapPinned },
  { id: "earnings", label: "Earnings", icon: BadgeDollarSign },
  { id: "contracts", label: "Contracts", icon: FileSignature },
  { id: "portal", label: "Employee Portal", icon: BookOpen },
];

const employeeInputClass =
  "mt-2 w-full rounded-lg border border-slate-200 bg-white px-3 py-3 font-normal text-ink outline-none focus:border-lagoon dark:border-slate-700 dark:bg-slate-950 dark:text-white";
const employeeTextareaClass = `${employeeInputClass} min-h-28 resize-y`;
const employeeRefreshCooldownMs = 10_000;
const BusinessMap = lazy(() =>
  import("./BusinessMap").then((module) => ({ default: module.BusinessMap })),
);

function moneyTotal(
  items: EarningSubmission[],
  statusesToInclude: EarningSubmission["status"][],
) {
  return items
    .filter((item) => statusesToInclude.includes(item.status))
    .reduce((sum, item) => sum + item.totalEarnings, 0);
}

function statusStyle(status: string) {
  if (status === "approved" || status === "paid" || status === "completed")
    return "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-200";
  if (status === "rejected" || status === "past due")
    return "bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-200";
  return "bg-blue-100 text-blue-700 dark:bg-blue-500/15 dark:text-blue-200";
}

export function EmployeeWorkspace({
  preview,
  contractor = false,
  onExitPreview,
}: {
  contractor?: boolean;
  preview?: boolean;
  onExitPreview?: () => void;
}) {
  const { user } = useAuth();
  const inbox = useSigningInbox();
  const isContractor = preview ? contractor : user.workerType === "contractor";
  const isEmployee = preview ? !contractor : user.workerType === "employee";
  const [data, setData] = useState<EmployeeWorkspaceSnapshot | null>(null);
  const [activeTab, setActiveTab] = useState<EmployeeTab>("home");
  const [menuOpen, setMenuOpen] = useState(false);
  const [themePreference, setThemePreference] = useState(() =>
    loadThemePreference(user.id),
  );
  const [darkMode, setDarkMode] = useState(() =>
    themeIsDark(loadThemePreference(user.id)),
  );
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [initialError, setInitialError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [selectedJob, setSelectedJob] = useState<Job | null>(null);
  const [draftNote, setDraftNote] = useState<string>();
  const [earningsJob, setEarningsJob] = useState<Job | null>(null);
  const [reimbursementOpen, setReimbursementOpen] = useState(false);
  const [statements, setStatements] = useState<PayrollRun[]>([]);
  const activeRefresh = useRef<Promise<void> | null>(null);
  const lastRefreshAttemptAt = useRef(0);
  const hasWorkspaceData = useRef(false);
  const mounted = useRef(true);

  const [payrollError, setPayrollError] = useState(false);
  const [payrollTime, setPayrollTime] = useState("");
  const [updated, setUpdated] = useState("");
  const revision = useRef(0);
  const payrollBusy = useRef(false);
  const refreshPayroll = useCallback(async () => {
    if (preview || payrollBusy.current) return;
    payrollBusy.current = true;
    try {
      const payroll = await loadEmployeePayroll();
      if (!payroll) throw new Error();
      if (mounted.current) {
        setStatements(payroll.statements);
        setPayrollTime(new Date().toLocaleTimeString());
        setPayrollError(false);
      }
    } catch {
      if (mounted.current) setPayrollError(true);
    } finally {
      payrollBusy.current = false;
    }
  }, [preview]);
  useEffect(() => {
    void refreshPayroll();
  }, [refreshPayroll]);
  const refreshWorkspace = useCallback(
    (options: { initial?: boolean; force?: boolean } = {}) => {
      if (preview) {
        setData(
          (current) => current ?? createEmployeePreview(isoToday(), contractor),
        );
        setInitialLoading(false);
        return Promise.resolve();
      }
      if (activeRefresh.current) return activeRefresh.current;
      const now = Date.now();
      if (
        !options.initial &&
        !options.force &&
        now - lastRefreshAttemptAt.current < employeeRefreshCooldownMs
      )
        return Promise.resolve();
      lastRefreshAttemptAt.current = now;
      if (options.initial) setInitialLoading(true);
      else setRefreshing(true);
      setRefreshError("");
      if (options.initial) setInitialError("");
      const start = revision.current;
      const request = loadEmployeeWorkspace()
        .then((snapshot) => {
          if (!snapshot)
            throw new Error("The employee workspace is unavailable.");
          if (!mounted.current) return;
          if (start !== revision.current) return;
          setData(snapshot);
          setUpdated(new Date().toLocaleTimeString());
          hasWorkspaceData.current = true;
        })
        .catch((nextError) => {
          if (!mounted.current) return;
          const message =
            nextError instanceof Error
              ? nextError.message
              : "Unable to refresh employee workspace.";
          if (hasWorkspaceData.current) setRefreshError(message);
          else setInitialError(message);
        })
        .finally(() => {
          activeRefresh.current = null;
          if (!mounted.current) return;
          setInitialLoading(false);
          setRefreshing(false);
        });
      activeRefresh.current = request;
      return request;
    },
    [preview, contractor],
  );

  useEffect(() => {
    mounted.current = true;
    void refreshWorkspace({ initial: true, force: true });
    return () => {
      mounted.current = false;
    };
  }, [refreshWorkspace, refreshPayroll]);

  useEffect(() => {
    if (!preview) saveThemePreference(user.id, themePreference);
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () =>
      setDarkMode(
        themePreference === "dark" ||
          (themePreference === "system" && media.matches),
      );
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [themePreference, user.id, preview]);

  useEffect(() => {
    const refresh = () => void refreshWorkspace();
    const interval = window.setInterval(() => {
      if (!document.hidden) refresh();
    }, 14 * 60_000);
    const dispatchRefresh = () => void refreshWorkspace({ force: true });
    navigator.serviceWorker?.addEventListener("message", dispatchRefresh);
    const payTimer = window.setInterval(() => {
      if (!document.hidden) void refreshPayroll();
    }, 5 * 60_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(interval);
      window.clearInterval(payTimer);
      navigator.serviceWorker?.removeEventListener("message", dispatchRefresh);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshWorkspace, refreshPayroll]);

  const clearSynced = useCallback(
    (ids: Set<string>) =>
      setData((current) =>
        current
          ? {
              ...current,
              jobs: current.jobs.map((j) =>
                ids.has(j.id) ? { ...j, syncPending: false } : j,
              ),
            }
          : current,
      ),
    [],
  );
  const pending = useJobSync(data?.jobs, clearSynced);
  const employee = data?.employee;
  const assignmentMap = useMemo(
    () =>
      new Map(
        (data?.assignments ?? []).map((assignment) => [
          assignment.jobId,
          assignment,
        ]),
      ),
    [data?.assignments],
  );
  const customerMap = useMemo(
    () =>
      new Map(
        (data?.customers ?? []).map((customer) => [customer.id, customer]),
      ),
    [data?.customers],
  );
  const today = isoToday();
  const assignedJobs = (data?.jobs ?? []).filter((job) =>
    assignmentMap.has(job.id),
  );
  const jobsToday = assignedJobs.filter((job) => job.date === today);

  async function updateJob(
    jobId: string,
    patch: Pick<Partial<Job>, "status" | "notes">,
  ) {
    if (preview) {
      setData((current) =>
        current
          ? {
              ...current,
              jobs: current.jobs.map((job) =>
                job.id === jobId ? { ...job, ...patch } : job,
              ),
            }
          : current,
      );
      setSelectedJob(null);
      return;
    }
    const saved = await saveEmployeeJobPatch(jobId, patch);
    if (!saved) throw new Error("The job could not be saved.");
    revision.current++;
    setData((current) =>
      current
        ? {
            ...current,
            jobs: current.jobs.map((job) => (job.id === jobId ? saved : job)),
          }
        : current,
    );
    setSelectedJob(null);
  }

  const content = initialLoading ? (
    <div className="grid min-h-[420px] place-items-center">
      <p className="text-sm font-semibold text-slate-500">
        Loading your workspace...
      </p>
    </div>
  ) : initialError ? (
    <div className="rounded-lg border border-rose-200 bg-rose-50 p-5 text-rose-700">
      <p className="font-semibold">Employee workspace could not load</p>
      <p className="mt-1 text-sm">{initialError}</p>
      <button
        className="primary-button mt-4"
        onClick={() => void refreshWorkspace({ initial: true, force: true })}
      >
        Try again
      </button>
    </div>
  ) : data ? (
    <>
      {isEmployee && (
        <WorkerTools
          portalActive={activeTab === "portal"}
          inbox={inbox}
          preview={preview}
          home={activeTab === "home"}
          fieldDashboard
        />
      )}
      {activeTab === "home" && (
        <>
          <EmployeeHome
            actions={
              <div className="field-actions">
                <button
                  type="button"
                  className="primary-button gap-2"
                  onClick={() => setReimbursementOpen(true)}
                >
                  <Plus size={17} />
                  Request reimbursement
                </button>
                {isEmployee && (
                  <button
                    type="button"
                    className="primary-button gap-2"
                    onClick={() => inbox.select("hours")}
                  >
                    <Clock3 size={17} />
                    Report time
                  </button>
                )}
              </div>
            }
            data={data}
            jobsToday={jobsToday}
            assignmentMap={assignmentMap}
            customerMap={customerMap}
            onJob={setSelectedJob}
          />
        </>
      )}
      {activeTab === "schedule" && (
        <EmployeeSchedule
          jobs={assignedJobs}
          customerMap={customerMap}
          onJob={setSelectedJob}
        />
      )}
      {activeTab === "map" && (
        <Suspense
          fallback={
            <div className="grid min-h-80 place-items-center rounded-lg border border-slate-200 bg-white text-sm font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-900">
              Loading map...
            </div>
          }
        >
          <BusinessMap
            employeeView
            customers={data.customers}
            jobs={assignedJobs}
            solicitations={[]}
            onSaveJobCoordinates={async () => undefined}
            onCreateSolicitation={async () => undefined}
            onUpdateSolicitation={async () => undefined}
            onDeleteSolicitation={async () => undefined}
          />
        </Suspense>
      )}
      {activeTab === "earnings" && (
        <>
          {payrollError && (
            <div
              role="alert"
              className="mb-4 rounded-xl bg-amber-50 p-4 text-amber-950"
            >
              Statements unavailable.{" "}
              {payrollTime && "Showing statements from " + payrollTime}
              <button className="primary-button ml-2" onClick={refreshPayroll}>
                Retry statements
              </button>
            </div>
          )}
          <EmployeePayrollStatements statements={statements} />
          <div className="mt-5">
            <EmployeeEarnings
              earnings={data.earnings}
              reimbursements={data.reimbursements}
              payouts={data.payouts}
              jobs={assignedJobs.filter((j) => j.status !== "canceled")}
              customerMap={customerMap}
              onSubmit={setEarningsJob}
            />
          </div>
          <div className="mt-5">
            <ReimbursementHistory requests={data.reimbursements ?? []} />
          </div>
        </>
      )}
      {activeTab === "contracts" && (
        <EmployeeContractFlow
          submitContract={preview ? previewContract : undefined}
          employeeId={preview ? employee?.id : undefined}
          jobs={assignedJobs}
          customers={data.customers}
          onSubmitted={(contract) => (
            revision.current++,
            setData((current) =>
              current
                ? {
                    ...current,
                    contracts: [
                      contract,
                      ...current.contracts.filter(
                        (item) => item.id !== contract.id,
                      ),
                    ],
                  }
                : current,
            )
          )}
        />
      )}
    </>
  ) : null;

  const reimbursementModal = reimbursementOpen && (
    <ReimbursementForm
      preview={preview}
      onClose={() => setReimbursementOpen(false)}
      onSaved={(item) => {
        revision.current++;
        setData((current) =>
          current
            ? {
                ...current,
                reimbursements: [
                  item,
                  ...(current.reimbursements ?? []).filter(
                    (existing) => existing.id !== item.id,
                  ),
                ],
              }
            : current,
        );
        setReimbursementOpen(false);
      }}
    />
  );

  return (
    <div className={darkMode ? "field-shell dark" : "field-shell"}>
      <div className="flex min-h-screen bg-slate-100 text-slate-700 dark:bg-slate-950 dark:text-slate-200">
        <aside className="hidden w-64 shrink-0 border-r border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 lg:block">
          <div className="mb-6 rounded-lg bg-ink p-4 text-white">
            <p className="text-sm text-cyan-100">The</p>
            <h1 className="text-xl font-bold">Powerwashing Pros</h1>
            <p className="mt-2 text-xs text-slate-300">
              {isContractor ? "Contractor" : "Team"} field workspace
            </p>
          </div>
          <EmployeeNav
            showPortal={isEmployee}
            active={activeTab}
            onChoose={setActiveTab}
          />
        </aside>
        <main className="min-w-0 flex-1 overflow-x-hidden">
          {preview && isContractor && (
            <div className="employee-preview-banner flex items-center justify-between gap-3 bg-amber-100 px-4 py-2 text-sm font-semibold text-amber-900">
              <span>
                {isContractor ? "Contractor" : "Employee"} preview - changes are
                not saved
              </span>
              <button
                className="shrink-0 rounded-md border border-amber-300 bg-white px-3 py-1"
                onClick={onExitPreview}
              >
                Return to owner
              </button>
            </div>
          )}
          <header
            className={`${preview && contractor ? "" : "app-header "}border-b border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900`}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <button
                  className="icon-button lg:hidden"
                  onClick={() => setMenuOpen(true)}
                  aria-label="Open navigation"
                >
                  <Menu size={18} />
                </button>
                <div className="min-w-0">
                  <p className="text-xs font-semibold uppercase text-lagoon">
                    {isContractor ? "Contractor" : "Employee"} workspace
                  </p>
                  <h1 className="truncate text-2xl font-bold text-ink dark:text-white">
                    {tabs.find((tab) => tab.id === activeTab)?.label}
                  </h1>
                  <p className="truncate text-xs text-slate-500">
                    {employee?.name ?? user.name}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {refreshing && (
                  <span className="hidden sm:inline-flex items-center gap-1.5 rounded-lg bg-slate-100 px-2 py-2 text-[11px] font-semibold text-slate-500 dark:bg-slate-800 dark:text-slate-300">
                    <RefreshCw className="animate-spin" size={13} />
                    Updating...
                  </span>
                )}
                <EmployeeNotifications
                  onJob={setSelectedJob}
                  inbox={inbox}
                  preview={preview}
                  data={data}
                  statements={statements}
                  assignmentMap={assignmentMap}
                />
                <ProfileMenu
                  returnToOwner={
                    preview && !contractor ? onExitPreview : undefined
                  }
                  theme={themePreference}
                  onTheme={setThemePreference}
                  employee={employee}
                  previewRole={isContractor ? "contractor" : "employee"}
                  preview={preview}
                />
              </div>
            </div>
          </header>
          <div className="p-4 sm:p-6">
            {refreshError && data && (
              <div className="mb-4 flex flex-col gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200 sm:flex-row sm:items-center sm:justify-between">
                <span>
                  Couldn’t update: {refreshError} Your existing information is
                  still shown.
                </span>
                <button
                  className="shrink-0 font-semibold underline"
                  disabled={refreshing}
                  onClick={() => void refreshWorkspace({ force: true })}
                >
                  {refreshing ? "Retrying..." : "Try again"}
                </button>
              </div>
            )}
            {data && !preview && (
              <div className="mb-2 flex items-center justify-between gap-2 text-sm text-slate-600 dark:text-slate-300">
                <span role="status">
                  {pending
                    ? "Job saved · Sheet sync pending"
                    : "Updated " + updated}
                </span>
                <button
                  type="button"
                  className="text-button gap-1"
                  disabled={refreshing}
                  onClick={() => void refreshWorkspace({ force: true })}
                >
                  <RefreshCw size={15} />
                  Refresh
                </button>
              </div>
            )}
            {content}
          </div>
        </main>
        {menuOpen && (
          <div className="fixed inset-0 z-[70] lg:hidden">
            <button
              className="absolute inset-0 bg-ink/45"
              onClick={() => setMenuOpen(false)}
              aria-label="Close navigation"
            />
            <aside className="absolute bottom-0 left-0 top-0 w-[min(82vw,320px)] bg-white p-4 shadow-soft dark:bg-slate-900">
              <div className="mb-5 flex items-center justify-between">
                <strong className="text-ink dark:text-white">
                  {isContractor ? "Contractor" : "Employee"} menu
                </strong>
                <button
                  className="icon-button"
                  onClick={() => setMenuOpen(false)}
                >
                  <X size={17} />
                </button>
              </div>
              <EmployeeNav
                showPortal={isEmployee}
                active={activeTab}
                onChoose={(tab) => {
                  setActiveTab(tab);
                  setMenuOpen(false);
                }}
              />
            </aside>
          </div>
        )}
        {selectedJob && (
          <EmployeeJobModal
            job={selectedJob}
            customer={customerMap.get(selectedJob.customerId)}
            assigned={
              assignmentMap.has(selectedJob.id) &&
              assignedJobs.find((j) => j.id === selectedJob.id)?.status !==
                "canceled"
            }
            onClose={() => setSelectedJob(null)}
            onSave={updateJob}
            onEarnings={(note) => {
              setDraftNote(note);
              setEarningsJob(selectedJob);
            }}
          />
        )}
        {reimbursementModal}{" "}
        {earningsJob && (
          <EarningsModal
            notes={selectedJob ? draftNote : undefined}
            name={customerMap.get(earningsJob.customerId)?.name || "Customer"}
            submitEarnings={preview ? previewEarnings : undefined}
            job={earningsJob}
            employeeId={preview ? employee?.id : undefined}
            assignment={assignmentMap.get(earningsJob.id)}
            contracts={(data?.contracts ?? []).filter(
              (contract) =>
                contract.jobId === earningsJob.id &&
                contract.status !== "rejected",
            )}
            existing={data?.earnings.find(
              (item) => item.jobId === earningsJob.id,
            )}
            onOpenContracts={() => {
              if (
                selectedJob &&
                !window.confirm(
                  "Leave this job and discard unsaved changes to open Contracts?",
                )
              )
                return;
              setSelectedJob(null);
              setEarningsJob(null);
              setActiveTab("contracts");
            }}
            onClose={() => setEarningsJob(null)}
            onSaved={(saved) => {
              revision.current++;
              setSelectedJob(null);
              setData((current) =>
                current
                  ? {
                      ...current,
                      jobs: current.jobs.map((job) =>
                        job.id === earningsJob.id
                          ? {
                              ...job,
                              status: "completed",
                              notes:
                                selectedJob && draftNote !== undefined
                                  ? draftNote
                                  : job.notes,
                              syncPending: !preview,
                            }
                          : job,
                      ),
                      earnings: current.earnings.some(
                        (item) => item.id === saved.id,
                      )
                        ? current.earnings.map((item) =>
                            item.id === saved.id ? saved : item,
                          )
                        : [saved, ...current.earnings],
                    }
                  : current,
              );
              setEarningsJob(null);
            }}
          />
        )}
      </div>
    </div>
  );
}

function EmployeeNav({
  active,
  onChoose,
  showPortal,
}: {
  showPortal: boolean;
  active: EmployeeTab;
  onChoose: (tab: EmployeeTab) => void;
}) {
  return (
    <nav className="space-y-1">
      {tabs
        .filter((tab) => tab.id !== "portal" || showPortal)
        .map((tab) => {
          const Icon = tab.icon;
          return (
            <button
              aria-current={active === tab.id ? "page" : undefined}
              key={tab.id}
              className={`nav-item ${active === tab.id ? "active" : ""}`}
              onClick={() => onChoose(tab.id)}
            >
              <Icon size={18} />
              {tab.label}
            </button>
          );
        })}
    </nav>
  );
}

function EmployeeHome({
  actions,
  data,
  jobsToday,
  assignmentMap,
  customerMap,
  onJob,
}: {
  actions: React.ReactNode;
  data: EmployeeWorkspaceSnapshot;
  jobsToday: Job[];
  assignmentMap: Map<string, unknown>;
  customerMap: Map<string, EmployeeWorkspaceSnapshot["customers"][number]>;
  onJob: (job: Job) => void;
}) {
  const pending =
    moneyTotal(data.earnings, ["pending"]) +
    (data.reimbursements ?? [])
      .filter((item) => item.status === "pending")
      .reduce((sum, item) => sum + item.amount, 0);
  const approved =
    moneyTotal(data.earnings, ["approved"]) +
    (data.reimbursements ?? [])
      .filter((item) => item.status === "approved")
      .reduce((sum, item) => sum + item.amount, 0);
  const today = isoToday();
  const upcoming = data.jobs
    .filter((job) => assignmentMap.has(job.id) && isUpcomingJob(job, today))
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        Number(b.status === "in progress") -
          Number(a.status === "in progress") ||
        a.time.localeCompare(b.time),
    );
  const next = upcoming[0],
    customer = next && customerMap.get(next.customerId);
  return (
    <div className="space-y-4">
      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-700 dark:bg-slate-900">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm font-semibold text-slate-600 dark:text-slate-300">
          <span>
            {jobsToday.filter((j) => isUpcomingJob(j, today)).length} remaining
            today · {jobsToday.filter((j) => j.status === "completed").length}{" "}
            finished
          </span>
          {next && <JobBadge status={next.status} />}
        </div>
        {next ? (
          <>
            <p className="font-semibold text-lagoon dark:text-cyan-300">
              {next.date === today
                ? "Today"
                : formatScheduleDate(next.date, {
                    weekday: "short",
                    month: "short",
                    day: "numeric",
                  })}{" "}
              · {next.time} · <ServiceIcon service={next.serviceType} />{" "}
              {next.serviceType}
            </p>
            <h2 className="my-1 text-2xl font-bold">
              {customer?.name || "Customer"}
            </h2>
            <p className="break-words text-base">
              {next.address || "Ask dispatch for the address"}
            </p>
            {next.employeeInstructions && (
              <p className="my-2 font-semibold text-amber-800 dark:text-amber-200">
                Access instructions in job details
              </p>
            )}
            <div className="stop-links mt-3 flex flex-wrap gap-2">
              <button
                className="primary-button w-full sm:w-auto sm:grow"
                onClick={() => onJob(next)}
              >
                Open job details
              </button>
              <Contact job={next} phone={customer?.phone} />
            </div>
          </>
        ) : (
          <p>No remaining stops in your schedule window.</p>
        )}
      </section>
      {actions}
      {upcoming.length > 1 && (
        <section>
          <h3 className="mb-2 text-lg font-bold">Later stops</h3>
          <div className="grid gap-3 lg:grid-cols-2">
            {upcoming.slice(1).map((job) => (
              <button
                key={job.id}
                className="rounded-xl border border-slate-200 bg-white p-4 text-left dark:border-slate-700 dark:bg-slate-900"
                onClick={() => onJob(job)}
              >
                <span className="flex flex-wrap justify-between gap-2">
                  <strong>
                    {job.date === today
                      ? "Today"
                      : formatScheduleDate(job.date, {
                          weekday: "short",
                          month: "short",
                          day: "numeric",
                        })}{" "}
                    · {job.time}
                  </strong>
                  <JobBadge status={job.status} />
                </span>
                <strong className="mt-1 block text-lg">
                  {customerMap.get(job.customerId)?.name || "Customer"}
                </strong>
                {job.address || "Address unavailable"}
                <span className="block text-sm">
                  {job.serviceType}{" "}
                  {job.employeeInstructions ? " · Access instructions" : ""}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <MiniMetric
          label="Awaiting approval"
          value={currency.format(pending)}
          detail="Earnings and expenses"
          icon={DollarSign}
          tone="amber"
        />
        <MiniMetric
          label="Approved unpaid"
          value={currency.format(approved)}
          detail="Ready for payment"
          icon={BadgeDollarSign}
          tone="emerald"
        />
      </div>
    </div>
  );
}

function MiniMetric({
  label,
  value,
  detail,
  icon: Icon,
  tone = "cyan",
}: {
  label: string;
  value: string;
  detail: string;
  icon: typeof Home;
  tone?: "cyan" | "blue" | "amber" | "emerald";
}) {
  const tones = {
    cyan: "bg-cyan-50 text-cyan-700 dark:bg-cyan-500/10 dark:text-cyan-200",
    blue: "bg-blue-50 text-blue-700 dark:bg-blue-500/10 dark:text-blue-200",
    amber:
      "bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-200",
    emerald:
      "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-200",
  };
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-slate-500">{label}</p>
          <p className="mt-3 text-2xl font-bold text-ink dark:text-white">
            {value}
          </p>
        </div>
        <span
          className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${tones[tone]}`}
        >
          <Icon size={19} />
        </span>
      </div>
      <p className="mt-2 text-xs text-slate-500">{detail}</p>
    </div>
  );
}

function EmployeeSchedule({
  jobs,
  customerMap,
  onJob,
}: {
  jobs: Job[];
  customerMap: Map<string, EmployeeWorkspaceSnapshot["customers"][number]>;
  onJob: (job: Job) => void;
}) {
  const [weekOffset, setWeekOffset] = useState(0);
  const jobsByDate = useMemo(() => {
    const result = new Map<string, Job[]>();
    jobs.forEach((job) =>
      result.set(
        job.date,
        [...(result.get(job.date) ?? []), job].sort((a, b) =>
          a.time.localeCompare(b.time),
        ),
      ),
    );
    return result;
  }, [jobs]);
  const today = isoToday();
  const currentWeekStart = startOfWeek(today);
  const from = addDay(today, -7),
    to = addDay(today, 7);
  const weekStart = addDay(currentWeekStart, weekOffset * 7);
  const dates = useMemo(
    () => Array.from({ length: 7 }, (_, index) => addDay(weekStart, index)),
    [weekStart],
  );
  const weekEnd = dates[6];
  const weekJobs = dates.reduce(
    (total, date) => total + (jobsByDate.get(date)?.length ?? 0),
    0,
  );
  const rangeLabel = `${formatScheduleDate(weekStart, { month: "short", day: "numeric", year: "numeric" })} - ${formatScheduleDate(weekEnd, { month: "short", day: "numeric", year: "numeric" })}`;

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900 sm:p-5">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-lagoon">
            Assigned work
          </p>
          <h2 className="text-2xl font-bold text-ink dark:text-white">
            Your schedule
          </h2>
        </div>
        <div className="flex items-center gap-2 self-start lg:self-auto">
          <button
            type="button"
            className="icon-button h-12 w-12"
            onClick={() => setWeekOffset((value) => value - 1)}
            title="Previous week"
            disabled={weekOffset <= -1}
            aria-label="Previous week"
          >
            <ChevronLeft size={20} />
          </button>
          <button
            type="button"
            className="text-button min-h-12 px-5"
            onClick={() => setWeekOffset(0)}
          >
            Today
          </button>
          <button
            type="button"
            className="icon-button h-12 w-12"
            onClick={() => setWeekOffset((value) => value + 1)}
            title="Next week"
            disabled={weekOffset >= 1}
            aria-label="Next week"
          >
            <ChevronRight size={20} />
          </button>
          <span className="hidden min-h-12 items-center rounded-lg bg-lagoon px-5 text-sm font-semibold text-white sm:inline-flex">
            Week
          </span>
        </div>
      </div>
      <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <h3 className="text-xl font-bold text-ink dark:text-white">
          {rangeLabel}
        </h3>
        <p className="text-sm text-slate-500">
          {weekJobs} assigned {weekJobs === 1 ? "job" : "jobs"}
          {weekOffset !== 0 ? " in available dates" : ""}
        </p>
      </div>
      <p className="mt-2 text-sm">
        Assignments available{" "}
        {formatScheduleDate(from, { month: "short", day: "numeric" })} –{" "}
        {formatScheduleDate(to, { month: "short", day: "numeric" })}
      </p>
      <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
        {dates.map((date) => {
          const dayJobs = jobsByDate.get(date) ?? [];
          const isToday = date === isoToday();
          return (
            <article
              key={date}
              className={`xl:min-h-72 rounded-xl border bg-slate-50/70 p-4 dark:bg-slate-950/40 ${isToday ? "border-lagoon ring-2 ring-lagoon/10" : "border-slate-200 dark:border-slate-700"}`}
            >
              <div className="flex items-baseline justify-between gap-2">
                <h4 className="text-lg font-bold text-ink dark:text-white">
                  {formatScheduleDate(date, { weekday: "short" })}{" "}
                  {Number(date.slice(8))}
                </h4>
                <span className="text-sm text-slate-500">{date.slice(5)}</span>
              </div>
              <div className="mt-4 space-y-3">
                {dayJobs.map((job) => {
                  const customer = customerMap.get(job.customerId);
                  return (
                    <button
                      key={job.id}
                      className="w-full rounded-xl border border-slate-200 bg-white p-4 text-left transition hover:border-lagoon hover:shadow-sm dark:border-slate-700 dark:bg-slate-900"
                      onClick={() => onJob(job)}
                    >
                      <span className="text-sm font-semibold text-slate-600 dark:text-slate-300">
                        {job.time}
                      </span>
                      <strong className="mt-1 block text-base text-ink dark:text-white">
                        {customer?.name ?? "Customer"}
                      </strong>
                      <span className="mt-1 block text-sm text-slate-600 dark:text-slate-400">
                        {job.address}
                      </span>
                      <span className="mt-1 block text-sm text-slate-600 dark:text-slate-400">
                        {job.serviceType}
                      </span>
                      <JobBadge status={jobDisplayStatus(job)} />
                      {job.employeeInstructions && (
                        <span className="block text-sm">
                          Access instructions
                        </span>
                      )}
                    </button>
                  );
                })}
                {!dayJobs.length && (
                  <div className="rounded-xl border border-dashed border-slate-300 px-4 py-5 text-base text-slate-500 dark:border-slate-700 dark:text-slate-400">
                    {date < from || date > to
                      ? "Outside schedule window"
                      : "Nothing scheduled"}
                  </div>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function EmployeeEarnings({
  earnings,
  reimbursements = [],
  payouts,
  jobs,
  customerMap,
  onSubmit,
}: {
  earnings: EarningSubmission[];
  reimbursements?: NonNullable<EmployeeWorkspaceSnapshot["reimbursements"]>;
  payouts: EmployeeWorkspaceSnapshot["payouts"];
  jobs: Job[];
  customerMap: Map<string, EmployeeWorkspaceSnapshot["customers"][number]>;
  onSubmit: (job: Job) => void;
}) {
  return (
    <div className="space-y-5">
      <div>
        <p className="text-xs font-semibold uppercase text-lagoon">
          Personal compensation
        </p>
        <h2 className="text-2xl font-bold text-ink dark:text-white">
          Your earnings
        </h2>
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <MiniMetric
          label="Pending"
          value={currency.format(
            moneyTotal(earnings, ["pending"]) +
              reimbursements
                .filter((item) => item.status === "pending")
                .reduce((sum, item) => sum + item.amount, 0),
          )}
          detail="Waiting for owner approval"
          icon={DollarSign}
        />
        <MiniMetric
          label="Approved unpaid"
          value={currency.format(
            moneyTotal(earnings, ["approved"]) +
              reimbursements
                .filter((item) => item.status === "approved")
                .reduce((sum, item) => sum + item.amount, 0),
          )}
          detail="Ready for payout"
          icon={Check}
        />
        <MiniMetric
          label="Paid"
          value={currency.format(
            moneyTotal(earnings, ["paid"]) +
              reimbursements
                .filter((item) => item.status === "paid")
                .reduce((sum, item) => sum + item.amount, 0),
          )}
          detail={`${payouts.length} payout records`}
          icon={BadgeDollarSign}
        />
      </div>
      <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-ink dark:text-white">
            Assigned jobs
          </h3>
        </div>
        <div className="mt-3 space-y-2">
          {jobs.map((job) => {
            const earning = earnings.find((item) => item.jobId === job.id);
            return (
              <div
                key={job.id}
                className="flex flex-col gap-3 rounded-lg border border-slate-200 p-3 dark:border-slate-700 sm:flex-row sm:items-center sm:justify-between"
              >
                <div>
                  <strong className="text-ink dark:text-white">
                    {customerMap.get(job.customerId)?.name ?? "Customer"}
                  </strong>
                  <p className="text-xs text-slate-500">
                    {job.date} · {currency.format(job.price)}
                  </p>
                  {earning && <EarningsReceipt earning={earning} />}
                  {earning?.ownerNote && (
                    <p className="mt-1 text-xs text-rose-600">
                      Owner note: {earning.ownerNote}
                    </p>
                  )}
                </div>
                <button
                  className="text-button"
                  disabled={
                    earning?.status === "approved" || earning?.status === "paid"
                  }
                  onClick={() => onSubmit(job)}
                >
                  {earning ? "Update submission" : "Submit job earnings"}
                </button>
              </div>
            );
          })}
          {!jobs.length && (
            <p className="text-sm text-slate-500">
              No jobs are assigned to you in this schedule window.
            </p>
          )}
        </div>
      </section>
    </div>
  );
}

function EarningsModal({
  name,
  notes,
  submitEarnings = submitEmployeeEarnings,
  job,
  employeeId,
  assignment,
  contracts,
  existing,
  onOpenContracts,
  onClose,
  onSaved,
}: {
  name: string;
  notes?: string;
  submitEarnings?: typeof submitEmployeeEarnings;
  job: Job;
  employeeId?: string;
  assignment?: JobAssignment;
  contracts: ContractSubmission[];
  existing?: EarningSubmission;
  onOpenContracts: () => void;
  onClose: () => void;
  onSaved: (saved: EarningSubmission) => void;
}) {
  const [reimbursementItems, setReimbursementItems] = useState(() =>
    reimbursementDraft(
      existing?.reimbursementItems ??
        (existing?.gasCost ? [{ name: "Gas", cost: existing.gasCost }] : []),
    ),
  );
  const [tip, setTip] = useState(
    existing?.tipAmount ? String(existing.tipAmount) : "",
  );
  const [hasContract, setHasContract] = useState(
    Boolean(existing?.contractSubmissionId),
  );
  const [contractSubmissionId, setContractSubmissionId] = useState(
    existing?.contractSubmissionId ?? contracts[0]?.id ?? "",
  );
  const [hasUpsell, setHasUpsell] = useState(
    Boolean(existing?.upsellDescription),
  );
  const [description, setDescription] = useState(
    existing?.upsellDescription ?? "",
  );
  const [quotedAmount, setQuotedAmount] = useState(
    existing?.upsellQuotedAmount ? String(existing.upsellQuotedAmount) : "",
  );
  const [outcome, setOutcome] = useState<"accepted" | "declined" | "follow-up">(
    existing?.upsellOutcome || "accepted",
  );
  const [upsellNotes, setUpsellNotes] = useState(existing?.upsellNotes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const saved = await submitEarnings({
        notes,
        jobId: job.id,
        tipAmount: Number(tip) || 0,
        reimbursementItems: reimbursementPayload(reimbursementItems),
        contractSubmissionId: hasContract ? contractSubmissionId : undefined,
        employeeId,
        hasUpsell,
        ...(hasUpsell
          ? {
              upsellDescription: description,
              upsellOutcome: outcome,
              upsellQuotedAmount: Number(quotedAmount),
              upsellNotes,
            }
          : {}),
      });
      if (!saved) throw new Error("Submission service is unavailable.");
      onSaved(saved);
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "Unable to submit earnings.",
      );
    } finally {
      setSaving(false);
    }
  }
  const basePct = assignment?.baseCommissionPct ?? 0;
  const contractPct = assignment?.contractBonusPct ?? 0.1;
  const combinedPct =
    basePct + (hasContract && contractSubmissionId ? contractPct : 0);
  const jobCommission = job.price * combinedPct;
  const dirty = useRef(false);
  function close() {
    if (
      !saving &&
      (!dirty.current || window.confirm("Discard these earnings changes?"))
    )
      onClose();
  }
  return (
    <FieldDialog title="Submit job earnings" onClose={close}>
      <form
        onSubmit={submit}
        onChange={() => {
          dirty.current = true;
        }}
        onClick={(e) => {
          if (
            (e.target as HTMLElement)
              .closest("button")
              ?.textContent?.match(/^(Yes|No|Add item|Remove)$/)
          )
            dirty.current = true;
        }}
      >
        <div className="flex justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-semibold uppercase text-lagoon">
              Job compensation
            </p>
            <h2 className="text-xl font-bold text-ink dark:text-white">
              Earnings, tip, upsell &amp; contract
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close earnings"
            className="icon-button shrink-0"
            onClick={close}
          >
            <X size={17} />
          </button>
        </div>
        <p className="mt-2 text-sm text-slate-500">
          <strong className="block text-base text-ink dark:text-white">
            {name} · {currency.format(job.price)}
          </strong>
          {job.address || "Address unavailable"}
          <br />
          {formatScheduleDate(job.date, {
            month: "short",
            day: "numeric",
          })}{" "}
          · {job.time} · {job.serviceType} · {job.status}
          <br />
          Submitting finishes the job and sends earnings for approval.{" "}
          {notes !== undefined && "Your edited notes will be saved."}
        </p>
        <div className="mt-5 min-w-0 space-y-5">
          <label className="block min-w-0 text-sm font-semibold">
            <span className="block">Customer tip</span>
            <input
              className={employeeInputClass}
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              value={tip}
              onChange={(event) => setTip(event.target.value)}
              placeholder="0.00"
            />
          </label>
          <ReimbursementEditor
            items={reimbursementItems}
            onChange={setReimbursementItems}
          />
          <fieldset>
            <legend className="text-sm font-semibold">
              Did you get this customer on a contract?
            </legend>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <button
                type="button"
                className={hasContract ? "primary-button" : "text-button"}
                aria-pressed={hasContract}
                onClick={() => setHasContract(true)}
              >
                Yes
              </button>
              <button
                type="button"
                className={!hasContract ? "primary-button" : "text-button"}
                aria-pressed={!hasContract}
                onClick={() => setHasContract(false)}
              >
                No
              </button>
            </div>
          </fieldset>
          {hasContract && (
            <div className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4 dark:border-emerald-500/25 dark:bg-emerald-500/10">
              {contracts.length ? (
                <>
                  <label className="block text-sm font-semibold">
                    Signed customer agreement
                    <select
                      className={employeeInputClass}
                      required
                      value={contractSubmissionId}
                      onChange={(event) =>
                        setContractSubmissionId(event.target.value)
                      }
                    >
                      {contracts.map((contract) => (
                        <option key={contract.id} value={contract.id}>
                          {contract.customerName} · {contract.frequency} ·{" "}
                          {contract.status}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p className="text-sm font-semibold text-emerald-800 dark:text-emerald-200">
                    Contract bonus: {Math.round(basePct * 100)}% +{" "}
                    {Math.round(contractPct * 100)}% ={" "}
                    {Math.round(combinedPct * 100)}% of the entire{" "}
                    {currency.format(job.price)} job (
                    {currency.format(jobCommission)} before tips and upsells).
                  </p>
                  <p className="text-xs text-emerald-700 dark:text-emerald-300">
                    The owner must approve both the earnings and the signed
                    contract.
                  </p>
                </>
              ) : (
                <>
                  <p className="text-sm font-semibold text-emerald-800 dark:text-emerald-200">
                    A signed agreement must be linked to this job first.
                  </p>
                  <button
                    type="button"
                    className="text-button w-full gap-2"
                    onClick={onOpenContracts}
                  >
                    <FileSignature size={16} />
                    Create and sign contract
                  </button>
                </>
              )}
            </div>
          )}
          <fieldset>
            <legend className="text-sm font-semibold">
              Did you offer an upsell?
            </legend>
            {assignment && (
              <p className="mt-1 text-xs text-slate-500">
                This job’s upsell rate is{" "}
                {Math.round(assignment.upsellCommissionPct * 10000) / 100}%.
              </p>
            )}
            <div className="mt-2 grid grid-cols-2 gap-2">
              <button
                type="button"
                className={hasUpsell ? "primary-button" : "text-button"}
                aria-pressed={hasUpsell}
                onClick={() => setHasUpsell(true)}
              >
                Yes
              </button>
              <button
                type="button"
                className={!hasUpsell ? "primary-button" : "text-button"}
                aria-pressed={!hasUpsell}
                onClick={() => setHasUpsell(false)}
              >
                No
              </button>
            </div>
          </fieldset>
          {hasUpsell && (
            <div className="space-y-4 rounded-xl border border-cyan-100 bg-cyan-50/60 p-4 dark:border-cyan-500/20 dark:bg-cyan-500/10">
              <div className="flex items-center gap-2 text-lagoon dark:text-cyan-200">
                <Sparkles size={17} />
                <p className="text-sm font-semibold">Upsell details</p>
              </div>
              <label className="block min-w-0 text-sm font-semibold">
                <span className="block">Service offered</span>
                <input
                  className={employeeInputClass}
                  required
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="Back patio cleaning"
                />
              </label>
              <label className="block min-w-0 text-sm font-semibold">
                <span className="block">Quoted price</span>
                <input
                  className={employeeInputClass}
                  required
                  type="number"
                  min="0"
                  step="0.01"
                  inputMode="decimal"
                  value={quotedAmount}
                  onChange={(event) => setQuotedAmount(event.target.value)}
                  placeholder="125.00"
                />
              </label>
              <label className="block min-w-0 text-sm font-semibold">
                <span className="block">Customer result</span>
                <select
                  className={employeeInputClass}
                  value={outcome}
                  onChange={(event) =>
                    setOutcome(event.target.value as typeof outcome)
                  }
                >
                  <option value="accepted">Accepted</option>
                  <option value="declined">Declined</option>
                  <option value="follow-up">Follow up later</option>
                </select>
              </label>
              <label className="block min-w-0 text-sm font-semibold">
                <span className="block">Conversation notes</span>
                <textarea
                  className={employeeTextareaClass}
                  value={upsellNotes}
                  onChange={(event) => setUpsellNotes(event.target.value)}
                  placeholder="What the customer said, timing, or follow-up details"
                />
              </label>
            </div>
          )}
        </div>
        {error && (
          <p className="mt-4 rounded-lg bg-rose-50 p-3 text-sm text-rose-700">
            {error}
          </p>
        )}
        <button
          className="primary-button mt-5 w-full gap-2"
          disabled={saving || (hasContract && !contractSubmissionId)}
        >
          <DollarSign size={16} />
          {saving ? "Submitting..." : "Submit earnings & mark completed"}
        </button>
      </form>
    </FieldDialog>
  );
}

function EarningsReceipt({ earning }: { earning: EarningSubmission }) {
  const lines = [
    { label: "Base commission", amount: earning.baseEarnings },
    { label: "Contract bonus", amount: earning.contractEarnings },
    { label: "Upsell commission", amount: earning.upsellEarnings },
    { label: "Tip", amount: earning.tipEarnings },
    { label: "Reimbursements", amount: earning.gasCost ?? 0 },
  ];
  return (
    <div className="mt-3 w-full max-w-sm rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-700 dark:bg-slate-950/60">
      <div className="mb-2 flex items-center justify-between gap-2">
        <strong className="text-sm text-ink dark:text-white">
          Earnings receipt
        </strong>
        <span
          className={`rounded-md px-2 py-1 font-semibold ${statusStyle(earning.status)}`}
        >
          {earning.status}
        </span>
      </div>
      <dl className="space-y-1.5">
        {lines.map((line) => (
          <div key={line.label} className="flex justify-between gap-4">
            <dt className="text-slate-500">{line.label}</dt>
            <dd className="font-semibold text-ink dark:text-white">
              {currency.format(line.amount)}
            </dd>
          </div>
        ))}
        <div className="mt-2 flex justify-between gap-4 border-t border-slate-200 pt-2 dark:border-slate-700">
          <dt className="font-bold text-ink dark:text-white">
            Estimated total
          </dt>
          <dd className="font-bold text-lagoon dark:text-cyan-200">
            {currency.format(earning.totalEarnings)}
          </dd>
        </div>
      </dl>
      <ReimbursementDetails
        items={
          earning.reimbursementItems ??
          (earning.gasCost ? [{ name: "Gas", cost: earning.gasCost }] : [])
        }
      />
    </div>
  );
}

function EmployeeNotifications({
  onJob,
  inbox,
  preview,
  data,
  statements,
  assignmentMap,
}: {
  onJob: (job: Job) => void;
  inbox: SigningInbox;
  preview?: boolean;
  data: EmployeeWorkspaceSnapshot | null;
  statements: PayrollRun[];
  assignmentMap: Map<string, unknown>;
}) {
  const { open, setOpen } = inbox;
  const [read, setRead] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!preview)
      void loadReadNotificationKeys().then((result) =>
        setRead(new Set(result?.readKeys ?? [])),
      );
  }, [preview]);
  const today = isoToday();
  const items = useMemo(() => {
    if (!data) return [];
    const reminders: Array<{
      key: string;
      title: string;
      detail: string;
      job?: Job;
    }> = data.jobs
      .filter(
        (job) =>
          assignmentMap.has(job.id) &&
          job.date >= today &&
          job.date <= addDay(today, 1) &&
          (isUpcomingJob(job, today) || job.status === "canceled"),
      )
      .map((job) => ({
        key: `employee-job-v1|${job.id}|${job.date}|${job.status}`,
        job,
        title:
          (job.status === "canceled"
            ? "Canceled"
            : job.status === "in progress"
              ? "In progress"
              : "Assigned job") + (job.date === today ? " today" : " tomorrow"),
        detail: [
          job.time,
          data.customers.find((c) => c.id === job.customerId)?.name,
          job.serviceType,
          job.address,
        ]
          .filter(Boolean)
          .join(" · "),
      }));
    data.earnings
      .filter(
        (item) => item.status === "approved" || item.status === "rejected",
      )
      .forEach((item) =>
        reminders.push({
          key: `employee-earning-v1|${item.id}|${item.status}|${item.reviewedAt}`,
          title: `Earnings ${item.status}`,
          detail: `${item.customerName} · ${currency.format(item.totalEarnings)}`,
        }),
      );
    (data.reimbursements ?? [])
      .filter((item) => item.status !== "pending")
      .forEach((item) =>
        reminders.push({
          key: `employee-reimbursement-v1|${item.id}|${item.status}`,
          title: `Reimbursement ${item.status}`,
          detail: `${item.items.map((expense) => expense.name).join(", ")} · ${currency.format(item.amount)}`,
        }),
      );
    statements.forEach((statement) =>
      reminders.push({
        key: `employee-payroll-v1|${statement.id}|${statement.status}`,
        title:
          statement.status === "paid"
            ? "Payroll payment recorded"
            : "Earnings statement ready",
        detail: `${statement.periodStart} - ${statement.periodEnd} · ${currency.format(statement.netPay)}`,
      }),
    );
    return reminders;
  }, [assignmentMap, data, statements, today]);
  const visible = items.filter((item) => !read.has(item.key));
  const attentionCount =
    inbox.pending.length +
    items.filter(
      (item) => !read.has(item.key) && !read.has(`inbox-seen|${item.key}`),
    ).length;
  function mark(key: string) {
    setRead((current) => new Set([...current, key]));
    if (!preview) void markNotificationsRead([key]);
  }
  function toggle() {
    if (!open) {
      const seenKeys = items
        .map((item) => `inbox-seen|${item.key}`)
        .filter((key) => !read.has(key));
      if (seenKeys.length) {
        setRead((current) => new Set([...current, ...seenKeys]));
        if (!preview) void markNotificationsRead(seenKeys);
      }
    }
    setOpen(!open);
  }
  return (
    <div className="relative z-50">
      <button
        className="icon-button relative"
        onClick={toggle}
        aria-label="Notifications"
      >
        <Bell size={17} />
        {attentionCount > 0 && (
          <span className="absolute -right-1 -top-1 grid h-5 min-w-5 place-items-center rounded-full bg-rose-600 px-1 text-[10px] font-bold text-white">
            {attentionCount}
          </span>
        )}
      </button>
      {open && (
        <>
          <button
            className="fixed inset-0 z-40 bg-ink/30"
            onClick={() => setOpen(false)}
            aria-hidden="true"
            tabIndex={-1}
          />
          <div className="fixed inset-x-3 top-20 z-50 max-h-[70dvh] overflow-auto rounded-lg bg-white p-3 shadow-soft dark:bg-slate-900 sm:absolute sm:inset-x-auto sm:right-0 sm:top-12 sm:w-96">
            <div className="flex items-center justify-between gap-2">
              <h3 className="px-2 py-2 font-semibold text-ink dark:text-white">
                Your notifications
              </h3>
              <button
                aria-label="Close notifications"
                className="icon-button"
                onClick={() => setOpen(false)}
              >
                <X size={17} />
              </button>
            </div>
            <SigningReminders inbox={inbox} />
            {visible.map((item) => (
              <div
                key={item.key}
                className="flex items-start gap-3 rounded-lg p-3 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                {item.job ? (
                  <button
                    className="min-w-0 flex-1 text-left"
                    onClick={() => {
                      setOpen(false);
                      onJob(item.job!);
                    }}
                  >
                    <strong>{item.title}</strong>
                    <span className="mt-1 block text-sm text-slate-600 dark:text-slate-300">
                      {item.detail}
                    </span>
                  </button>
                ) : (
                  <div className="min-w-0 flex-1">
                    <strong>{item.title}</strong>
                    <p className="text-sm">{item.detail}</p>
                  </div>
                )}
                <button
                  className="icon-button h-8 w-8"
                  title="Mark as read"
                  onClick={() => mark(item.key)}
                >
                  <Check size={15} />
                </button>
              </div>
            ))}
            {!visible.length && !inbox.pending.length && (
              <p className="p-5 text-center text-sm text-slate-500">
                No unread notifications.
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function addDay(date: string, days: number) {
  const value = new Date(`${date}T12:00:00`);
  value.setDate(value.getDate() + days);
  return value.toISOString().slice(0, 10);
}
function startOfWeek(date: string) {
  const value = new Date(`${date}T12:00:00`);
  const daysFromMonday = (value.getDay() + 6) % 7;
  value.setDate(value.getDate() - daysFromMonday);
  return value.toISOString().slice(0, 10);
}
function formatScheduleDate(date: string, options: Intl.DateTimeFormatOptions) {
  return new Date(`${date}T12:00:00`).toLocaleDateString(undefined, options);
}
