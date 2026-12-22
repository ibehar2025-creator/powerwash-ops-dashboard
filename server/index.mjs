import {ensureWorkforce,installWorkforce,weeklyReminder} from "./workforce.mjs";
import express from "express";
import cors from "cors";
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import webpush from "web-push";
import { completeJobAfterEarnings, enqueueJob, sheetQueueSchema, flushJob, paymentState } from "./complete-job.mjs";
import { commissionRateForService } from "./commission-rates.mjs";
import { pruneMissingImportedJobs } from "./imported-job-retention.mjs";
import { previousWeeklyPayPeriod } from "./payday.mjs";
import { ensureSalesSchema, installSalesRoutes, ownerOrSalesman, salesPayrollLines, priceAfterUpsell } from "./sales.mjs";
import { ensureReimbursementSchema, installReimbursementRoutes, loadReimbursements, reimbursementPayrollLines, validateReimbursementItems } from "./reimbursements.mjs";

const { Pool } = pg;

const app = express();
const port = Number(process.env.PORT || 4173);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const distPath = path.join(projectRoot, "dist");
const syncUrl = process.env.SHEETS_SYNC_URL || process.env.VITE_SHEETS_SYNC_URL;
const automaticSheetSyncIntervalMs = 14 * 60 * 1000;
let lastAutomaticSheetSyncAt = 0;
const googleClientId = process.env.GOOGLE_CLIENT_ID || "";
const employeeAccessCode = process.env.AUTH_EMPLOYEE_CODE || "";
const salesmanAccessCode = process.env.AUTH_SALESMAN_CODE || "";
const ownerAccessCode = process.env.AUTH_OWNER_CODE || process.env.AUTH_SIGNUP_CODE || "";
const sessionCookieName = "powerwash_session";
const authStateCookieName = "powerwash_auth_state";
const sessionDurationMs = 30 * 24 * 60 * 60 * 1000;
const vapidPublicKey = process.env.VAPID_PUBLIC_KEY || "";
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY || "";
const vapidSubject = process.env.VAPID_SUBJECT || "mailto:ibehar@emeryweiner.org";
const pushEnabled = Boolean(vapidPublicKey && vapidPrivateKey);
if (pushEnabled) webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
let activeSheetSync = null;
let googleCertCache = { expiresAt: 0, keys: [] };

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined,
    })
  : null;

async function sendPushToUsers(userIds, notification) {
  if (!pushEnabled || !pool || !userIds.length) return;
  const subscriptions = await pool.query(
    `select id, endpoint, p256dh, auth from push_subscriptions
     where user_id = any($1::uuid[])`,
    [userIds],
  );
  const payload = JSON.stringify({
    title: notification.title,
    body: notification.body,
    url: notification.url || "/",
    tag: notification.tag || "powerwashing-pros",
  });
  await Promise.allSettled(subscriptions.rows.map(async (subscription) => {
    try {
      await webpush.sendNotification({
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth },
      }, payload, { TTL: 60 * 60 * 24 });
    } catch (error) {
      if (error?.statusCode === 404 || error?.statusCode === 410) {
        await pool.query("delete from push_subscriptions where id = $1", [subscription.id]);
        return;
      }
      console.error("Unable to deliver push notification", error?.message || error);
    }
  }));
}

async function sendPushToRole(role, notification) {
  if (!pushEnabled || !pool) return;
  const users = await pool.query("select id from user_accounts where role = $1 and active = true", [role]);
  await sendPushToUsers(users.rows.map((row) => row.id), notification);
}

async function ensureMapSchema() {
  if (!pool) return;
  await pool.query(`
    alter table jobs add column if not exists latitude double precision;
    alter table jobs add column if not exists longitude double precision;
    alter table jobs add column if not exists geocoded_address text;
    alter table jobs add column if not exists website_overrides jsonb not null default '{}'::jsonb;
    alter table jobs add column if not exists retained_for_payroll boolean not null default false;
    alter table leads add column if not exists website_overrides jsonb not null default '{}'::jsonb;
    alter table customers add column if not exists website_overrides jsonb not null default '{}'::jsonb;

    alter table service_plans drop constraint if exists service_plans_type_check;
    alter table service_plans add constraint service_plans_type_check
      check (type in ('monthly', '3-month', '4-month', '6-month', 'yearly'));

    update jobs
    set latitude = null, longitude = null
    where geocoded_address is null and (latitude is not null or longitude is not null);

    ${sheetQueueSchema}
    create table if not exists solicitations (
      id uuid primary key default gen_random_uuid(),
      address text not null,
      latitude double precision not null,
      longitude double precision not null,
      solicited_date date not null default current_date,
      outcome text not null default 'no answer' check (outcome in ('visited', 'no answer', 'interested', 'follow up', 'not interested')),
      follow_up_date date,
      notes text not null default '',
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    alter table solicitations add column if not exists follow_up_date date;
    alter table solicitations alter column outcome set default 'no answer';

    create table if not exists calendar_events (
      id uuid primary key default gen_random_uuid(),
      title text not null,
      type text not null default 'other' check (type in ('meeting', 'soliciting', 'estimate', 'reminder', 'other')),
      date date not null,
      start_time text not null default '09:00',
      end_time text not null default '',
      location text not null default '',
      notes text not null default '',
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    create table if not exists user_accounts (
      id uuid primary key default gen_random_uuid(),
      google_sub text not null unique,
      email text not null unique,
      name text not null,
      picture_url text not null default '',
      phone text not null default '',
      profile_overrides jsonb not null default '{}'::jsonb,
      age integer not null check (age between 13 and 120),
      role text not null check (role in ('owner', 'employee')),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      last_login_at timestamptz not null default now()
    );

    create table if not exists auth_sessions (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references user_accounts(id) on delete cascade,
      token_hash text not null unique,
      expires_at timestamptz not null,
      created_at timestamptz not null default now()
    );

    create index if not exists auth_sessions_expires_at_idx on auth_sessions(expires_at);

    create table if not exists notification_reads (
      user_id uuid not null references user_accounts(id) on delete cascade,
      notification_key text not null,
      read_at timestamptz not null default now(),
      primary key (user_id, notification_key)
    );

    create table if not exists scheduled_notification_deliveries (
      notification_key text not null,
      user_id uuid not null references user_accounts(id) on delete cascade,
      delivered_at timestamptz not null default now(),
      primary key (notification_key, user_id)
    );

    create table if not exists push_subscriptions (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references user_accounts(id) on delete cascade,
      endpoint text not null unique,
      p256dh text not null,
      auth text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index if not exists push_subscriptions_user_id_idx on push_subscriptions(user_id);

    create table if not exists manager_issues (
      id uuid primary key default gen_random_uuid(),
      reporter_id uuid not null references user_accounts(id) on delete cascade,
      message text not null,
      page_url text not null default '',
      created_at timestamptz not null default now()
    );
    create index if not exists manager_issues_created_at_idx on manager_issues(created_at desc);
    alter table manager_issues enable row level security;

    alter table user_accounts add column if not exists active boolean not null default true;
    alter table user_accounts add column if not exists phone text not null default '';
    alter table user_accounts add column if not exists profile_overrides jsonb not null default '{}'::jsonb;
    alter table user_accounts add column if not exists base_commission_pct numeric(6,4) not null default 0.20;
    alter table user_accounts add column if not exists pressure_washing_commission_pct numeric(6,4);
    alter table user_accounts add column if not exists window_washing_commission_pct numeric(6,4);
    update user_accounts
      set pressure_washing_commission_pct = case when lower(name) like '%darnell%' then 0.31 else base_commission_pct end
      where pressure_washing_commission_pct is null;
    update user_accounts
      set window_washing_commission_pct = case when lower(name) like '%darnell%' then 0.22 else base_commission_pct end
      where window_washing_commission_pct is null;
    alter table user_accounts alter column pressure_washing_commission_pct set default 0.20;
    alter table user_accounts alter column pressure_washing_commission_pct set not null;
    alter table user_accounts alter column window_washing_commission_pct set default 0.20;
    alter table user_accounts alter column window_washing_commission_pct set not null;
    alter table user_accounts add column if not exists upsell_commission_pct numeric(6,4) not null default 0.30;
    alter table user_accounts add column if not exists contract_bonus_pct numeric(6,4) not null default 0.10;
    alter table user_accounts add column if not exists tip_share_pct numeric(6,4) not null default 1.00;
    alter table jobs add column if not exists employee_instructions text not null default '';
    alter table solicitations add column if not exists created_by uuid references user_accounts(id) on delete set null;

    create table if not exists job_assignments (
      job_id text primary key references jobs(id) on delete cascade,
      employee_id uuid not null references user_accounts(id) on delete cascade,
      assigned_by uuid references user_accounts(id) on delete set null,
      original_job_price numeric(12,2) not null,
      base_commission_pct numeric(6,4) not null,
      upsell_commission_pct numeric(6,4) not null,
      contract_bonus_pct numeric(6,4) not null,
      tip_share_pct numeric(6,4) not null,
      assigned_at timestamptz not null default now()
    );
    alter table job_assignments add column if not exists commission_rate_source text;
    update job_assignments ja
      set commission_rate_source = case
        when abs(ja.base_commission_pct - ua.base_commission_pct) > 0.000001 then 'manual'
        else 'service'
      end
      from user_accounts ua
      where ja.employee_id = ua.id and ja.commission_rate_source is null;
    alter table job_assignments alter column commission_rate_source set default 'service';
    alter table job_assignments alter column commission_rate_source set not null;
    alter table job_assignments drop constraint if exists job_assignments_commission_rate_source_check;
    alter table job_assignments add constraint job_assignments_commission_rate_source_check check (commission_rate_source in ('service', 'manual'));

    create table if not exists contract_submissions (
      id uuid primary key default gen_random_uuid(),
      employee_id uuid not null references user_accounts(id) on delete cascade,
      job_id text references jobs(id) on delete set null,
      customer_name text not null,
      frequency text not null,
      price numeric(12,2) not null check (price >= 0),
      notes text not null default '',
      status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
      owner_note text not null default '',
      reviewed_by uuid references user_accounts(id) on delete set null,
      reviewed_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    alter table contract_submissions drop constraint if exists contract_submissions_frequency_check;
    alter table contract_submissions add column if not exists customer_phone text not null default '';
    alter table contract_submissions add column if not exists customer_email text not null default '';
    alter table contract_submissions add column if not exists service_address text not null default '';
    alter table contract_submissions add column if not exists service_description text not null default '';
    alter table contract_submissions add column if not exists related_job text not null default '';
    alter table contract_submissions add column if not exists agreement_text text not null default '';
    alter table contract_submissions add column if not exists signer_name text not null default '';
    alter table contract_submissions add column if not exists signature_data text not null default '';
    alter table contract_submissions add column if not exists electronic_consent boolean not null default false;
    alter table contract_submissions add column if not exists signed_at timestamptz;

    create table if not exists earning_submissions (
      id uuid primary key default gen_random_uuid(),
      job_id text not null references jobs(id) on delete cascade,
      employee_id uuid not null references user_accounts(id) on delete cascade,
      tip_amount numeric(12,2) not null default 0 check (tip_amount >= 0),
      upsell_amount numeric(12,2) not null default 0 check (upsell_amount >= 0),
      contract_submission_id uuid references contract_submissions(id) on delete set null,
      status text not null default 'pending' check (status in ('draft', 'pending', 'approved', 'rejected', 'paid')),
      owner_note text not null default '',
      reviewed_by uuid references user_accounts(id) on delete set null,
      reviewed_at timestamptz,
      paid_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (job_id, employee_id)
    );

    alter table earning_submissions add column if not exists upsell_description text not null default '';
    alter table earning_submissions add column if not exists upsell_outcome text not null default '';
    alter table earning_submissions add column if not exists upsell_quoted_amount numeric(12,2) not null default 0;
    alter table earning_submissions add column if not exists upsell_notes text not null default '';
    alter table earning_submissions drop constraint if exists earning_submissions_upsell_outcome_check;
    alter table earning_submissions add constraint earning_submissions_upsell_outcome_check
      check (upsell_outcome in ('', 'accepted', 'declined', 'follow-up'));

    create table if not exists payouts (
      id uuid primary key default gen_random_uuid(),
      employee_id uuid not null references user_accounts(id) on delete cascade,
      amount numeric(12,2) not null check (amount >= 0),
      earning_ids uuid[] not null default '{}',
      paid_by uuid references user_accounts(id) on delete set null,
      paid_at timestamptz not null default now(),
      created_at timestamptz not null default now()
    );

    create table if not exists payroll_runs (
      id uuid primary key default gen_random_uuid(), period_start date not null, period_end date not null, payday date not null,
      status text not null default 'draft' check (status in ('draft', 'finalized', 'paid')),
      created_by uuid references user_accounts(id) on delete set null, finalized_by uuid references user_accounts(id) on delete set null,
      finalized_at timestamptz, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
      unique (period_start, period_end)
    );
    create table if not exists payroll_run_lines (
      id uuid primary key default gen_random_uuid(), payroll_run_id uuid not null references payroll_runs(id) on delete cascade,
      employee_id uuid not null references user_accounts(id) on delete restrict, job_id text references jobs(id) on delete restrict,
      earning_submission_id uuid references earning_submissions(id) on delete set null, source_key text not null unique,
      line_type text not null check (line_type in ('commission', 'upsell', 'contract_bonus', 'tip')),
      description text not null, customer_name text not null default '', work_date date not null,
      amount numeric(12,2) not null check (amount >= 0), created_at timestamptz not null default now()
    );
    create table if not exists payroll_adjustments (
      id uuid primary key default gen_random_uuid(), payroll_run_id uuid not null references payroll_runs(id) on delete cascade,
      employee_id uuid not null references user_accounts(id) on delete restrict,
      adjustment_type text not null check (adjustment_type in ('addition', 'deduction')),
      category text not null check (category in ('bonus', 'reimbursement', 'deduction', 'correction', 'other')),
      description text not null, amount numeric(12,2) not null check (amount > 0),
      created_by uuid references user_accounts(id) on delete set null, created_at timestamptz not null default now()
    );
    create table if not exists payroll_payments (
      id uuid primary key default gen_random_uuid(), payroll_run_id uuid not null references payroll_runs(id) on delete restrict,
      employee_id uuid not null references user_accounts(id) on delete restrict, amount numeric(12,2) not null check (amount >= 0),
      payment_method text not null check (payment_method in ('bank', 'check')), reference text not null default '', note text not null default '',
      paid_at timestamptz not null, recorded_by uuid references user_accounts(id) on delete set null,
      created_at timestamptz not null default now(), unique (payroll_run_id, employee_id)
    );
    create index if not exists payroll_runs_status_idx on payroll_runs(status, period_start desc);
    create index if not exists payroll_lines_run_employee_idx on payroll_run_lines(payroll_run_id, employee_id);
    create index if not exists payroll_adjustments_run_employee_idx on payroll_adjustments(payroll_run_id, employee_id);
    create index if not exists payroll_payments_run_employee_idx on payroll_payments(payroll_run_id, employee_id);

    alter table earning_submissions add column if not exists gas_cost numeric(12,2) not null default 0 check (gas_cost >= 0);
    alter table payroll_run_lines drop constraint if exists payroll_run_lines_line_type_check;
    alter table payroll_run_lines add constraint payroll_run_lines_line_type_check check (line_type in ('commission', 'upsell', 'contract_bonus', 'tip', 'gas_reimbursement', 'sales_commission', 'reimbursement'));
    alter table payroll_runs enable row level security;
    alter table payroll_run_lines enable row level security;
    alter table payroll_adjustments enable row level security;
    alter table payroll_payments enable row level security;

    create table if not exists activity_log (
      id bigserial primary key,
      actor_id uuid references user_accounts(id) on delete set null,
      action text not null,
      entity_type text not null,
      entity_id text not null,
      details jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now()
    );

    create index if not exists job_assignments_employee_idx on job_assignments(employee_id);
    create index if not exists contract_submissions_status_idx on contract_submissions(status, created_at desc);
    create index if not exists earning_submissions_employee_idx on earning_submissions(employee_id, status);
    create index if not exists jobs_customer_idx on jobs(customer_id);
    create index if not exists invoices_customer_idx on invoices(customer_id);
    create index if not exists invoices_job_idx on invoices(job_id);
    create index if not exists service_plans_customer_idx on service_plans(customer_id);
    create index if not exists auth_sessions_user_idx on auth_sessions(user_id);
    create index if not exists activity_log_actor_idx on activity_log(actor_id);
    create index if not exists contract_submissions_employee_idx on contract_submissions(employee_id);
    create index if not exists contract_submissions_job_idx on contract_submissions(job_id);
    create index if not exists solicitations_created_by_idx on solicitations(created_by);

    insert into leads (id, name, contact, address, source, status, estimated_value, follow_up_date, notes)
    select
      'solicitation-' || id::text,
      'Map follow-up',
      'Contact info pending',
      address,
      'Map solicitation',
      'new',
      0,
      follow_up_date,
      notes
    from solicitations
    where outcome = 'follow up'
    on conflict (id) do nothing;
  `);
}

app.use(cors());
app.use((_request, response, next) => {
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});
app.use(express.json({ limit: "2mb" }));

function requireDatabase(_req, res, next) {
  if (!pool) {
    res.status(503).json({ error: "DATABASE_URL is not configured." });
    return;
  }
  next();
}

const toCustomer = (row) => ({
  id: row.id,
  name: row.name,
  phone: row.phone,
  email: row.email,
  address: row.address,
  notes: row.notes,
  subscribedPlanId: row.subscribed_plan_id ?? undefined,
  insights: row.insights ?? [],
  websiteEditedFields: Object.keys(row.website_overrides ?? {}),
});

const toLead = (row) => ({
  id: row.id,
  name: row.name,
  contact: row.contact,
  address: row.address,
  source: row.source,
  status: row.status,
  estimatedValue: Number(row.estimated_value),
  followUpDate: row.follow_up_date?.toISOString?.().slice(0, 10) ?? row.follow_up_date ?? "",
  notes: row.notes,
  websiteEditedFields: Object.keys(row.website_overrides ?? {}),
});

const toJob = (row) => {

  return ({
  id: row.id,
  date: row.date?.toISOString?.().slice(0, 10) ?? row.date,
  time: row.time,
  customerId: row.customer_id,
  address: row.address,
  serviceType: row.service_type,
  status: row.status,
  crewIds: row.crew_ids ?? [],
  price: Number(row.price),
  amountPaid: Number(row.amount_paid),
  syncPending: Boolean(row.sheet_patch),
  tipAmount: Number(row.tip_amount),
  paymentStatus: row.payment_status,
  paymentMethod: row.payment_method ?? undefined,
  notes: row.notes,
  employeeInstructions: row.employee_instructions ?? "",
  beforePhoto: row.before_photo ?? undefined,
  afterPhoto: row.after_photo ?? undefined,
  source: row.source,
  latitude: row.latitude == null ? undefined : Number(row.latitude),
  longitude: row.longitude == null ? undefined : Number(row.longitude),
  websiteEditedFields: Object.keys(row.website_overrides ?? {}),
  });
};

const toInvoice = (row) => ({
  id: row.id,
  customerId: row.customer_id,
  jobId: row.job_id,
  serviceDescription: row.service_description,
  price: Number(row.price),
  discount: Number(row.discount),
  tip: Number(row.tip),
  paymentMethod: row.payment_method ?? undefined,
  status: row.status,
  amountPaid: Number(row.amount_paid),
  dueDate: row.due_date?.toISOString?.().slice(0, 10) ?? row.due_date,
  issuedDate: row.issued_date?.toISOString?.().slice(0, 10) ?? row.issued_date,
});

const toServicePlan = (row) => ({
  id: row.id,
  type: row.type,
  customerId: row.customer_id,
  discountPct: Number(row.discount_pct),
  renewalDate: row.renewal_date?.toISOString?.().slice(0, 10) ?? row.renewal_date ?? "Not listed",
  servicesIncluded: row.services_included ?? [],
  price: Number(row.price),
  paymentStatus: row.payment_status,
  notes: row.notes,
});

const toReview = (row) => ({
  id: row.id,
  submittedAt: row.submitted_at?.toISOString?.() ?? row.submitted_at,
  name: row.name,
  rating: Number(row.rating),
  review: row.review,
  source: row.source,
});

const toSolicitation = (row) => ({
  id: row.id,
  address: row.address,
  latitude: Number(row.latitude),
  longitude: Number(row.longitude),
  solicitedDate: row.solicited_date?.toISOString?.().slice(0, 10) ?? row.solicited_date,
  outcome: row.outcome,
  followUpDate: row.follow_up_date?.toISOString?.().slice(0, 10) ?? row.follow_up_date ?? "",
  notes: row.notes,
  createdBy: row.created_by ?? undefined,
});

const toEmployeeProfile = (row) => ({
  workerType:row.worker_type,
  id: row.id,
  name: row.name,
  email: row.email,
  pictureUrl: row.picture_url,
  active: row.active,
  baseCommissionPct: Number(row.base_commission_pct),
  pressureWashingCommissionPct: Number(row.pressure_washing_commission_pct ?? row.base_commission_pct),
  windowWashingCommissionPct: Number(row.window_washing_commission_pct ?? row.base_commission_pct),
  upsellCommissionPct: Number(row.upsell_commission_pct),
  contractBonusPct: Number(row.contract_bonus_pct),
  tipSharePct: Number(row.tip_share_pct),
});

const toAssignment = (row) => ({
  jobId: row.job_id,
  employeeId: row.employee_id,
  employeeName: row.employee_name ?? "Employee",
  originalJobPrice: Number(row.original_job_price),
  baseCommissionPct: Number(row.base_commission_pct),
  commissionRateSource: row.commission_rate_source ?? "service",
  upsellCommissionPct: Number(row.upsell_commission_pct),
  contractBonusPct: Number(row.contract_bonus_pct),
  tipSharePct: Number(row.tip_share_pct),
  assignedAt: row.assigned_at?.toISOString?.() ?? row.assigned_at,
});

async function refreshServiceCommissionRates(db, { jobId = null, employeeId = null } = {}) {
  const params = [];
  const filters = [
    "ja.commission_rate_source = 'service'",
    "not exists (select 1 from earning_submissions es where es.job_id = ja.job_id and es.status in ('approved', 'paid'))",
    "not exists (select 1 from payroll_run_lines prl where prl.job_id = ja.job_id)",
  ];
  if (jobId) { params.push(jobId); filters.push(`ja.job_id = $${params.length}`); }
  if (employeeId) { params.push(employeeId); filters.push(`ja.employee_id = $${params.length}`); }
  const assignments = await db.query(
    `select ja.job_id, j.service_type, ua.base_commission_pct,
       ua.pressure_washing_commission_pct, ua.window_washing_commission_pct
     from job_assignments ja
     join jobs j on j.id = ja.job_id
     join user_accounts ua on ua.id = ja.employee_id
     where ${filters.join(" and ")}`,
    params,
  );
  for (const assignment of assignments.rows) {
    await db.query(
      "update job_assignments set base_commission_pct = $2 where job_id = $1 and commission_rate_source = 'service'",
      [assignment.job_id, commissionRateForService(assignment.service_type, assignment)],
    );
  }
}

function earningAmounts(row) {
  const original = Number(row.original_job_price || 0);
  const gasCost = Number(row.gas_cost || 0);
  const tip = Number(row.tip_amount || 0);
  const upsell = Number(row.upsell_amount || 0);
  const baseEarnings = original * Number(row.base_commission_pct || 0);
  const upsellEarnings = upsell * Number(row.upsell_commission_pct || 0);
  const contractEarnings = row.contract_submission_id ? original * Number(row.contract_bonus_pct || 0) : 0;
  const tipEarnings = tip * Number(row.tip_share_pct || 0);
  return { baseEarnings, upsellEarnings, contractEarnings, tipEarnings, totalEarnings: baseEarnings + upsellEarnings + contractEarnings + tipEarnings + gasCost };
}

const toEarning = (row) => ({
  id: row.id,
  jobId: row.job_id,
  employeeId: row.employee_id,
  employeeName: row.employee_name ?? "Employee",
  customerName: row.customer_name ?? "Customer",
  jobDate: row.job_date?.toISOString?.().slice(0, 10) ?? row.job_date,
  originalJobPrice: Number(row.original_job_price || 0),
  gasCost: Number(row.gas_cost || 0),
  reimbursementItems: row.reimbursement_items?.length ? row.reimbursement_items : Number(row.gas_cost) > 0 ? [{ name: "Gas", cost: Number(row.gas_cost) }] : [],
  tipAmount: Number(row.tip_amount),
  upsellAmount: Number(row.upsell_amount),
  upsellDescription: row.upsell_description ?? "",
  upsellOutcome: row.upsell_outcome ?? "",
  upsellQuotedAmount: Number(row.upsell_quoted_amount || 0),
  upsellNotes: row.upsell_notes ?? "",
  contractSold: Boolean(row.contract_submission_id),
  contractSubmissionId: row.contract_submission_id ?? undefined,
  status: row.status,
  ownerNote: row.owner_note,
  ...earningAmounts(row),
  submittedAt: row.created_at?.toISOString?.() ?? row.created_at,
  reviewedAt: row.reviewed_at?.toISOString?.() ?? row.reviewed_at ?? undefined,
  paidAt: row.paid_at?.toISOString?.() ?? row.paid_at ?? undefined,
});

const toContract = (row) => ({
  id: row.id,
  employeeId: row.employee_id,
  employeeName: row.employee_name ?? "Employee",
  jobId: row.job_id ?? undefined,
  customerName: row.customer_name,
  customerPhone: row.customer_phone ?? "",
  customerEmail: row.customer_email ?? "",
  serviceAddress: row.service_address ?? "",
  serviceDescription: row.service_description ?? "",
  frequency: row.frequency,
  relatedJob: row.related_job ?? "",
  price: Number(row.price),
  notes: row.notes,
  agreementText: row.agreement_text ?? "",
  signerName: row.signer_name ?? "",
  signatureData: row.signature_data ?? "",
  electronicConsent: Boolean(row.electronic_consent),
  signedAt: row.signed_at?.toISOString?.() ?? row.signed_at ?? "",
  status: row.status,
  ownerNote: row.owner_note,
  createdAt: row.created_at?.toISOString?.() ?? row.created_at,
  reviewedAt: row.reviewed_at?.toISOString?.() ?? row.reviewed_at ?? undefined,
});

const isoDateValue = (value) => value?.toISOString?.().slice(0, 10) ?? value;
const payrollEmployeeName = (row) => row.employee_name ?? "Employee";

function payrollTotals(lines, adjustments) {
  const grossEarnings = lines.reduce((sum, line) => sum + Number(line.amount), 0);
  const totalAdditions = adjustments.filter((item) => item.adjustmentType === "addition").reduce((sum, item) => sum + item.amount, 0);
  const totalDeductions = adjustments.filter((item) => item.adjustmentType === "deduction").reduce((sum, item) => sum + item.amount, 0);
  return { grossEarnings, totalAdditions, totalDeductions, netPay: grossEarnings + totalAdditions - totalDeductions };
}

async function loadPayrollRuns(db, employeeId = null) {
  const params = employeeId ? [employeeId] : [];
  const employeeFilter = employeeId ? " and employee_id = $1" : "";
  const [runsResult, linesResult, adjustmentsResult, paymentsResult] = await Promise.all([
    db.query(`select * from payroll_runs ${employeeId ? "where status in ('finalized', 'paid') and exists (select 1 from payroll_run_lines where payroll_run_id = payroll_runs.id and employee_id = $1 union select 1 from payroll_adjustments where payroll_run_id = payroll_runs.id and employee_id = $1)" : ""} order by period_start desc`, params),
    db.query(`select prl.*, ua.name as employee_name from payroll_run_lines prl join user_accounts ua on ua.id = prl.employee_id where true${employeeFilter} order by work_date, created_at`, params),
    db.query(`select pa.*, ua.name as employee_name from payroll_adjustments pa join user_accounts ua on ua.id = pa.employee_id where true${employeeFilter} order by created_at`, params),
    db.query(`select pp.*, ua.name as employee_name from payroll_payments pp join user_accounts ua on ua.id = pp.employee_id where true${employeeFilter} order by paid_at`, params),
  ]);
  return runsResult.rows.map((run) => {
    const lines = linesResult.rows.filter((row) => row.payroll_run_id === run.id).map((row) => ({
      id: row.id, employeeId: row.employee_id, employeeName: payrollEmployeeName(row), jobId: row.job_id ?? undefined,
      lineType: row.line_type, description: row.description, customerName: row.customer_name, reimbursementRequestId: row.reimbursement_request_id ?? undefined,
      workDate: isoDateValue(row.work_date), amount: Number(row.amount),
    }));
    const adjustments = adjustmentsResult.rows.filter((row) => row.payroll_run_id === run.id).map((row) => ({
      id: row.id, employeeId: row.employee_id, employeeName: payrollEmployeeName(row), adjustmentType: row.adjustment_type,
      category: row.category, description: row.description, amount: Number(row.amount), createdAt: row.created_at?.toISOString?.() ?? row.created_at,
    }));
    const payments = paymentsResult.rows.filter((row) => row.payroll_run_id === run.id).map((row) => ({
      id: row.id, employeeId: row.employee_id, employeeName: payrollEmployeeName(row), amount: Number(row.amount),
      paymentMethod: row.payment_method, reference: row.reference, note: row.note, paidAt: row.paid_at?.toISOString?.() ?? row.paid_at,
    }));
    return {
      id: run.id, periodStart: isoDateValue(run.period_start), periodEnd: isoDateValue(run.period_end), payday: isoDateValue(run.payday),
      status: run.status, lines, adjustments, payments, ...payrollTotals(lines, adjustments),
      finalizedAt: run.finalized_at?.toISOString?.() ?? run.finalized_at ?? undefined, createdAt: run.created_at?.toISOString?.() ?? run.created_at,
    };
  });
}

async function eligiblePayrollLines(db, periodEnd) {
  const result = await db.query(
    `select j.id as job_id, j.date as work_date, j.status as job_status, c.name as customer_name,
      ja.employee_id, ua.name as employee_name, ja.original_job_price, ja.base_commission_pct,
      ja.upsell_commission_pct, ja.contract_bonus_pct, ja.tip_share_pct,
      es.id as earning_id, es.status as earning_status, es.gas_cost, es.reimbursement_items, es.tip_amount, es.upsell_amount, es.contract_submission_id,
      cs.status as contract_status
     from job_assignments ja
     join jobs j on j.id = ja.job_id
     join customers c on c.id = j.customer_id
     join user_accounts ua on ua.id = ja.employee_id
     left join earning_submissions es on es.job_id = j.id and es.employee_id = ja.employee_id
     left join contract_submissions cs on cs.id = es.contract_submission_id
     where j.status = 'completed' and j.date <= $1 and es.status = 'approved'
     order by j.date, ua.name, c.name`,
    [periodEnd],
  );
  const lines = [];
  const missing = await db.query(
    `select count(*)::int as count
     from job_assignments ja
     join jobs j on j.id = ja.job_id
     join earning_submissions es on es.job_id = j.id and es.employee_id = ja.employee_id
     where j.status = 'completed' and j.date <= $1 and es.status in ('pending', 'draft')`,
    [periodEnd],
  );
  const missingApprovals = missing.rows[0]?.count ?? 0;
  for (const row of result.rows) {
    const candidates = [{ key: `${row.job_id}:commission`, type: "commission", description: "Job commission", amount: Number(row.original_job_price) * Number(row.base_commission_pct) }];
    if (Number(row.upsell_amount) > 0) candidates.push({ key: `${row.job_id}:upsell`, type: "upsell", description: "Approved upsell commission", amount: Number(row.upsell_amount) * Number(row.upsell_commission_pct) });
    if (row.contract_submission_id && row.contract_status === "approved") candidates.push({ key: `${row.job_id}:contract_bonus`, type: "contract_bonus", description: "Approved service contract bonus", amount: Number(row.original_job_price) * Number(row.contract_bonus_pct) });
    if (Number(row.tip_amount) > 0) candidates.push({ key: `${row.job_id}:tip`, type: "tip", description: "Tip share", amount: Number(row.tip_amount) * Number(row.tip_share_pct) });
    if (Number(row.gas_cost) > 0) candidates.push({ key: `${row.job_id}:gas_reimbursement`, type: "gas_reimbursement", description: row.reimbursement_items?.length ? `Reimbursement: ${row.reimbursement_items.map(item => `${item.name}: $${Number(item.cost).toFixed(2)}`).join('; ')}` : "Gas reimbursement", amount: Number(row.gas_cost) });
    for (const item of candidates.filter((item) => item.amount > 0)) {
      const used = await db.query("select 1 from payroll_run_lines where source_key = $1", [item.key]);
      if (used.rows[0]) continue;
      lines.push({
        id: item.key, sourceKey: item.key, employeeId: row.employee_id, employeeName: row.employee_name, jobId: row.job_id,
        earningSubmissionId: row.earning_id ?? null, lineType: item.type, description: item.description,
        customerName: row.customer_name, workDate: isoDateValue(row.work_date), amount: Math.round(item.amount * 100) / 100,
      });
    }
  }
  const sales = await salesPayrollLines(db, periodEnd);
  const reimbursements = await reimbursementPayrollLines(db, periodEnd);
  return { lines: [...lines, ...sales.lines, ...reimbursements.lines], missingApprovals: missingApprovals + sales.missingApprovals + reimbursements.missingApprovals };
}

const toCalendarEvent = (row) => ({
  id: row.id,
  title: row.title,
  type: row.type,
  date: row.date?.toISOString?.().slice(0, 10) ?? row.date,
  startTime: row.start_time,
  endTime: row.end_time,
  location: row.location,
  notes: row.notes,
});

const solicitationLeadId = (solicitationId) => `solicitation-${solicitationId}`;

async function syncSolicitationLead(client, solicitation) {
  const leadId = solicitationLeadId(solicitation.id);
  if (solicitation.outcome !== "follow up") {
    await client.query("delete from leads where id = $1 and source = 'Map solicitation'", [leadId]);
    return null;
  }

  const result = await client.query(
    `insert into leads (id, name, contact, address, source, status, estimated_value, follow_up_date, notes, created_by)
     values ($1, 'Map follow-up', 'Contact info pending', $2, 'Map solicitation', 'new', 0, $3, $4, $5)
     on conflict (id) do update set
       address = case when leads.website_overrides ? 'address' then leads.address else excluded.address end,
       source = excluded.source,
       follow_up_date = case when leads.website_overrides ? 'followUpDate' then leads.follow_up_date else excluded.follow_up_date end,
       notes = case when leads.website_overrides ? 'notes' then leads.notes else excluded.notes end,
       updated_at = now()
     returning *`,
    [leadId, solicitation.address, solicitation.follow_up_date, solicitation.notes || "", solicitation.created_by],
  );
  return toLead(result.rows[0]);
}

function parseCookies(req) {
  return Object.fromEntries((req.headers.cookie || "").split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const separator = part.indexOf("=");
    return separator < 0 ? [part, ""] : [part.slice(0, separator), decodeURIComponent(part.slice(separator + 1))];
  }));
}

function cookie(name, value, { maxAge, httpOnly = true } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "SameSite=Lax"];
  if (httpOnly) parts.push("HttpOnly");
  if (process.env.NODE_ENV === "production") parts.push("Secure");
  if (typeof maxAge === "number") parts.push(`Max-Age=${Math.max(0, Math.floor(maxAge / 1000))}`);
  return parts.join("; ");
}

const hashToken = (token) => createHash("sha256").update(token).digest("hex");
const encodeBase64Url = (value) => Buffer.from(value, "base64url");

async function googleSigningKeys() {
  if (googleCertCache.expiresAt > Date.now() && googleCertCache.keys.length) return googleCertCache.keys;
  const response = await fetch("https://www.googleapis.com/oauth2/v3/certs", { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Unable to verify Google sign-in right now.");
  const payload = await response.json();
  const maxAge = Number(response.headers.get("cache-control")?.match(/max-age=(\d+)/)?.[1] || 3600);
  googleCertCache = { keys: payload.keys || [], expiresAt: Date.now() + maxAge * 1000 };
  return googleCertCache.keys;
}

async function verifyGoogleCredential(credential) {
  if (!googleClientId) throw new Error("Google sign-in is not configured.");
  const parts = String(credential || "").split(".");
  if (parts.length !== 3) throw new Error("Google sign-in did not return a valid credential.");
  const header = JSON.parse(encodeBase64Url(parts[0]).toString("utf8"));
  const claims = JSON.parse(encodeBase64Url(parts[1]).toString("utf8"));
  if (header.alg !== "RS256" || !header.kid) throw new Error("Unsupported Google credential.");
  const key = (await googleSigningKeys()).find((item) => item.kid === header.kid);
  if (!key) {
    googleCertCache.expiresAt = 0;
    throw new Error("Google's signing key could not be verified. Please try again.");
  }
  const validSignature = verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key, format: "jwk" }), encodeBase64Url(parts[2]));
  const now = Math.floor(Date.now() / 1000);
  const validIssuer = claims.iss === "accounts.google.com" || claims.iss === "https://accounts.google.com";
  const validAudience = Array.isArray(claims.aud) ? claims.aud.includes(googleClientId) : claims.aud === googleClientId;
  if (!validSignature || !validIssuer || !validAudience || Number(claims.exp) <= now || !claims.sub || !claims.email || claims.email_verified !== true) {
    throw new Error("Google could not verify this account.");
  }
  return { googleSub: claims.sub, email: claims.email.toLowerCase(), name: claims.name || claims.email, pictureUrl: claims.picture || "" };
}

const toAuthUser = (row) => ({ id: row.id, email: row.email, name: row.name, pictureUrl: row.picture_url, phone: row.phone ?? "", age: row.age, role: row.role, workerType:row.worker_type });

async function createSession(res, userId) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + sessionDurationMs);
  await pool.query("delete from auth_sessions where expires_at <= now()");
  await pool.query("insert into auth_sessions (user_id, token_hash, expires_at) values ($1, $2, $3)", [userId, hashToken(token), expiresAt]);
  res.setHeader("Set-Cookie", cookie(sessionCookieName, token, { maxAge: sessionDurationMs }));
}

async function sessionUser(req) {
  const token = parseCookies(req)[sessionCookieName];
  if (!token || !pool) return null;
  const result = await pool.query(
    `select user_accounts.* from auth_sessions
     join user_accounts on user_accounts.id = auth_sessions.user_id
     where auth_sessions.token_hash = $1 and auth_sessions.expires_at > now() and user_accounts.active = true`,
    [hashToken(token)],
  );
  return result.rows[0] || null;
}

function requireOwner(req, res, next) {
  if (req.authUser.role !== "owner") return res.status(403).json({ error: "Owner access is required." });
  next();
}

function allowEmployeeOrOwner(req, res, next) {
  if (req.authUser.role !== "owner" && req.authUser.role !== "employee") return res.status(403).json({ error: "Team access is required." });
  next();
}

async function requireAuth(req, res, next) {
  try {
    const user = await sessionUser(req);
    if (!user) return res.status(401).json({ error: "Sign in is required." });
    req.authUser = user;
    next();
  } catch (error) {
    next(error);
  }
}

async function tableRows(table, orderBy = "created_at asc") {
  const result = await pool.query(`select * from ${table} order by ${orderBy}`);
  return result.rows;
}

async function loadSnapshot() {
  const [customers, leads, jobs, invoices, servicePlans, reviews, expenses, solicitations, calendarEvents] = await Promise.all([
    tableRows("customers", "name asc"),
    tableRows("leads", "follow_up_date asc nulls last, created_at asc"),
    pool.query("select * from jobs where not retained_for_payroll order by date asc, time asc").then(result => result.rows),
    tableRows("invoices", "issued_date desc nulls last, created_at desc"),
    tableRows("service_plans", "renewal_date asc nulls last"),
    tableRows("reviews", "submitted_at desc"),
    tableRows("expenses", "date desc"),
    tableRows("solicitations", "solicited_date desc, created_at desc"),
    tableRows("calendar_events", "date asc, start_time asc, created_at asc"),
  ]);

  return {
    customers: customers.map(toCustomer),
    leads: leads.map(toLead),
    jobs: jobs.map(toJob),
    invoices: invoices.map(toInvoice),
    servicePlans: servicePlans.map(toServicePlan),
    reviews: reviews.map(toReview),
    expenses,
    solicitations: solicitations.map(toSolicitation),
    calendarEvents: calendarEvents.map(toCalendarEvent),
  };
}

async function upsertCustomers(client, customers = []) {
  if (customers.length === 0) return;
  const rows = customers.map((customer) => ({
    id: customer.id,
    name: customer.name,
    phone: customer.phone ?? "",
    email: customer.email ?? "",
    address: customer.address ?? "",
    notes: customer.notes ?? "",
    subscribed_plan_id: customer.subscribedPlanId ?? null,
    insights: customer.insights ?? [],
  }));
  await client.query(
      `insert into customers (id, name, phone, email, address, notes, subscribed_plan_id, insights)
       select id, name, phone, email, address, notes, subscribed_plan_id, insights
       from jsonb_to_recordset($1::jsonb) as row(
         id text, name text, phone text, email text, address text, notes text,
         subscribed_plan_id text, insights text[]
       )
       on conflict (id) do update set
         name = case when customers.website_overrides ? 'name' then customers.name else excluded.name end,
         phone = case when customers.website_overrides ? 'phone' then customers.phone else excluded.phone end,
         email = case when customers.website_overrides ? 'email' then customers.email else excluded.email end,
         address = case when customers.website_overrides ? 'address' then customers.address else excluded.address end,
         notes = case when customers.website_overrides ? 'notes' then customers.notes else excluded.notes end,
         subscribed_plan_id = excluded.subscribed_plan_id,
         insights = excluded.insights`,
      [JSON.stringify(rows)],
    );
}

async function upsertLeads(client, leads = []) {
  if (leads.length === 0) return;
  const rows = leads.map((lead) => ({
    id: lead.id,
    name: lead.name,
    contact: lead.contact ?? "",
    address: lead.address ?? "",
    source: lead.source ?? "",
    status: lead.status ?? "new",
    estimated_value: lead.estimatedValue ?? 0,
    follow_up_date: lead.followUpDate || null,
    notes: lead.notes ?? "",
  }));
  await client.query(
      `insert into leads (id, name, contact, address, source, status, estimated_value, follow_up_date, notes)
       select id, name, contact, address, source, status, estimated_value, follow_up_date, notes
       from jsonb_to_recordset($1::jsonb) as row(
         id text, name text, contact text, address text, source text, status text,
         estimated_value numeric, follow_up_date date, notes text
       )
       on conflict (id) do update set
         name = case when leads.website_overrides ? 'name' then leads.name else excluded.name end,
         contact = case when leads.website_overrides ? 'contact' then leads.contact else excluded.contact end,
         address = case when leads.website_overrides ? 'address' then leads.address else excluded.address end,
         source = excluded.source,
         status = case when leads.website_overrides ? 'status' then leads.status else excluded.status end,
         estimated_value = case when leads.website_overrides ? 'estimatedValue' then leads.estimated_value else excluded.estimated_value end,
         follow_up_date = case when leads.website_overrides ? 'followUpDate' then leads.follow_up_date else excluded.follow_up_date end,
         notes = case when leads.website_overrides ? 'notes' then leads.notes else excluded.notes end`,
      [JSON.stringify(rows)],
    );
}

async function upsertJobs(client, jobs = [], snapshotStartedAt = new Date()) {
  if (jobs.length === 0) return;
  const rows = jobs.map((job) => {

    return ({
    id: job.id,
    date: job.date,
    time: job.time,
    customer_id: job.customerId,
    address: job.address ?? "",
    service_type: job.serviceType ?? "",
    status: job.status ?? "scheduled",
    crew_ids: job.crewIds ?? [],
    price: job.price ?? 0,
    amount_paid: 0,
    tip_amount: job.tipAmount ?? 0,
    payment_status: "unpaid",
    payment_method: job.paymentMethod ?? null,
    notes: job.notes ?? "",
    before_photo: job.beforePhoto ?? null,
    after_photo: job.afterPhoto ?? null,
    source: job.source ?? "spreadsheet-import",
    });
  });
  await client.query(
      `insert into jobs (
         id, date, time, customer_id, address, service_type, status, crew_ids,
         price, amount_paid, tip_amount, payment_status, payment_method, notes,
         before_photo, after_photo, source
       )
       select id, date, time, customer_id, address, service_type, status, crew_ids,
         price, amount_paid, tip_amount, payment_status, payment_method, notes,
         before_photo, after_photo, source
       from jsonb_to_recordset($1::jsonb) as row(
         id text, date date, time text, customer_id text, address text, service_type text,
         status text, crew_ids text[], price numeric, amount_paid numeric, tip_amount numeric,
         payment_status text, payment_method text, notes text, before_photo text,
         after_photo text, source text
       )
       on conflict (id) do update set
         date = excluded.date,
         time = excluded.time,
         customer_id = excluded.customer_id,
         address = excluded.address,
         service_type = excluded.service_type,
         status = excluded.status,
         crew_ids = excluded.crew_ids,
         price = excluded.price,
         tip_amount = excluded.tip_amount,
         payment_status = case when jobs.amount_paid>0 and jobs.amount_paid<excluded.price then 'partially paid'
           when jobs.amount_paid>0 then 'paid' else jobs.payment_status end,
         notes = excluded.notes,
         before_photo = excluded.before_photo,
         after_photo = excluded.after_photo,
         source = excluded.source,
         latitude = case when jobs.address is distinct from excluded.address then null else jobs.latitude end,
         longitude = case when jobs.address is distinct from excluded.address then null else jobs.longitude end,
         geocoded_address = case when jobs.address is distinct from excluded.address then null else jobs.geocoded_address end,
         website_overrides = '{}'::jsonb,
         retained_for_payroll = false,
         updated_at = clock_timestamp()
       where jobs.sheet_patch is null and jobs.updated_at <= $2::timestamptz`,
      [JSON.stringify(rows), snapshotStartedAt],
    );
  await refreshServiceCommissionRates(client);
}

async function upsertInvoices(client, invoices = []) {
  if (invoices.length === 0) return;
  const rows = invoices.map((invoice) => ({
    id: invoice.id,
    customer_id: invoice.customerId,
    job_id: invoice.jobId,
    service_description: invoice.serviceDescription ?? "",
    price: invoice.price ?? 0,
    discount: invoice.discount ?? 0,
    tip: invoice.tip ?? 0,
    payment_method: invoice.paymentMethod ?? null,
    status: invoice.status ?? "unpaid",
    amount_paid: invoice.amountPaid ?? 0,
    due_date: invoice.dueDate || null,
    issued_date: invoice.issuedDate || null,
  }));
  await client.query(
      `insert into invoices (
         id, customer_id, job_id, service_description, price, discount, tip,
         payment_method, status, amount_paid, due_date, issued_date
       )
       select id, customer_id, job_id, service_description, price, discount, tip,
         payment_method, status, amount_paid, due_date, issued_date
       from jsonb_to_recordset($1::jsonb) as row(
         id text, customer_id text, job_id text, service_description text,
         price numeric, discount numeric, tip numeric, payment_method text,
         status text, amount_paid numeric, due_date date, issued_date date
       )
       on conflict (id) do update set
         customer_id = excluded.customer_id,
         job_id = excluded.job_id,
         service_description = excluded.service_description,
         price = excluded.price,
         discount = excluded.discount,
         tip = excluded.tip,
         payment_method = excluded.payment_method,
         status = excluded.status,
         amount_paid = excluded.amount_paid,
         due_date = excluded.due_date,
         issued_date = excluded.issued_date`,
      [JSON.stringify(rows)],
    );
}

async function upsertReviews(client, reviews = []) {
  if (reviews.length === 0) return;
  const rows = reviews.map((review) => ({
    id: review.id,
    submitted_at: review.submittedAt,
    name: review.name ?? "",
    rating: review.rating ?? 5,
    review: review.review ?? "",
    source: review.source ?? "spreadsheet-import",
  }));
  await client.query(
      `insert into reviews (id, submitted_at, name, rating, review, source)
       select id, submitted_at, name, rating, review, source
       from jsonb_to_recordset($1::jsonb) as row(
         id text, submitted_at timestamptz, name text, rating integer, review text, source text
       )
       on conflict (id) do update set
         submitted_at = excluded.submitted_at,
         name = excluded.name,
         rating = excluded.rating,
         review = excluded.review,
         source = excluded.source`,
      [JSON.stringify(rows)],
    );
}

function databaseDate(value) {
  if (!value || value === "Not listed") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

async function upsertServicePlans(client, plans = []) {
  if (plans.length === 0) return;
  const rows = plans.map((plan) => ({
    id: plan.id,
    type: plan.type,
    customer_id: plan.customerId,
    discount_pct: plan.discountPct ?? 0,
    renewal_date: databaseDate(plan.renewalDate),
    services_included: plan.servicesIncluded ?? [],
    price: plan.price ?? 0,
    payment_status: plan.paymentStatus ?? "unpaid",
    notes: plan.notes ?? "",
  }));
  await client.query(
    `insert into service_plans (
       id, type, customer_id, discount_pct, renewal_date, services_included,
       price, payment_status, notes
     )
     select id, type, customer_id, discount_pct, renewal_date, services_included,
       price, payment_status, notes
     from jsonb_to_recordset($1::jsonb) as row(
       id text, type text, customer_id text, discount_pct numeric, renewal_date date,
       services_included text[], price numeric, payment_status text, notes text
     )
     on conflict (id) do update set
       type = excluded.type,
       customer_id = excluded.customer_id,
       discount_pct = excluded.discount_pct,
       renewal_date = excluded.renewal_date,
       services_included = excluded.services_included,
       price = excluded.price,
       payment_status = excluded.payment_status,
       notes = excluded.notes`,
    [JSON.stringify(rows)],
  );
}

function assertUniqueSyncIds(payload) {
  const collections = ["customers", "jobs", "leads", "invoices", "servicePlans", "reviews"];

  for (const collection of collections) {
    const seen = new Set();
    const duplicates = new Set();

    for (const record of payload[collection] ?? []) {
      if (!record?.id) continue;
      if (seen.has(record.id)) duplicates.add(record.id);
      seen.add(record.id);
    }

    if (duplicates.size > 0) {
      throw new Error(`Google Sheets contains duplicate ${collection} IDs: ${[...duplicates].join(", ")}`);
    }
  }
}

async function syncSheetsIntoDatabase(payload, snapshotStartedAt) {
  assertUniqueSyncIds(payload);
  const client = await pool.connect();
  const customerIds = (payload.customers ?? []).map((customer) => customer.id);
  const jobIds = (payload.jobs ?? []).map((job) => job.id);
  const invoiceIds = (payload.invoices ?? []).map((invoice) => invoice.id);
  const reviewIds = (payload.reviews ?? []).map((review) => review.id);
  const servicePlanIds = (payload.servicePlans ?? []).map((plan) => plan.id);

  try {
    await client.query("begin");
    await upsertCustomers(client, payload.customers);
    await upsertLeads(client, payload.leads);
    await upsertJobs(client, payload.jobs, snapshotStartedAt);
    await upsertInvoices(client, payload.invoices);
    await upsertReviews(client, payload.reviews);
    await upsertServicePlans(client, payload.servicePlans);
    await client.query("delete from service_plans where id like 'sp-%' and not (id = any($1::text[]))", [servicePlanIds]);
    await client.query("delete from invoices where id like 'sheet-invoice-%' and not (id = any($1::text[]))", [invoiceIds]);
    await pruneMissingImportedJobs(client, jobIds, snapshotStartedAt);
    await client.query("delete from reviews where source = 'spreadsheet-import' and not (id = any($1::text[]))", [reviewIds]);
    await client.query("delete from customers where id like 'sheet-customer-%' and not (id = any($1::text[])) and not exists(select 1 from jobs where customer_id=customers.id)", [customerIds]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, database: Boolean(pool), pushNotifications: pushEnabled });
});

app.get("/api/auth/config", (_req, res) => {
  const state = randomBytes(24).toString("base64url");
  res.setHeader("Set-Cookie", cookie(authStateCookieName, state, { maxAge: 10 * 60 * 1000 }));
  res.json({ enabled: Boolean(googleClientId && pool), clientId: googleClientId, state, signupCodeRequired: Boolean(employeeAccessCode || ownerAccessCode || salesmanAccessCode) });
});

app.get("/api/auth/session", async (req, res, next) => {
  try {
    const user = await sessionUser(req);
    res.json({ user: user ? toAuthUser(user) : null });
  } catch (error) {
    next(error);
  }
});

function validAuthState(req) {
  const cookieState = parseCookies(req)[authStateCookieName];
  return Boolean(cookieState && req.body?.state && cookieState === req.body.state);
}

app.post("/api/auth/google", requireDatabase, async (req, res, next) => {
  try {
    if (!validAuthState(req)) return res.status(403).json({ error: "The sign-in page expired. Refresh and try again." });
    const profile = await verifyGoogleCredential(req.body.credential);
    const result = await pool.query("select * from user_accounts where google_sub = $1", [profile.googleSub]);
    const user = result.rows[0];
    if (!user) return res.json({ needsProfile: true, profile: { email: profile.email, name: profile.name, pictureUrl: profile.pictureUrl } });
    if (!user.active) return res.status(403).json({ error: "This account has been deactivated by an owner." });
    const updated = await pool.query(
      `update user_accounts set email = $2,
         name = case when profile_overrides ? 'name' then name else $3 end,
         picture_url = case when profile_overrides ? 'pictureUrl' then picture_url else $4 end,
         last_login_at = now(), updated_at = now() where id = $1 returning *`,
      [user.id, profile.email, profile.name, profile.pictureUrl],
    );

    await createSession(res, user.id);
    res.json({ user: toAuthUser(updated.rows[0]) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/register", requireDatabase, async (req, res, next) => {
  try {
    if (!validAuthState(req)) return res.status(403).json({ error: "The signup page expired. Refresh and try again." });
    const age = Number(req.body.age);
    const role = req.body.role;
    if (!Number.isInteger(age) || age < 13 || age > 120) return res.status(400).json({ error: "Enter an age between 13 and 120." });
    if (!["owner", "employee", "salesman"].includes(role)) return res.status(400).json({ error: "Choose owner, employee, or salesman." });
    const requiredCode = role === "salesman" ? salesmanAccessCode : role === "employee" ? employeeAccessCode : ownerAccessCode;
    if (!requiredCode) return res.status(503).json({ error: `The ${role} signup code is not configured. Contact the owner.` });
    if (requiredCode && req.body.accessCode !== requiredCode) return res.status(403).json({ error: `The ${role} access code is incorrect.` });
    const profile = await verifyGoogleCredential(req.body.credential);
    const result = await pool.query(
      `insert into user_accounts (google_sub, email, name, picture_url, age, role)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (google_sub) do update set email = excluded.email, name = excluded.name,
         picture_url = excluded.picture_url, age = excluded.age,
         last_login_at = now(), updated_at = now()
       returning *`,
      [profile.googleSub, profile.email, profile.name, profile.pictureUrl, age, role],
    );
    if (!result.rows[0].active) return res.status(403).json({ error: "This account is inactive. Contact the owner." });
    await createSession(res, result.rows[0].id);
    res.status(201).json({ user: toAuthUser(result.rows[0]) });
  } catch (error) {
    if (error?.code === "23505") return res.status(409).json({ error: "That Google email is already connected to another account." });
    next(error);
  }
});

app.post("/api/auth/logout", async (req, res, next) => {
  try {
    const token = parseCookies(req)[sessionCookieName];
    if (token && pool) await pool.query("delete from auth_sessions where token_hash = $1", [hashToken(token)]);
    res.setHeader("Set-Cookie", cookie(sessionCookieName, "", { maxAge: 0 }));
    res.json({ signedOut: true });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/auth/profile", requireDatabase, requireAuth, async (req, res, next) => {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const phone = typeof req.body?.phone === "string" ? req.body.phone.trim() : "";
    const pictureUrl = typeof req.body?.pictureUrl === "string" ? req.body.pictureUrl.trim() : "";
    if (!name || name.length > 120) return res.status(400).json({ error: "Enter a name up to 120 characters." });
    if (phone.length > 40) return res.status(400).json({ error: "Enter a phone number up to 40 characters." });
    if (pictureUrl.length > 2000 || (pictureUrl && !/^https:\/\//i.test(pictureUrl))) return res.status(400).json({ error: "Profile photo must use a secure https URL." });
    const result = await pool.query(
      `update user_accounts set name = $2, phone = $3, picture_url = $4,
         profile_overrides = coalesce(profile_overrides, '{}'::jsonb) || '{"name":true,"pictureUrl":true}'::jsonb,
         updated_at = now() where id = $1 returning *`,
      [req.authUser.id, name, phone, pictureUrl],
    );
    res.json({ user: toAuthUser(result.rows[0]) });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/auth/account", requireDatabase, requireAuth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    if (req.body?.confirmation !== "DELETE") {
      return res.status(400).json({ error: "Type DELETE to confirm account deletion." });
    }
    await client.query("begin");
    if (req.authUser.role === "owner") {
      const owners = await client.query("select count(*)::integer as count from user_accounts where role = 'owner' and active = true");
      if (owners.rows[0].count <= 1) {
        await client.query("rollback");
        return res.status(409).json({ error: "The only active owner cannot delete their account. Add another owner first." });
      }
    }
    const deletedIdentity = `deleted:${req.authUser.id}`;
    await client.query(
      `update user_accounts set google_sub = $2, email = $3, name = 'Deleted account', picture_url = '', phone = '',
         profile_overrides = '{}'::jsonb, active = false, updated_at = now() where id = $1`,
      [req.authUser.id, deletedIdentity, `${deletedIdentity}@invalid.local`],
    );
    await client.query("delete from auth_sessions where user_id = $1", [req.authUser.id]);
    await client.query("commit");
    res.setHeader("Set-Cookie", cookie(sessionCookieName, "", { maxAge: 0 }));
    res.json({ deleted: true });
  } catch (error) {
    await client.query("rollback");
    next(error);
  } finally {
    client.release();
  }
});

app.use("/api", requireAuth);
installWorkforce(app,pool,requireOwner,sendPushToRole);

app.post("/api/issues", requireDatabase, async (req, res, next) => {
  try {
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    const pageUrl = typeof req.body?.pageUrl === "string" ? req.body.pageUrl.trim() : "";
    if (!message || message.length > 4000) return res.status(400).json({ error: "Describe the problem in 4,000 characters or fewer." });
    if (pageUrl.length > 2000) return res.status(400).json({ error: "The page address is too long." });
    const result = await pool.query(
      `insert into manager_issues (reporter_id, message, page_url) values ($1, $2, $3)
       returning id, message, page_url, created_at`,
      [req.authUser.id, message, pageUrl],
    );
    await audit(req.authUser.id, "report_issue", "manager_issue", result.rows[0].id, { pageUrl });
    void sendPushToRole("owner", { title: "Employee reported a problem", body: `${req.authUser.name}: ${message.slice(0, 140)}`, tag: `issue-${result.rows[0].id}` }).catch(console.error);
    res.status(201).json({ id: result.rows[0].id, reporterName: req.authUser.name, message: result.rows[0].message, pageUrl: result.rows[0].page_url, createdAt: result.rows[0].created_at });
  } catch (error) { next(error); }
});

app.get("/api/owner/issues", requireDatabase, requireOwner, async (_req, res, next) => {
  try {
    const result = await pool.query(
      `select mi.id, mi.message, mi.page_url, mi.created_at, ua.name as reporter_name
       from manager_issues mi join user_accounts ua on ua.id = mi.reporter_id
       order by mi.created_at desc limit 100`,
    );
    res.json({ issues: result.rows.map((row) => ({ id: row.id, reporterName: row.reporter_name, message: row.message, pageUrl: row.page_url, createdAt: row.created_at })) });
  } catch (error) { next(error); }
});

app.get("/api/notifications/read", requireDatabase, async (req, res, next) => {
  try {
    const result = await pool.query(
      "select notification_key from notification_reads where user_id = $1 order by read_at desc",
      [req.authUser.id],
    );
    res.json({ readKeys: result.rows.map((row) => row.notification_key) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/notifications/read", requireDatabase, async (req, res, next) => {
  try {
    const submittedKeys = Array.isArray(req.body?.keys) ? req.body.keys : [];
    const readKeys = [...new Set(submittedKeys.filter((key) => typeof key === "string" && key.length > 0 && key.length <= 1000))];
    if (submittedKeys.length > 500 || readKeys.length !== submittedKeys.length) {
      return res.status(400).json({ error: "Notification keys are invalid." });
    }
    if (readKeys.length) {
      await pool.query(
        `insert into notification_reads (user_id, notification_key)
         select $1, unnest($2::text[])
         on conflict (user_id, notification_key) do update set read_at = now()`,
        [req.authUser.id, readKeys],
      );
    }
    res.json({ readKeys });
  } catch (error) {
    next(error);
  }
});

app.get("/api/push/config", requireDatabase, async (req, res, next) => {
  try {
    const result = await pool.query("select count(*)::integer as count from push_subscriptions where user_id = $1", [req.authUser.id]);
    res.json({ enabled: pushEnabled, publicKey: pushEnabled ? vapidPublicKey : "", subscribed: result.rows[0].count > 0 });
  } catch (error) { next(error); }
});

app.post("/api/push/subscriptions", requireDatabase, async (req, res, next) => {
  try {
    const { endpoint, keys } = req.body || {};
    if (!pushEnabled) return res.status(503).json({ error: "Phone notifications are not configured yet." });
    if (typeof endpoint !== "string" || endpoint.length > 4000 || typeof keys?.p256dh !== "string" || typeof keys?.auth !== "string") {
      return res.status(400).json({ error: "The notification subscription is invalid." });
    }
    await pool.query(
      `insert into push_subscriptions (user_id, endpoint, p256dh, auth)
       values ($1, $2, $3, $4)
       on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh,
         auth = excluded.auth, updated_at = now()`,
      [req.authUser.id, endpoint, keys.p256dh, keys.auth],
    );
    res.status(201).json({ subscribed: true });
  } catch (error) { next(error); }
});

app.delete("/api/push/subscriptions", requireDatabase, async (req, res, next) => {
  try {
    const endpoint = typeof req.body?.endpoint === "string" ? req.body.endpoint : "";
    if (!endpoint) return res.status(400).json({ error: "The notification subscription is invalid." });
    await pool.query("delete from push_subscriptions where user_id = $1 and endpoint = $2", [req.authUser.id, endpoint]);
    res.json({ subscribed: false });
  } catch (error) { next(error); }
});

app.post("/api/push/test", requireDatabase, async (req, res, next) => {
  try {
    if (!pushEnabled) return res.status(503).json({ error: "Phone notifications are not configured yet." });
    await sendPushToUsers([req.authUser.id], {
      title: "Notifications are working",
      body: `The Powerwashing Pros can now notify ${req.authUser.name} on this device.`,
      tag: `push-test-${req.authUser.id}`,
    });
    res.json({ sent: true });
  } catch (error) { next(error); }
});

app.get("/api/bootstrap", requireDatabase, requireOwner, async (_req, res, next) => {
  try {
    res.json(await loadSnapshot());
  } catch (error) {
    next(error);
  }
});

async function runSheetSync() {
  const { rows: [{ started_at: snapshotStartedAt }] } = await pool.query("select clock_timestamp() as started_at");
  const response = await fetch(syncUrl, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`Sheet sync endpoint failed with ${response.status}`);
  const payload = await response.json();
  const customersById = new Map((payload.customers ?? []).map((customer) => [customer.id, customer]));
  for (const plan of payload.servicePlans ?? []) {
    if (plan.customer?.id && !customersById.has(plan.customer.id)) customersById.set(plan.customer.id, plan.customer);
  }
  payload.customers = [...customersById.values()];
  await syncSheetsIntoDatabase(payload, snapshotStartedAt);
  lastAutomaticSheetSyncAt = Date.now();
  return loadSnapshot();
}

async function refreshSheetsIfStale() {
  if (!syncUrl || Date.now() - lastAutomaticSheetSyncAt < automaticSheetSyncIntervalMs) return;
  if (!activeSheetSync) {
    activeSheetSync = runSheetSync().finally(() => { activeSheetSync = null; });
  }
  await activeSheetSync;
}

let drainingJobs=false;
async function drainJobs(){
  if(drainingJobs||!pool||!syncUrl)return;
  drainingJobs=true;
  try {while(await flushJob(pool,runSheetAction)){ /* drain ready jobs */ }}
  catch(error){ console.error("Sheet delivery deferred", error.message) }
  finally{drainingJobs=false}
}
async function runSheetAction(action, row) {
  if (!syncUrl) throw new Error("SHEETS_SYNC_URL is not configured.");
  const response = await fetch(syncUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, row }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Sheet write endpoint failed with ${response.status}`);
  const payload = await response.json();
  if (payload?.ok === false) throw new Error(payload.error || "Google Sheets rejected the update.");
  return payload;
}

app.post("/api/sync-sheets", requireDatabase, requireOwner, async (_req, res, next) => {
  try {
    if (!syncUrl) {
      res.status(503).json({ error: "SHEETS_SYNC_URL is not configured." });
      return;
    }
    if (!activeSheetSync) {
      activeSheetSync = runSheetSync().finally(() => {
        activeSheetSync = null;
      });
    }
    res.json(await activeSheetSync);
  } catch (error) {
    next(error);
  }
});

app.post("/api/customers", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const { name, phone = "", email = "", address = "", notes = "" } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: "Customer name is required." });
    const customerId = `manual-customer-${randomUUID()}`;
    await runSheetAction("addCustomer", { customerId, name: name.trim(), phone, email, address, notes });
    const overrides = { name: true, phone: true, email: true, address: true, notes: true };
    const result = await pool.query(
      `insert into customers (id, name, phone, email, address, notes, insights, website_overrides)
       values ($1, $2, $3, $4, $5, $6, '{}', $7::jsonb)
       returning *`,
      [customerId, name.trim(), phone, email, address, notes, JSON.stringify(overrides)],
    );
    res.status(201).json(toCustomer(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

app.patch("/api/customers/:id", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const { name, phone, email, address, notes } = req.body;
    const editableFields = ["name", "phone", "email", "address", "notes"];
    const overrides = Object.fromEntries(editableFields.filter((field) => Object.hasOwn(req.body, field)).map((field) => [field, true]));
    const result = await pool.query(
      `update customers
       set name = coalesce($2, name), phone = coalesce($3, phone), email = coalesce($4, email),
           address = coalesce($5, address), notes = coalesce($6, notes),
           website_overrides = website_overrides || $7::jsonb, updated_at = now()
       where id = $1 returning *`,
      [req.params.id, name, phone, email, address, notes, JSON.stringify(overrides)],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Customer not found." });
    res.json(toCustomer(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

app.post("/api/leads", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const { name, contact = "", address = "", status = "new", estimatedValue = 0, followUpDate, notes = "" } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: "Lead name is required." });
    const leadId = `manual-lead-${randomUUID()}`;
    await runSheetAction("addLead", { leadId, name: name.trim(), contact, address, status, estimatedValue, followUpDate, notes });
    const overrides = { name: true, contact: true, address: true, status: true, estimatedValue: true, followUpDate: true, notes: true };
    const result = await pool.query(
      `insert into leads (id, name, contact, address, source, status, estimated_value, follow_up_date, notes, website_overrides)
       values ($1, $2, $3, $4, 'Manual entry', $5, $6, $7, $8, $9::jsonb) returning *`,
      [leadId, name.trim(), contact, address, status, estimatedValue, followUpDate || null, notes, JSON.stringify(overrides)],
    );
    res.status(201).json(toLead(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

const recurringFrequencyLabels = {
  monthly: "Monthly",
  "3-month": "3 months",
  "4-month": "4 months",
  "6-month": "6 months",
  yearly: "Yearly",
};

app.post("/api/jobs", requireDatabase, requireOwner, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { date, time = "09:00", customerId, address, serviceType, status = "scheduled", price = 0, notes = "", employeeInstructions = "", recurrence } = req.body;
    if (!date || !customerId || !address?.trim() || !serviceType?.trim()) {
      return res.status(400).json({ error: "Date, customer, address, and service are required." });
    }
    if (recurrence && (!recurringFrequencyLabels[recurrence.frequency] || !recurrence.renewalDate)) {
      return res.status(400).json({ error: "Recurring jobs require a supported frequency and next service date." });
    }
    const customerResult = await client.query("select name, phone from customers where id = $1", [customerId]);
    if (!customerResult.rows[0]) return res.status(400).json({ error: "Customer was not found." });
    const jobId = `manual-job-${randomUUID()}`;
    const planId = recurrence ? `manual-plan-${randomUUID()}` : null;
    const sheetRow = {
      jobId,
      planId,
      customerId,
      name: customerResult.rows[0].name,
      phone: customerResult.rows[0].phone,
      date,
      time,
      address: address.trim(),
      serviceType: serviceType.trim(),
      status,
      price,
      amountPaid: 0,
      paymentStatus: "unpaid",
      notes,
    };
    if (recurrence) {
      Object.assign(sheetRow, {
        frequency: recurringFrequencyLabels[recurrence.frequency],
        renewalDate: recurrence.renewalDate,
        servicesIncluded: serviceType.trim(),
        paymentStatus: recurrence.paymentStatus || "unpaid",
      });
      await runSheetAction("addRecurringJob", sheetRow);
    } else {
      await runSheetAction("addUpcomingJob", sheetRow);
    }

    const overrides = { date: true, time: true, customerId: true, address: true, serviceType: true, status: true, price: true, notes: true, employeeInstructions: true };
    await client.query("begin");
    const result = await client.query(
      `insert into jobs (id, date, time, customer_id, address, service_type, status, price, amount_paid, payment_status, notes, employee_instructions, source, website_overrides)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'manual', $13::jsonb) returning *`,
      [jobId, date, time, customerId, address.trim(), serviceType.trim(), status, price, 0, "unpaid", notes, String(employeeInstructions).trim(), JSON.stringify(overrides)],
    );
    let servicePlan;
    if (recurrence) {
      const planResult = await client.query(
        `insert into service_plans (id, type, customer_id, discount_pct, renewal_date, services_included, price, payment_status, notes)
         values ($1, $2, $3, 0, $4, $5, $6, $7, $8) returning *`,
        [planId, recurrence.frequency, customerId, recurrence.renewalDate, [serviceType.trim()], price, recurrence.paymentStatus || "unpaid", `Website recurring job. Frequency: ${recurringFrequencyLabels[recurrence.frequency]}. ${notes}`.trim()],
      );
      servicePlan = toServicePlan(planResult.rows[0]);
    }
    await client.query("commit");
    res.status(201).json({ job: toJob(result.rows[0]), ...(servicePlan ? { servicePlan } : {}) });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});

app.delete("/api/jobs/:id", requireDatabase, requireOwner, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const existing = await client.query("select id,sheet_lease>now() as writing from jobs where id = $1 for update", [req.params.id]);
    if(existing.rows[0]?.writing)return res.status(409).json({error:"This job is syncing. Retry deletion in a moment."});
    if (!existing.rows[0]) return res.status(404).json({ error: "Job not found." });
    const payroll = await client.query("select 1 from payroll_run_lines where job_id = $1 limit 1", [req.params.id]);
    if (payroll.rows[0]) return res.status(409).json({ error: "This job is linked to payroll and cannot be deleted. Keep it for your payment history." });
    const locked = await client.query("select 1 from sales_credits sc where sc.job_id=$1 and (sc.status in ('approved','paid') or exists(select 1 from payroll_run_lines where sales_credit_id=sc.id))", [req.params.id]);
    if (locked.rows[0]) return res.status(409).json({ error: "This job has locked sales earnings. Cancel it and use a payroll correction instead of deleting it." });
    await runSheetAction("deleteJob", { jobId: req.params.id });
    await client.query("delete from sales_credits where job_id=$1", [req.params.id]);
    await client.query("delete from invoices where job_id = $1", [req.params.id]);
    await client.query("delete from jobs where id = $1", [req.params.id]);
    await client.query("commit");
    res.json({ deleted: true });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    await client.query("rollback").catch(() => undefined);
    client.release();
  }
});

app.delete("/api/leads/:id", requireDatabase, requireOwner, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const existing = await client.query("select id, source from leads where id = $1", [req.params.id]);
    const lead = existing.rows[0];
    if (!lead) return res.status(404).json({ error: "Lead not found." });

    if (lead.source === "Check-Ups sheet" || lead.source === "Manual entry") {
      await runSheetAction("deleteLead", { leadId: lead.id });
    }

    await client.query("begin");
    if (lead.source === "Map solicitation" && lead.id.startsWith("solicitation-")) {
      const solicitationId = lead.id.slice("solicitation-".length);
      await client.query(
        `update solicitations set outcome = 'no answer', follow_up_date = null, updated_at = now() where id = $1`,
        [solicitationId],
      );
    }
    await client.query("delete from leads where id = $1", [lead.id]);
    await client.query("commit");
    res.json({ deleted: true });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});

app.patch("/api/leads/:id", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const { name, contact, address, status, estimatedValue, notes, followUpDate } = req.body;
    const editableFields = ["name", "contact", "address", "status", "estimatedValue", "followUpDate", "notes"];
    const overrides = Object.fromEntries(editableFields.filter((field) => Object.hasOwn(req.body, field)).map((field) => [field, true]));
    const result = await pool.query(
      `update leads
       set name = coalesce($2, name),
           contact = coalesce($3, contact),
           address = coalesce($4, address),
           status = coalesce($5, status),
           estimated_value = coalesce($6, estimated_value),
           follow_up_date = case when $9::jsonb ? 'followUpDate' then $7::date else follow_up_date end,
           notes = coalesce($8, notes),
           website_overrides = website_overrides || $9::jsonb,
           updated_at = now()
       where id = $1
       returning *`,
      [req.params.id, name, contact, address, status, estimatedValue, followUpDate || null, notes, JSON.stringify(overrides)],
    );
    if (!result.rows[0]) {
      res.status(404).json({ error: "Lead not found." });
      return;
    }
    res.json(toLead(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

app.patch("/api/jobs/:id", requireDatabase, requireOwner, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { date, time, customerId, address, serviceType, status, tipAmount, price, paymentMethod, notes, employeeInstructions, latitude, longitude } = req.body;
    const editableFields = ["date", "time", "customerId", "address", "serviceType", "status", "tipAmount", "price", "paymentMethod", "notes", "employeeInstructions","amountPaid"];
    const overrides = Object.fromEntries(editableFields.filter((field) => Object.hasOwn(req.body, field)).map((field) => [field, true]));
    const existingResult = await client.query(
      `select jobs.*, customers.name as customer_name, customers.phone as customer_phone
       from jobs
       left join customers on customers.id = jobs.customer_id
       where jobs.id = $1 for update of jobs`,
      [req.params.id],
    );
    const existing = existingResult.rows[0];
    if (!existing) {
      res.status(404).json({ error: "Job not found." });
      return;
    }

    const effectivePrice = Number(price ?? existing.price);
    const effectiveAmountPaid = Number(req.body.amountPaid ?? existing.amount_paid);
    if(Object.hasOwn(req.body,"amountPaid") && (typeof req.body.amountPaid!=="number" || effectiveAmountPaid>effectivePrice || effectiveAmountPaid<0 || !Number.isInteger(Number((effectiveAmountPaid*100).toFixed(6)))))return res.status(400).json({error:"Enter the amount collected up to the job price."});
    const effectivePaymentStatus = overrides.amountPaid || overrides.price ? paymentState(effectivePrice,effectiveAmountPaid) : existing.payment_status;

    if (Object.keys(overrides).length > 0) {
      let customerName = existing.customer_name ?? "Customer";
      let customerPhone = existing.customer_phone ?? "";
      if (customerId && customerId !== existing.customer_id) {
        const customerResult = await client.query("select name, phone from customers where id = $1", [customerId]);
        if (!customerResult.rows[0]) {
          res.status(400).json({ error: "Customer was not found." });
          return;
        }
        customerName = customerResult.rows[0].name;
        customerPhone = customerResult.rows[0].phone;
      }

      const sheetRow = { jobId: req.params.id };
      if (Object.hasOwn(req.body, "customerId")) Object.assign(sheetRow, { customerId, name: customerName, phone: customerPhone });
      if (Object.hasOwn(req.body, "date") || Object.hasOwn(req.body, "time")) {
        Object.assign(sheetRow, { date: date ?? databaseDate(existing.date), time: time ?? existing.time });
      }
      for (const field of ["address", "serviceType", "status", "tipAmount", "price", "paymentMethod", "notes", "employeeInstructions"]) {
        if (Object.hasOwn(req.body, field)) sheetRow[field] = req.body[field];
      }
      Object.assign(sheetRow, { paymentStatus: effectivePaymentStatus, amountPaid: effectiveAmountPaid });
      await enqueueJob(client, sheetRow);
    }

    const result = await client.query(
      `update jobs
       set date = coalesce($2, date),
           time = coalesce($3, time),
           customer_id = coalesce($4, customer_id),
           address = coalesce($5, address),
           service_type = coalesce($6, service_type),
           status = coalesce($7, status),
           payment_status = coalesce($8, payment_status),
           amount_paid = coalesce($9, amount_paid),
           tip_amount = coalesce($10, tip_amount),
           price = coalesce($11, price),
           payment_method = coalesce($12, payment_method),
           notes = coalesce($13, notes),
           employee_instructions = coalesce($17, employee_instructions),
           latitude = case when $5::text is not null and $5::text is distinct from address then null else coalesce($14, latitude) end,
           longitude = case when $5::text is not null and $5::text is distinct from address then null else coalesce($15, longitude) end,
           geocoded_address = case
             when $5::text is not null and $5::text is distinct from address then null
             when $14::double precision is not null and $15::double precision is not null then address
             else geocoded_address
           end,
           website_overrides = website_overrides || $16::jsonb,
           updated_at = clock_timestamp()
       where id = $1
       returning *`,
      [req.params.id, date, time, customerId, address, serviceType, status, effectivePaymentStatus, effectiveAmountPaid, tipAmount, price, paymentMethod, notes, latitude, longitude, JSON.stringify(overrides), employeeInstructions],
    );
    if (Object.hasOwn(req.body, "serviceType")) await refreshServiceCommissionRates(client, { jobId: req.params.id });
    await client.query("commit");
    void drainJobs();
    res.json(toJob(result.rows[0]));
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    await client.query("rollback").catch(() => undefined);
    client.release();
  }
});

app.post("/api/solicitations", requireDatabase, ownerOrSalesman, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { address, latitude, longitude, solicitedDate, outcome, followUpDate, notes } = req.body;
    if (!address || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      res.status(400).json({ error: "Address and valid coordinates are required." });
      return;
    }
    const subject = req.authUser;
    await client.query("begin");
    const result = await client.query(
      `insert into solicitations (address, latitude, longitude, solicited_date, outcome, follow_up_date, notes, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       returning *`,
      [address, latitude, longitude, solicitedDate || new Date().toISOString().slice(0, 10), outcome || "no answer", followUpDate || null, notes || "", subject.id],
    );
    const solicitation = toSolicitation(result.rows[0]);
    const lead = await syncSolicitationLead(client, result.rows[0]);
    await client.query("commit");
    res.status(201).json({ solicitation, lead, removedLeadId: lead ? undefined : solicitationLeadId(solicitation.id) });
  } catch (error) {
    await client.query("rollback");
    next(error);
  } finally {
    client.release();
  }
});

app.patch("/api/solicitations/:id", requireDatabase, ownerOrSalesman, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { address, latitude, longitude, solicitedDate, outcome, followUpDate, notes } = req.body;
    const hasFollowUpDate = Object.hasOwn(req.body, "followUpDate");
    await client.query("begin");
    const result = await client.query(
      `update solicitations
       set address = coalesce($2, address),
           latitude = coalesce($3, latitude),
           longitude = coalesce($4, longitude),
           solicited_date = coalesce($5, solicited_date),
           outcome = coalesce($6, outcome),
           follow_up_date = case when $8::boolean then nullif($7, '')::date else follow_up_date end,
           notes = coalesce($9, notes)
       where id = $1 and ($10::boolean or created_by = $11)
       returning *`,
      [req.params.id, address, latitude, longitude, solicitedDate, outcome, followUpDate, hasFollowUpDate, notes, req.authUser.role === "owner", req.authUser.id],
    );
    if (!result.rows[0]) {
      await client.query("rollback");
      res.status(404).json({ error: "Solicitation not found." });
      return;
    }
    const solicitation = toSolicitation(result.rows[0]);
    const lead = await syncSolicitationLead(client, result.rows[0]);
    await client.query("commit");
    res.json({ solicitation, lead, removedLeadId: lead ? undefined : solicitationLeadId(solicitation.id) });
  } catch (error) {
    await client.query("rollback");
    next(error);
  } finally {
    client.release();
  }
});

app.delete("/api/solicitations/:id", requireDatabase, ownerOrSalesman, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await client.query(
      "delete from solicitations where id = $1 and ($2::boolean or created_by = $3) returning id",
      [req.params.id, req.authUser.role === "owner", req.authUser.id],
    );
    if (!result.rows[0]) {
      await client.query("rollback");
      return res.status(404).json({ error: "Solicitation not found." });
    }
    const removedLeadId = solicitationLeadId(req.params.id);
    await client.query("delete from leads where id = $1 and source = 'Map solicitation'", [removedLeadId]);
    await client.query("commit");
    res.json({ deleted: true, removedLeadId });
  } catch (error) {
    await client.query("rollback");
    next(error);
  } finally {
    client.release();
  }
});

app.post("/api/calendar-events", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const { title, type = "other", date, startTime = "09:00", endTime = "", location = "", notes = "" } = req.body;
    if (!title?.trim() || !date) return res.status(400).json({ error: "Event title and date are required." });
    const result = await pool.query(
      `insert into calendar_events (title, type, date, start_time, end_time, location, notes)
       values ($1, $2, $3, $4, $5, $6, $7) returning *`,
      [title.trim(), type, date, startTime || "09:00", endTime || "", location.trim(), notes],
    );
    res.status(201).json(toCalendarEvent(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

app.patch("/api/calendar-events/:id", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const { title, type, date, startTime, endTime, location, notes } = req.body;
    const result = await pool.query(
      `update calendar_events
       set title = coalesce($2, title), type = coalesce($3, type), date = coalesce($4, date),
           start_time = coalesce($5, start_time), end_time = coalesce($6, end_time),
           location = coalesce($7, location), notes = coalesce($8, notes), updated_at = now()
       where id = $1 returning *`,
      [req.params.id, title?.trim(), type, date, startTime, endTime, location?.trim(), notes],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Calendar event not found." });
    res.json(toCalendarEvent(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

app.delete("/api/calendar-events/:id", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const result = await pool.query("delete from calendar_events where id = $1 returning id", [req.params.id]);
    if (!result.rows[0]) return res.status(404).json({ error: "Calendar event not found." });
    res.json({ deleted: true });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/invoices/:id", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const { status, amountPaid, paymentMethod, price, discount, tip, serviceDescription } = req.body;
    const result = await pool.query(
      `update invoices
       set status = coalesce($2, status),
           amount_paid = coalesce($3, amount_paid),
           payment_method = coalesce($4, payment_method),
           price = coalesce($5, price),
           discount = coalesce($6, discount),
           tip = coalesce($7, tip),
           service_description = coalesce($8, service_description)
       where id = $1
       returning *`,
      [req.params.id, status, amountPaid, paymentMethod, price, discount, tip, serviceDescription],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Invoice not found." });
    res.json(toInvoice(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

app.post("/api/service-plans", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const { type, customerId, renewalDate, servicesIncluded = [], price = 0, paymentStatus = "unpaid", notes = "" } = req.body;
    if (!recurringFrequencyLabels[type] || !customerId || !renewalDate) {
      return res.status(400).json({ error: "Customer, frequency, and renewal date are required." });
    }
    const customerResult = await pool.query("select name, phone from customers where id = $1", [customerId]);
    if (!customerResult.rows[0]) return res.status(400).json({ error: "Customer was not found." });
    const cleanServices = Array.isArray(servicesIncluded)
      ? servicesIncluded.map((service) => String(service).trim()).filter(Boolean)
      : [String(servicesIncluded).trim()].filter(Boolean);
    if (!cleanServices.length) return res.status(400).json({ error: "At least one service is required." });

    const planId = `manual-plan-${randomUUID()}`;
    await runSheetAction("addServicePlan", {
      planId,
      customerId,
      name: customerResult.rows[0].name,
      phone: customerResult.rows[0].phone,
      frequency: recurringFrequencyLabels[type],
      renewalDate,
      servicesIncluded: cleanServices.join(", "),
      price: Number(price) || 0,
      paymentStatus,
      notes,
    });
    const result = await pool.query(
      `insert into service_plans (id, type, customer_id, discount_pct, renewal_date, services_included, price, payment_status, notes)
       values ($1, $2, $3, 0, $4, $5, $6, $7, $8) returning *`,
      [planId, type, customerId, renewalDate, cleanServices, Number(price) || 0, paymentStatus, notes],
    );
    res.status(201).json(toServicePlan(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

app.patch("/api/service-plans/:id", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const { type, customerId, discountPct, renewalDate, servicesIncluded, price, paymentStatus, notes } = req.body;
    const result = await pool.query(
      `update service_plans
       set type = coalesce($2, type),
           customer_id = coalesce($3, customer_id),
           discount_pct = coalesce($4, discount_pct),
           renewal_date = coalesce($5, renewal_date),
           services_included = coalesce($6, services_included),
           price = coalesce($7, price),
           payment_status = coalesce($8, payment_status),
           notes = coalesce($9, notes)
       where id = $1
       returning *`,
      [req.params.id, type, customerId, discountPct, renewalDate, servicesIncluded, price, paymentStatus, notes],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Service plan not found." });
    res.json(toServicePlan(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

async function audit(actorId, action, entityType, entityId, details = {}, db=pool) {
  await db.query(
    "insert into activity_log (actor_id, action, entity_type, entity_id, details) values ($1, $2, $3, $4, $5::jsonb)",
    [actorId, action, entityType, String(entityId), JSON.stringify(details)],
  );
}

async function employeeSubject(req) {
  if (req.authUser.role === "employee") return req.authUser;
  const requestedId = req.query.employeeId || req.body?.employeeId;
  if (requestedId) {
    const requested = await pool.query("select * from user_accounts where id = $1 and role = 'employee' and active = true", [requestedId]);
    if (requested.rows[0]) return requested.rows[0];
  }
  const firstEmployee = await pool.query("select * from user_accounts where role = 'employee' and active = true order by created_at asc limit 1");
  return firstEmployee.rows[0] || req.authUser;
}

const earningSelect = `
  select es.*, ja.original_job_price, ja.base_commission_pct, ja.upsell_commission_pct,
    ja.contract_bonus_pct, ja.tip_share_pct, ua.name as employee_name,
    customers.name as customer_name, jobs.date as job_date, jobs.status as job_status,
    jobs.date <= current_date as job_is_due,
    contract_submissions.status as contract_status
  from earning_submissions es
  join job_assignments ja on ja.job_id = es.job_id and ja.employee_id = es.employee_id
  join user_accounts ua on ua.id = es.employee_id
  join jobs on jobs.id = es.job_id
  join customers on customers.id = jobs.customer_id
  left join contract_submissions on contract_submissions.id = es.contract_submission_id`;

app.get("/api/jobs/sync-pending", requireDatabase, allowEmployeeOrOwner, async(req,res,next)=>{
  try{
    const {rows}=await pool.query(`select id from jobs where sheet_patch is not null
      and ($1::boolean or exists(select 1 from job_assignments ja where ja.job_id=jobs.id and ja.employee_id=$2))`,
      [req.authUser.role==="owner",req.authUser.id])
    res.json(rows.map(row=>row.id))
  }catch(error){next(error)}
})

app.get("/api/employee/bootstrap", requireDatabase, allowEmployeeOrOwner, async (req, res, next) => {
  try {
    void refreshSheetsIfStale().catch(error=>console.warn("Background sheet refresh failed",error.message));
    const subject = await employeeSubject(req);
    const jobsResult = await pool.query(
      `select jobs.* from jobs
       join job_assignments on job_assignments.job_id = jobs.id
       where job_assignments.employee_id = $1
         and not jobs.retained_for_payroll
         and jobs.date between (now() at time zone 'America/Chicago')::date - 7 and (now() at time zone 'America/Chicago')::date + 7
       order by jobs.date asc, jobs.time asc`,
      [subject.id],
    );
    const customerIds = [...new Set(jobsResult.rows.map((row) => row.customer_id))];
    const [customersResult, assignmentsResult, earningsResult, contractsResult, payoutsResult] = await Promise.all([
      customerIds.length
        ? pool.query("select id, name, phone, address, notes from customers where id = any($1::text[]) order by name", [customerIds])
        : Promise.resolve({ rows: [] }),
      pool.query(
        `select ja.*, ua.name as employee_name from job_assignments ja
         join user_accounts ua on ua.id = ja.employee_id
         join jobs on jobs.id = ja.job_id
         where ja.employee_id = $1 and not jobs.retained_for_payroll and jobs.date between (now() at time zone 'America/Chicago')::date - 7 and (now() at time zone 'America/Chicago')::date + 7`,
        [subject.id],
      ),
      pool.query(`${earningSelect} where es.employee_id = $1 order by jobs.date desc`, [subject.id]),
      pool.query(
        `select cs.*, ua.name as employee_name from contract_submissions cs
         join user_accounts ua on ua.id = cs.employee_id
         where cs.employee_id = $1 order by cs.created_at desc`,
        [subject.id],
      ),
      pool.query("select payouts.*, ua.name as employee_name from payouts join user_accounts ua on ua.id = payouts.employee_id where payouts.employee_id = $1 order by paid_at desc", [subject.id]),
    ]);
    const customers = customersResult.rows.map((row) => ({
      id: row.id, name: row.name, phone: row.phone, email: "", address: row.address,
      notes: row.notes, insights: [],
    }));
    const jobs = jobsResult.rows.map((row) => ({
      ...toJob(row), tipAmount: 0, paymentMethod: undefined,
    }));
    res.json({
      employee: toEmployeeProfile(subject),
      preview: req.authUser.role === "owner",
      customers,
      jobs,
      assignments: assignmentsResult.rows.map(toAssignment),
      earnings: earningsResult.rows.map(toEarning),
      reimbursements: await loadReimbursements(pool, subject.id),
      contracts: contractsResult.rows.map(toContract),
      solicitations: [],
      payouts: payoutsResult.rows.map((row) => ({
        id: row.id, employeeId: row.employee_id, employeeName: row.employee_name,
        amount: Number(row.amount), paidAt: row.paid_at?.toISOString?.() ?? row.paid_at,
        earningIds: row.earning_ids ?? [],
      })),
    });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/employee/jobs/:id", requireDatabase, allowEmployeeOrOwner, async (req, res, next) => {
  const client=await pool.connect();
  try {
    const subject = await employeeSubject(req);
    await client.query("begin");
    const assignment=await client.query(`select j.status,j.payment_status,j.amount_paid from jobs j join job_assignments ja on ja.job_id=j.id
      where j.id=$1 and ja.employee_id=$2 and not j.retained_for_payroll
      and j.date between (now() at time zone 'America/Chicago')::date-7 and (now() at time zone 'America/Chicago')::date+7 for update of j,ja`,[req.params.id,subject.id]);
    if(!assignment.rows.length)return res.status(403).json({error:"This job is outside your current assignments. Refresh your schedule."});
    if(assignment.rows[0].status==="canceled")return res.status(409).json({error:"This job was canceled. Ask dispatch to reschedule it."});
    const allowedStatuses = ["scheduled", "in progress", "completed", "canceled", "past due"];
    const status = Object.hasOwn(req.body, "status") ? req.body.status : undefined;
    const notes = Object.hasOwn(req.body, "notes") ? String(req.body.notes ?? "") : undefined;
    if (status !== undefined && !allowedStatuses.includes(status)) return res.status(400).json({ error: "Job status is invalid." });
    if (status === undefined && notes === undefined) return res.status(400).json({ error: "Status or notes are required." });
    const sheetRow = { jobId: req.params.id };
    if (status !== undefined) Object.assign(sheetRow,{status,paymentStatus:assignment.rows[0].payment_status,amountPaid:Number(assignment.rows[0].amount_paid)});
    if (notes !== undefined) sheetRow.notes = notes;
    await enqueueJob(client,sheetRow);
    const result = await client.query(
      `update jobs set status = coalesce($2, status), notes = coalesce($3, notes),
       website_overrides = website_overrides || $4::jsonb, updated_at = clock_timestamp()
       where id = $1 and date between (now() at time zone 'America/Chicago')::date - 7 and (now() at time zone 'America/Chicago')::date + 7 returning *`,
      [req.params.id, status, notes, JSON.stringify({ ...(status !== undefined ? { status: true } : {}), ...(notes !== undefined ? { notes: true } : {}) })],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Job is outside the employee schedule window." });
    await audit(req.authUser.id, "employee_job_update", "job", req.params.id, { status, notesChanged: notes !== undefined },client);
    await client.query("commit");void drainJobs();
    res.json({ ...toJob(result.rows[0]), tipAmount: 0, paymentMethod: undefined });
  } catch (error) {
    next(error);
  } finally {await client.query("rollback").catch(()=>{});client.release()}
});

app.post("/api/employee/earnings", requireDatabase, allowEmployeeOrOwner, async (req, res, next) => {
  const client=await pool.connect();
  try {
    const subject = await employeeSubject(req);
    const {
      jobId, gasCost = 0, tipAmount = 0, contractSubmissionId = null, hasUpsell = false,
      upsellDescription = "", upsellOutcome = "", upsellQuotedAmount = 0, upsellNotes = "",
    } = req.body;
    let reimbursement;
    try { reimbursement = validateReimbursementItems(req.body.reimbursementItems ?? (Number(gasCost) > 0 ? [{ name: "Gas", cost: gasCost }] : [])); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    // Preserve the old aggregate and payroll source key so existing gas payouts stay deduplicated.
    const gas = req.body.reimbursementItems !== undefined ? reimbursement.amount : Number(gasCost);
    if (!Number.isFinite(gas) || gas < 0 || gas > 999999.99 || Math.abs(gas * 100 - Math.round(gas * 100)) > 0.000001) return res.status(400).json({ error: "Enter a valid reimbursement total with at most two decimal places." });
    const tip = Number(tipAmount);
    const quote = Number(upsellQuotedAmount);
    const validOutcomes = ["accepted", "declined", "follow-up"];
    if (!jobId || !Number.isFinite(tip) || tip < 0) return res.status(400).json({ error: "Enter a valid customer tip." });
    if (hasUpsell && (typeof upsellDescription !== "string" || !upsellDescription.trim() || !validOutcomes.includes(upsellOutcome) || !Number.isFinite(quote) || quote < 0)) {
      return res.status(400).json({ error: "Enter the service offered, customer result, and a valid quoted price." });
    }
    if (hasUpsell && upsellOutcome === "accepted" && quote <= 0) return res.status(400).json({ error: "An accepted upsell must have a price greater than zero." });
    if (String(upsellDescription).length > 500 || String(upsellNotes).length > 2000) return res.status(400).json({ error: "The upsell details are too long." });
    await client.query("begin");
    const assignment = await client.query(`select j.status from jobs j join job_assignments ja on j.id=ja.job_id
    where j.id=$1 and ja.employee_id=$2 and not j.retained_for_payroll
    for update of j,ja`, [jobId, subject.id]);
    if(assignment.rows[0]?.status==="canceled")return res.status(409).json({error:"This job was canceled. Refresh your schedule."});
    if (!assignment.rows[0]) return res.status(403).json({ error: "This job is not assigned to this employee." });
    const existing = await client.query("select status from earning_submissions where job_id = $1 and employee_id = $2", [jobId, subject.id]);
    if (["approved", "paid"].includes(existing.rows[0]?.status)) return res.status(409).json({ error: "A finalized earnings record cannot be changed." });
    if (contractSubmissionId) {
      const contract = await client.query("select 1 from contract_submissions where id = $1 and employee_id = $2 and job_id = $3 and status <> 'rejected'", [contractSubmissionId, subject.id, jobId]);
      if (!contract.rows[0]) return res.status(400).json({ error: "The contract submission was not found." });
    }
    const result = await client.query(
      `insert into earning_submissions (
         job_id, employee_id, tip_amount, upsell_amount, contract_submission_id,
         upsell_description, upsell_outcome, upsell_quoted_amount, upsell_notes, gas_cost, reimbursement_items, status, owner_note
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', '')
       on conflict (job_id, employee_id) do update set tip_amount = excluded.tip_amount, gas_cost = excluded.gas_cost,
         contract_submission_id = excluded.contract_submission_id,
         upsell_amount = excluded.upsell_amount, upsell_description = excluded.upsell_description,
         upsell_outcome = excluded.upsell_outcome, upsell_quoted_amount = excluded.upsell_quoted_amount,
         upsell_notes = excluded.upsell_notes,
         reimbursement_items = excluded.reimbursement_items,
         status = 'pending', owner_note = '', reviewed_by = null, reviewed_at = null, updated_at = now()
       returning id`,
      [
        jobId, subject.id, tip, hasUpsell && upsellOutcome === "accepted" ? quote : 0, contractSubmissionId,
        hasUpsell ? upsellDescription.trim() : "", hasUpsell ? upsellOutcome : "",
        hasUpsell ? quote : 0, hasUpsell ? String(upsellNotes).trim() : "", gas, JSON.stringify(reimbursement.items),
      ],
    );
    const notes=typeof req.body.notes==="string"? req.body.notes : undefined;
    await completeJobAfterEarnings({ db: client, jobId,notes });
    const full = await client.query(`${earningSelect} where es.id = $1`, [result.rows[0].id]);
    await audit(req.authUser.id, "submit_earnings", "earning", result.rows[0].id, { jobId, tip, gasCost: gas, hasUpsell, upsellOutcome, upsellQuotedAmount: hasUpsell ? quote : 0, jobMarkedCompleted: true },client);
    await client.query("commit");void drainJobs();
    void sendPushToRole("owner", { title: "Earnings need approval", body: `${subject.name} submitted earnings${hasUpsell ? " with an upsell" : ""}.`, tag: `earning-${result.rows[0].id}` }).catch(console.error);
    res.status(201).json({...toEarning(full.rows[0]),syncPending:true});
  } catch (error) {
    next(error);
  } finally {await client.query("rollback").catch(()=>{});client.release()}
});

app.post("/api/employee/upsells", requireDatabase, allowEmployeeOrOwner, async (req, res, next) => {
  try {
    const subject = await employeeSubject(req);
    const { jobId, description, outcome, quotedAmount, notes = "" } = req.body;
    const quote = Number(quotedAmount);
    const validOutcomes = ["accepted", "declined", "follow-up"];
    if (!jobId || typeof description !== "string" || !description.trim() || !validOutcomes.includes(outcome) || !Number.isFinite(quote) || quote < 0) {
      return res.status(400).json({ error: "Enter the service offered, customer result, and a valid quoted amount." });
    }
    if (outcome === "accepted" && quote <= 0) return res.status(400).json({ error: "An accepted upsell must have a price greater than zero." });
    if (description.length > 500 || String(notes).length > 2000) return res.status(400).json({ error: "The upsell details are too long." });
    const assignment = await pool.query("select 1 from job_assignments where job_id = $1 and employee_id = $2", [jobId, subject.id]);
    if (!assignment.rows[0]) return res.status(403).json({ error: "This job is not assigned to this employee." });
    const existing = await pool.query("select status from earning_submissions where job_id = $1 and employee_id = $2", [jobId, subject.id]);
    if (["approved", "paid"].includes(existing.rows[0]?.status)) return res.status(409).json({ error: "A finalized earnings record cannot be changed." });
    const result = await pool.query(
      `insert into earning_submissions (
         job_id, employee_id, upsell_amount, upsell_description, upsell_outcome,
         upsell_quoted_amount, upsell_notes, status, owner_note
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, '')
       on conflict (job_id, employee_id) do update set
         upsell_amount = excluded.upsell_amount, upsell_description = excluded.upsell_description,
         upsell_outcome = excluded.upsell_outcome, upsell_quoted_amount = excluded.upsell_quoted_amount,
         upsell_notes = excluded.upsell_notes, status = excluded.status, owner_note = '',
         reviewed_by = null, reviewed_at = null, updated_at = now()
       returning id`,
      [jobId, subject.id, outcome === "accepted" ? quote : 0, description.trim(), outcome, quote, String(notes).trim(), outcome === "accepted" ? "pending" : "draft"],
    );
    const full = await pool.query(`${earningSelect} where es.id = $1`, [result.rows[0].id]);
    await audit(req.authUser.id, "record_upsell", "earning", result.rows[0].id, { jobId, description: description.trim(), outcome, quotedAmount: quote });
    res.status(201).json(toEarning(full.rows[0]));
  } catch (error) {
    next(error);
  }
});

app.post("/api/employee/contracts", requireDatabase, allowEmployeeOrOwner, async (req, res, next) => {
  try {
    const subject = await employeeSubject(req);
    const {
      customerName, customerPhone = "", customerEmail = "", serviceAddress,
      serviceDescription, frequency, relatedJob = "", price, notes = "", agreementText,
      signerName, signatureData, electronicConsent, jobId = null,
    } = req.body;
    const numericPrice = Number(price);
    const requiredText = [customerName, serviceAddress, serviceDescription, frequency, signerName, agreementText];
    if (requiredText.some((value) => typeof value !== "string" || !value.trim()) || !Number.isFinite(numericPrice) || numericPrice < 0) {
      return res.status(400).json({ error: "Complete the customer, service, frequency, price, and signature details." });
    }
    if (customerEmail && (typeof customerEmail !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail.trim()))) {
      return res.status(400).json({ error: "Enter a valid customer email address or leave it blank." });
    }
    if (agreementText.length > 12_000 || notes.length > 5_000 || signatureData?.length > 750_000) {
      return res.status(400).json({ error: "The contract submission is too large." });
    }
    if (electronicConsent !== true || typeof signatureData !== "string" || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(signatureData)) {
      return res.status(400).json({ error: "The homeowner must consent and provide an electronic signature." });
    }
    if (jobId) {
      const assignment = await pool.query("select 1 from job_assignments where job_id = $1 and employee_id = $2", [jobId, subject.id]);
      if (!assignment.rows[0] && req.authUser.role !== "owner") return res.status(403).json({ error: "The related job is not assigned to you." });
    }
    const result = await pool.query(
      `insert into contract_submissions (
         employee_id, job_id, customer_name, customer_phone, customer_email, service_address,
         service_description, frequency, related_job, price, notes, agreement_text, signer_name,
         signature_data, electronic_consent, signed_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, true, now()) returning *`,
      [
        subject.id, jobId || null, customerName.trim(), String(customerPhone).trim(), String(customerEmail).trim(),
        serviceAddress.trim(), serviceDescription.trim(), frequency.trim(), relatedJob.trim(), numericPrice,
        String(notes).trim(), agreementText.trim(), signerName.trim(), signatureData,
      ],
    );
    if (jobId) {
      await pool.query(
        `insert into earning_submissions (job_id, employee_id, contract_submission_id, status)
         values ($1, $2, $3, 'pending')
         on conflict (job_id, employee_id) do update set contract_submission_id = excluded.contract_submission_id,
           status = 'pending', owner_note = '', reviewed_by = null, reviewed_at = null, updated_at = now()`,
        [jobId, subject.id, result.rows[0].id],
      );
    }
    await audit(req.authUser.id, "submit_signed_contract", "contract", result.rows[0].id, {
      customerName: customerName.trim(), frequency: frequency.trim(), relatedJob: relatedJob.trim(), price: numericPrice,
    });
    void sendPushToRole("owner", { title: "New signed contract", body: `${subject.name} submitted ${customerName.trim()}'s signed agreement.`, tag: `contract-${result.rows[0].id}` }).catch(console.error);
    res.status(201).json(toContract({ ...result.rows[0], employee_name: subject.name }));
  } catch (error) {
    next(error);
  }
});

app.delete("/api/owner/team-accounts/:id", requireDatabase, requireOwner, async (req, res, next) => {
  if (req.body?.confirmation !== "DELETE") return res.status(400).json({ error: "Type DELETE to confirm account deletion." });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) return res.status(400).json({ error: "Invalid account ID." });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const deletedIdentity = `deleted:${req.params.id}`;
    const result = await client.query(
      `update user_accounts set google_sub = $2, email = $3, name = 'Deleted account', picture_url = '', phone = '',
         profile_overrides = '{}'::jsonb, active = false, updated_at = now()
       where id = $1 and role in ('employee', 'salesman') and google_sub not like 'deleted:%' returning id, role`,
      [req.params.id, deletedIdentity, `${deletedIdentity}@invalid.local`],
    );
    if (!result.rows[0]) { await client.query("rollback"); return res.status(404).json({ error: "Team account was not found." }); }
    await client.query("delete from auth_sessions where user_id = $1", [req.params.id]);
    await client.query("delete from push_subscriptions where user_id = $1", [req.params.id]);
    await client.query("insert into activity_log (actor_id, action, entity_type, entity_id, details) values ($1, $2, $3, $4, $5::jsonb)", [req.authUser.id, "delete_team_account", "account", req.params.id, JSON.stringify({ role: result.rows[0].role })]);
    await client.query("commit");
    res.json({ deleted: true });
  } catch (error) { await client.query("rollback"); next(error); }
  finally { client.release(); }
});

app.get("/api/owner/operations", requireDatabase, requireOwner, async (_req, res, next) => {
  try {
    const [employees, assignments, earnings, contracts, payouts] = await Promise.all([
      pool.query("select * from user_accounts where role = 'employee' and google_sub not like 'deleted:%' order by active desc, name asc"),
      pool.query(`select ja.*, ua.name as employee_name from job_assignments ja join user_accounts ua on ua.id = ja.employee_id order by assigned_at desc`),
      pool.query(`${earningSelect} order by es.created_at desc`),
      pool.query(`select cs.*, ua.name as employee_name from contract_submissions cs join user_accounts ua on ua.id = cs.employee_id order by cs.created_at desc`),
      pool.query(`select payouts.*, ua.name as employee_name from payouts join user_accounts ua on ua.id = payouts.employee_id order by paid_at desc`),
    ]);
    res.json({
      employees: employees.rows.map(toEmployeeProfile),
      assignments: assignments.rows.map(toAssignment),
      earnings: earnings.rows.map(toEarning),
      reimbursements: await loadReimbursements(pool),
      contracts: contracts.rows.map(toContract),
      payouts: payouts.rows.map((row) => ({ id: row.id, employeeId: row.employee_id, employeeName: row.employee_name, amount: Number(row.amount), paidAt: row.paid_at?.toISOString?.() ?? row.paid_at, earningIds: row.earning_ids ?? [] })),
    });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/owner/employees/:id", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const fields = ["active", "pressureWashingCommissionPct", "windowWashingCommissionPct", "upsellCommissionPct", "contractBonusPct", "tipSharePct"];
    if (!fields.some((field) => Object.hasOwn(req.body, field))) return res.status(400).json({ error: "No employee settings were provided." });
    const upsell = req.body.upsellCommissionPct;
    if (upsell !== undefined && (!Number.isFinite(upsell) || upsell < 0 || upsell > 1 || Math.abs(upsell * 10000 - Math.round(upsell * 10000)) > 1e-6)) {
      return res.status(400).json({ error: "Enter an upsell rate from 0% to 100% with up to two decimal places." });
    }
    for (const field of fields.slice(1)) {
      if (Object.hasOwn(req.body, field) && (!Number.isFinite(Number(req.body[field])) || Number(req.body[field]) < 0 || Number(req.body[field]) > 1)) {
        return res.status(400).json({ error: "Commission percentages must be between 0% and 100%." });
      }
    }
    const result = await pool.query(
      `update user_accounts set active = coalesce($2, active),
       pressure_washing_commission_pct = coalesce($3, pressure_washing_commission_pct),
       window_washing_commission_pct = coalesce($4, window_washing_commission_pct),
       upsell_commission_pct = coalesce($5, upsell_commission_pct), contract_bonus_pct = coalesce($6, contract_bonus_pct),
       tip_share_pct = coalesce($7, tip_share_pct), updated_at = now()
       where id = $1 and role = 'employee' and google_sub not like 'deleted:%' returning *`,
      [req.params.id, req.body.active, req.body.pressureWashingCommissionPct, req.body.windowWashingCommissionPct, upsell, req.body.contractBonusPct, req.body.tipSharePct],
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Employee was not found." });
    await refreshServiceCommissionRates(pool, { employeeId: req.params.id });
    if (req.body.active === false) await pool.query("delete from auth_sessions where user_id = $1", [req.params.id]);
    await audit(req.authUser.id, "update_employee", "employee", req.params.id, req.body);
    res.json(toEmployeeProfile(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

app.post("/api/owner/assignments", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const { jobId, employeeId } = req.body;
    const employee = await pool.query("select * from user_accounts where id = $1 and role = 'employee' and active = true", [employeeId]);
    const job = await pool.query("select * from jobs where id = $1", [jobId]);
    if (!employee.rows[0] || !job.rows[0]) return res.status(400).json({ error: "Choose an active employee and valid job." });
    const profile = employee.rows[0];
    const serviceCommissionPct = commissionRateForService(job.rows[0].service_type, profile);
    const result = await pool.query(
      `insert into job_assignments (job_id, employee_id, assigned_by, original_job_price, base_commission_pct, upsell_commission_pct, contract_bonus_pct, tip_share_pct, commission_rate_source)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'service')
       on conflict (job_id) do update set employee_id = excluded.employee_id, assigned_by = excluded.assigned_by,
         original_job_price = excluded.original_job_price, base_commission_pct = excluded.base_commission_pct,
         upsell_commission_pct = excluded.upsell_commission_pct, contract_bonus_pct = excluded.contract_bonus_pct,
          tip_share_pct = excluded.tip_share_pct, commission_rate_source = 'service', assigned_at = now()
       where not exists (select 1 from earning_submissions es where es.job_id=job_assignments.job_id)
         and not exists (select 1 from payroll_run_lines prl where prl.job_id=job_assignments.job_id)
       returning *`,
      [jobId, employeeId, req.authUser.id, job.rows[0].price, serviceCommissionPct, profile.upsell_commission_pct, profile.contract_bonus_pct, profile.tip_share_pct],
    );
    if (!result.rows.length) return res.status(409).json({error:"This assignment already has earnings or payroll records."});
    await audit(req.authUser.id, "assign_job", "job", jobId, { employeeId, upsellCommissionPct: Number(profile.upsell_commission_pct) });
    void sendPushToUsers([employeeId], { title: "New job assigned", body: `${job.rows[0].date} at ${job.rows[0].time} · ${job.rows[0].address}`, tag: `assignment-${jobId}` }).catch(console.error);
    res.status(201).json(toAssignment({ ...result.rows[0], employee_name: profile.name }));
  } catch (error) {
    next(error);
  }
});

app.patch("/api/owner/assignments/:jobId/commission", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const pct = req.body?.baseCommissionPct;
    if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 1 || Math.abs(Math.round(pct * 10000) - pct * 10000) > 0.000001) {
      return res.status(400).json({ error: "Enter a commission between 0% and 100%, with at most two decimal places." });
    }
    const result = await pool.query(
      `update job_assignments ja set base_commission_pct = $2, commission_rate_source = 'manual'
       where ja.job_id = $1
         and not exists (
           select 1 from earning_submissions es
           where es.job_id = ja.job_id and es.status in ('approved', 'paid')
         )
         and not exists (
           select 1 from payroll_run_lines prl where prl.job_id = ja.job_id
         )
       returning ja.*, (select name from user_accounts where id = ja.employee_id) as employee_name`,
      [req.params.jobId, pct],
    );
    if (!result.rows[0]) {
      const exists = await pool.query("select 1 from job_assignments where job_id = $1", [req.params.jobId]);
      return res.status(exists.rows[0] ? 409 : 404).json({ error: exists.rows[0] ? "This job's earnings are approved or in payroll and its commission can no longer change." : "This job is not assigned to an employee." });
    }
    await audit(req.authUser.id, "update_job_commission", "job", req.params.jobId, { baseCommissionPct: pct });
    res.json(toAssignment(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

app.delete("/api/owner/assignments/:jobId", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const approved = await pool.query("select 1 from earning_submissions where job_id = $1 and status in ('approved', 'paid')", [req.params.jobId]);
    if (approved.rows[0]) return res.status(409).json({ error: "A paid or approved earning record prevents reassignment." });
    await pool.query("delete from earning_submissions where job_id = $1", [req.params.jobId]);
    const result = await pool.query("delete from job_assignments where job_id = $1 returning job_id", [req.params.jobId]);
    await audit(req.authUser.id, "unassign_job", "job", req.params.jobId);
    res.json({ deleted: Boolean(result.rows[0]) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/owner/earnings/:id/review", requireDatabase, requireOwner, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { decision, ownerNote = "" } = req.body;
    if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: "Choose approved or rejected." });
    await client.query("begin");
    const submission = await client.query("select job_id from earning_submissions where id=$1", [req.params.id]);
    if (!submission.rows[0]) return res.status(404).json({ error: "Earnings submission was not found." });
    await client.query("select id from jobs where id=$1 for update", [submission.rows[0].job_id]);
    const current = await client.query(`${earningSelect} where es.id = $1 for update of es, ja`, [req.params.id]);
    if (!current.rows[0]) return res.status(404).json({ error: "Earnings submission was not found." });
    if (current.rows[0].status === "paid") return res.status(409).json({ error: "Paid earnings cannot be reviewed again." });
    if (current.rows[0].status === "approved") return res.status(409).json({ error: "Approved earnings are locked. Use a payroll correction." });
    if (decision === "approved") {
      if (current.rows[0].job_status === "canceled") return res.status(409).json({ error: "Canceled jobs cannot have earnings approved." });
      if (current.rows[0].job_status !== "completed" && !current.rows[0].job_is_due) return res.status(409).json({ error: "Future jobs must be completed before approving their earnings." });
      if (current.rows[0].contract_submission_id && current.rows[0].contract_status !== "approved") return res.status(409).json({ error: "Approve the related contract before approving its bonus." });
      const latestJob = await client.query("select price,amount_paid from jobs where id = $1 for update", [current.rows[0].job_id]);
      const finalPrice = priceAfterUpsell(latestJob.rows[0].price, current.rows[0].applied_upsell_amount, current.rows[0].upsell_amount);
      const tipAmount = Number(current.rows[0].tip_amount);
      const paid=Number(latestJob.rows[0].amount_paid);
      const payment=paymentState(finalPrice,paid);
      await enqueueJob(client,{
        jobId: current.rows[0].job_id,
        status: "completed",
        price: finalPrice,
        tipAmount,
        paymentStatus:payment,amountPaid:paid,
      });
      await client.query("update earning_submissions set applied_upsell_amount = upsell_amount where id = $1", [req.params.id]);
      await client.query(
        `update jobs set status = 'completed', price = $2, tip_amount = $3,
         payment_status = $5,
         website_overrides = website_overrides || $4::jsonb, updated_at = clock_timestamp()
         where id = $1`,
        [current.rows[0].job_id, finalPrice, tipAmount, JSON.stringify({ status: true, price: true, tipAmount: true, paymentStatus: true }) ,payment],
      );
    }
    await client.query(
      "update earning_submissions set status = $2, owner_note = $3, reviewed_by = $4, reviewed_at = now(), updated_at = now() where id = $1",
      [req.params.id, decision, ownerNote, req.authUser.id],
    );
    await client.query("commit");
    void drainJobs();
    await audit(req.authUser.id, `earning_${decision}`, "earning", req.params.id, { ownerNote });
    const result = await client.query(`${earningSelect} where es.id = $1`, [req.params.id]);
    void sendPushToUsers([current.rows[0].employee_id], { title: `Earnings ${decision}`, body: ownerNote || `Your earnings submission was ${decision}.`, tag: `earning-review-${req.params.id}` }).catch(console.error);
    res.json(toEarning(result.rows[0]));
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    await client.query("rollback").catch(() => undefined);
    client.release();
  }
});

function servicePlanFromContractFrequency(value) {
  const text = String(value || "").toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (/\b(monthly|every month|one month|1 month)\b/.test(text)) return { type: "monthly", months: 1 };
  if (/\b(quarterly|seasonal|seasonally|three months?|3 months?)\b/.test(text)) return { type: "3-month", months: 3 };
  if (/\b(four months?|4 months?)\b/.test(text)) return { type: "4-month", months: 4 };
  if (/\b(biannual|bi annual|semiannual|semi annual|six months?|6 months?)\b/.test(text)) return { type: "6-month", months: 6 };
  if (/\b(yearly|annual|annually|one year|1 year|twelve months?|12 months?)\b/.test(text)) return { type: "yearly", months: 12 };
  return null;
}

app.post("/api/owner/contracts/:id/review", requireDatabase, requireOwner, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { decision, ownerNote = "" } = req.body;
    if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: "Choose approved or rejected." });
    await client.query("begin");
    const current = await client.query("select * from contract_submissions where id = $1 for update", [req.params.id]);
    if (!current.rows[0]) { await client.query("rollback"); return res.status(404).json({ error: "Contract was not found." }); }
    if (decision === "approved") {
      let customer = await client.query("select * from customers where lower(name) = lower($1) order by created_at asc limit 1", [current.rows[0].customer_name]);
      if (!customer.rows[0]) {
        const customerId = `contract-customer-${randomUUID()}`;
        customer = await client.query("insert into customers (id, name) values ($1, $2) returning *", [customerId, current.rows[0].customer_name]);
      }
      const planFrequency = servicePlanFromContractFrequency(current.rows[0].frequency);
      if (planFrequency) {
        const renewal = new Date();
        renewal.setMonth(renewal.getMonth() + planFrequency.months);
        const planId = `employee-contract-${current.rows[0].id}`;
        await client.query(
          `insert into service_plans (id, type, customer_id, renewal_date, price, payment_status, notes)
           values ($1, $2, $3, $4, $5, 'unpaid', $6)
           on conflict (id) do update set type = excluded.type, customer_id = excluded.customer_id,
             renewal_date = excluded.renewal_date, price = excluded.price, notes = excluded.notes, updated_at = now()`,
          [planId, planFrequency.type, customer.rows[0].id, renewal.toISOString().slice(0, 10), current.rows[0].price, current.rows[0].notes],
        );
      }
    }
    const updated = await client.query(
      `update contract_submissions set status = $2, owner_note = $3, reviewed_by = $4,
       reviewed_at = now(), updated_at = now() where id = $1 returning *`,
      [req.params.id, decision, ownerNote, req.authUser.id],
    );
    await client.query("commit");
    await audit(req.authUser.id, `contract_${decision}`, "contract", req.params.id, { ownerNote });
    const employee = await pool.query("select name from user_accounts where id = $1", [updated.rows[0].employee_id]);
    void sendPushToUsers([updated.rows[0].employee_id], { title: `Contract ${decision}`, body: ownerNote || `${updated.rows[0].customer_name}'s contract was ${decision}.`, tag: `contract-review-${req.params.id}` }).catch(console.error);
    res.json(toContract({ ...updated.rows[0], employee_name: employee.rows[0]?.name }));
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});

app.post("/api/owner/payouts", requireDatabase, requireOwner, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const earningIds = [...new Set(Array.isArray(req.body.earningIds) ? req.body.earningIds : [])];
    const reimbursementIds = [...new Set(Array.isArray(req.body.reimbursementIds) ? req.body.reimbursementIds : [])];
    if (!earningIds.length && !reimbursementIds.length) return res.status(400).json({ error: "Select approved earnings or reimbursements to pay." });
    if ([...earningIds,...reimbursementIds].some(id => typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id))) return res.status(400).json({ error: "Invalid payment selection." });
    await client.query("begin");
    await client.query("select id from jobs where id in (select job_id from earning_submissions where id=any($1::uuid[])) order by id for update", [earningIds]);
    await client.query("select id from earning_submissions where id=any($1::uuid[]) order by id for update", [earningIds]);
    const requests = await client.query("select rr.*,ua.name as employee_name from reimbursement_requests rr join user_accounts ua on ua.id=rr.employee_id where rr.id=any($1::uuid[]) order by rr.id for update of rr", [reimbursementIds]);
    if (requests.rows.length !== reimbursementIds.length || requests.rows.some(row => row.status !== 'approved')) return res.status(400).json({ error: "Every reimbursement must be approved and unpaid." });
    const requestLinked = await client.query("select 1 from payroll_run_lines where reimbursement_request_id=any($1::uuid[]) limit 1", [reimbursementIds]);
    if (requestLinked.rows[0]) return res.status(409).json({ error: "These reimbursements are included in weekly payroll. Record payment from Team & Pay." });
    const payrollLinked = await client.query("select 1 from payroll_run_lines where earning_submission_id = any($1::uuid[]) limit 1", [earningIds]);
    if (payrollLinked.rows[0]) return res.status(409).json({ error: "These earnings are already included in weekly payroll. Record payment from the Payroll tab." });
    const rows = await client.query(`${earningSelect} where es.id = any($1::uuid[]) and es.status = 'approved'`, [earningIds]);
    if (rows.rows.length !== earningIds.length) return res.status(400).json({ error: "Every selected earning must be approved and unpaid." });
    const employeeIds = new Set([...rows.rows,...requests.rows].map((row) => row.employee_id));
    if (employeeIds.size !== 1) return res.status(400).json({ error: "Create one payout per employee." });
    const amount = Math.round((rows.rows.reduce((sum, row) => sum + earningAmounts(row).totalEarnings, 0) + requests.rows.reduce((sum,row) => sum + Number(row.amount),0)) * 100) / 100;
    const recipient = rows.rows[0] ?? requests.rows[0];
    const payout = await client.query(
      "insert into payouts (employee_id, amount, earning_ids, paid_by, reimbursement_ids) values ($1, $2, $3, $4, $5) returning *",
      [recipient.employee_id, amount, earningIds, req.authUser.id,reimbursementIds],
    );
    await client.query("update earning_submissions set status = 'paid', paid_at = now(), updated_at = now() where id = any($1::uuid[])", [earningIds]);
    await client.query("update reimbursement_requests set status='paid',paid_at=now() where id=any($1::uuid[])", [reimbursementIds]);
    await client.query("commit");
    await audit(req.authUser.id, "create_payout", "payout", payout.rows[0].id, { earningIds, amount });
    res.status(201).json({ id: payout.rows[0].id, employeeId: payout.rows[0].employee_id, employeeName: recipient.employee_name, amount, paidAt: payout.rows[0].paid_at.toISOString(), earningIds });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    await client.query("rollback").catch(() => undefined);
    client.release();
  }
});

function validatePayrollDates(periodStart, periodEnd, payday) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(periodStart || "") || !/^\d{4}-\d{2}-\d{2}$/.test(periodEnd || "") || !/^\d{4}-\d{2}-\d{2}$/.test(payday || "")) return "Valid payroll dates are required.";
  const start = new Date(`${periodStart}T12:00:00Z`);
  const end = new Date(`${periodEnd}T12:00:00Z`);
  if (start.getUTCDay() !== 1 || end.getUTCDay() !== 0 || Math.round((end - start) / 86400000) !== 6) return "Payroll periods must run Monday through Sunday.";
  const pay = new Date(`${payday}T12:00:00Z`);
  if (pay.getUTCDay() !== 2 || Math.round((pay - end) / 86400000) !== 2) return "Payday must be the Tuesday after the pay period.";
  return "";
}

app.get("/api/owner/payroll", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const requestedStart = String(req.query.periodStart || "");
    const businessDateParts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
    const businessDate = Object.fromEntries(businessDateParts.map((part) => [part.type, part.value]));
    const todayIso = `${businessDate.year}-${businessDate.month}-${businessDate.day}`;
    const today = new Date(`${/^\d{4}-\d{2}-\d{2}$/.test(requestedStart) ? requestedStart : todayIso}T12:00:00Z`);
    const day = today.getUTCDay();
    const start = new Date(today); start.setUTCDate(today.getUTCDate() - ((day + 6) % 7));
    const end = new Date(start); end.setUTCDate(start.getUTCDate() + 6);
    const payday = new Date(end); payday.setUTCDate(end.getUTCDate() + 2);
    const periodStart = start.toISOString().slice(0, 10), periodEnd = end.toISOString().slice(0, 10);
    const [runs, eligible] = await Promise.all([loadPayrollRuns(pool), eligiblePayrollLines(pool, periodEnd)]);
    res.json({ runs, preview: { periodStart, periodEnd, payday: payday.toISOString().slice(0, 10), eligibleLines: eligible.lines, missingApprovals: eligible.missingApprovals } });
  } catch (error) { next(error); }
});

app.post("/api/owner/payroll", requireDatabase, requireOwner, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { periodStart, periodEnd, payday } = req.body;
    const dateError = validatePayrollDates(periodStart, periodEnd, payday);
    if (dateError) return res.status(400).json({ error: dateError });
    await client.query("begin");
    const existing = await client.query("select id from payroll_runs where period_start = $1 and period_end = $2", [periodStart, periodEnd]);
    if (existing.rows[0]) { await client.query("rollback"); return res.status(409).json({ error: "A payroll run already exists for this period." }); }
    await client.query(`select id from jobs where date <= $1 and status='completed' and
      (exists(select 1 from sales_credits where job_id=jobs.id and status='approved') or
       exists(select 1 from earning_submissions where job_id=jobs.id and status='approved')) order by id for update`, [periodEnd]);
    await client.query("select id from reimbursement_requests where status='approved' and expense_date <= $1 order by id for update", [periodEnd]);
    const eligible = await eligiblePayrollLines(client, periodEnd);
    if (!eligible.lines.length && req.body.allowEmpty !== true) { await client.query("rollback"); return res.status(400).json({ error: "No unpaid completed-job earnings are available for this period." }); }
    const run = await client.query("insert into payroll_runs (period_start, period_end, payday, created_by) values ($1, $2, $3, $4) returning id", [periodStart, periodEnd, payday, req.authUser.id]);
    for (const line of eligible.lines) {
      await client.query(
        `insert into payroll_run_lines (payroll_run_id, employee_id, job_id, earning_submission_id, source_key, line_type, description, customer_name, work_date, amount, sales_credit_id, reimbursement_request_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [run.rows[0].id, line.employeeId, line.jobId, line.earningSubmissionId, line.sourceKey, line.lineType, line.description, line.customerName, line.workDate, line.amount, line.salesCreditId ?? null, line.reimbursementRequestId ?? null],
      );
    }
    await client.query("commit");
    await audit(req.authUser.id, "create_payroll", "payroll", run.rows[0].id, { periodStart, periodEnd, payday, lineCount: eligible.lines.length });
    const runs = await loadPayrollRuns(pool);
    res.status(201).json(runs.find((item) => item.id === run.rows[0].id));
  } catch (error) { await client.query("rollback").catch(() => undefined); next(error); } finally { client.release(); }
});

app.post("/api/owner/payroll/:id/adjustments", requireDatabase, requireOwner, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { employeeId, adjustmentType, category, description, amount } = req.body;
    const value = Number(amount);
    if (!employeeId || !["addition", "deduction"].includes(adjustmentType) || !["bonus", "reimbursement", "deduction", "correction", "other"].includes(category) || !description?.trim() || !Number.isFinite(value) || value <= 0) return res.status(400).json({ error: "Employee, adjustment details, and a positive amount are required." });
    await client.query("begin");
    const run = await client.query("select status from payroll_runs where id = $1 for update", [req.params.id]);
    if (!run.rows[0]) return res.status(404).json({ error: "Payroll run not found." });
    if (run.rows[0].status !== "draft") return res.status(409).json({ error: "Finalized payroll runs are locked." });
    const employee = await client.query("select 1 from user_accounts where id = $1 and role in ('employee', 'salesman')", [employeeId]);
    if (!employee.rows[0]) return res.status(400).json({ error: "Employee not found." });
    const result = await client.query(
      "insert into payroll_adjustments (payroll_run_id, employee_id, adjustment_type, category, description, amount, created_by) values ($1,$2,$3,$4,$5,$6,$7) returning id",
      [req.params.id, employeeId, adjustmentType, category, description.trim(), value, req.authUser.id],
    );
    await client.query("commit");
    await audit(req.authUser.id, "add_payroll_adjustment", "payroll", req.params.id, { adjustmentId: result.rows[0].id, employeeId, adjustmentType, category, amount: value });
    const runs = await loadPayrollRuns(pool); res.status(201).json(runs.find((item) => item.id === req.params.id));
  } catch (error) { next(error); } finally { await client.query("rollback").catch(() => undefined); client.release(); }
});

app.delete("/api/owner/payroll/:runId/adjustments/:adjustmentId", requireDatabase, requireOwner, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const run = await client.query("select status from payroll_runs where id = $1 for update", [req.params.runId]);
    if (!run.rows[0]) return res.status(404).json({ error: "Payroll run not found." });
    if (run.rows[0].status !== "draft") return res.status(409).json({ error: "Finalized payroll runs are locked." });
    const result = await client.query("delete from payroll_adjustments where id = $1 and payroll_run_id = $2 returning id", [req.params.adjustmentId, req.params.runId]);
    if (!result.rows[0]) return res.status(404).json({ error: "Adjustment not found." });
    await client.query("commit");
    await audit(req.authUser.id, "delete_payroll_adjustment", "payroll", req.params.runId, { adjustmentId: req.params.adjustmentId });
    const runs = await loadPayrollRuns(pool); res.json(runs.find((item) => item.id === req.params.runId));
  } catch (error) { next(error); } finally { await client.query("rollback").catch(() => undefined); client.release(); }
});

app.post("/api/owner/payroll/:id/finalize", requireDatabase, requireOwner, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select id from payroll_runs where id=$1 for update", [req.params.id]);
    const runs = await loadPayrollRuns(client); const run = runs.find((item) => item.id === req.params.id);
    if (!run) return res.status(404).json({ error: "Payroll run not found." });
    if (run.status !== "draft") return res.status(409).json({ error: "Only draft payroll can be finalized." });
    const employeeIds = new Set([...run.lines.map((line) => line.employeeId), ...run.adjustments.map((item) => item.employeeId)]);
    if (!employeeIds.size) return res.status(400).json({ error: "Payroll has no employee earnings." });
    for (const employeeId of employeeIds) {
      const totals = payrollTotals(run.lines.filter((line) => line.employeeId === employeeId), run.adjustments.filter((item) => item.employeeId === employeeId));
      if (totals.netPay < 0) return res.status(400).json({ error: "Deductions cannot make an employee payment negative." });
    }
    await client.query("update payroll_runs set status = 'finalized', finalized_by = $2, finalized_at = now(), updated_at = now() where id = $1", [req.params.id, req.authUser.id]);
    await client.query("commit");
    await audit(req.authUser.id, "finalize_payroll", "payroll", req.params.id, { netPay: run.netPay });
    void sendPushToUsers([...employeeIds], { title: "Weekly earnings statement ready", body: `Your statement for ${run.periodStart} through ${run.periodEnd} is ready.`, tag: `payroll-finalized-${req.params.id}` }).catch(console.error);
    const updated = await loadPayrollRuns(pool); res.json(updated.find((item) => item.id === req.params.id));
  } catch (error) { next(error); } finally { await client.query("rollback").catch(() => undefined); client.release(); }
});

app.post("/api/owner/payroll/:id/payments", requireDatabase, requireOwner, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { employeeId, paymentMethod, reference = "", note = "", paidAt } = req.body;
    if (!employeeId || !["bank", "check"].includes(paymentMethod) || !paidAt) return res.status(400).json({ error: "Employee, payment method, and paid date are required." });
    await client.query("begin");
    await client.query("select id from payroll_runs where id=$1 for update", [req.params.id]);
    const runs = await loadPayrollRuns(client); const run = runs.find((item) => item.id === req.params.id);
    if (!run) return res.status(404).json({ error: "Payroll run not found." });
    if (run.status !== "finalized") return res.status(409).json({ error: "Payroll must be finalized before recording payments." });
    if (run.payments.some((payment) => payment.employeeId === employeeId)) return res.status(409).json({ error: "Payment is already recorded for this employee." });
    const totals = payrollTotals(run.lines.filter((line) => line.employeeId === employeeId), run.adjustments.filter((item) => item.employeeId === employeeId));
    if (totals.netPay < 0 || (!run.lines.some((line) => line.employeeId === employeeId) && !run.adjustments.some((item) => item.employeeId === employeeId))) return res.status(400).json({ error: "Employee is not included in this payroll." });
    await client.query("insert into payroll_payments (payroll_run_id, employee_id, amount, payment_method, reference, note, paid_at, recorded_by) values ($1,$2,$3,$4,$5,$6,$7,$8)", [req.params.id, employeeId, totals.netPay, paymentMethod, String(reference).trim(), String(note).trim(), paidAt, req.authUser.id]);
    const earningIds = run.lines.filter((line) => line.employeeId === employeeId).map((line) => line.jobId).filter(Boolean);
    const reimbursementIds = run.lines.filter((line) => line.employeeId === employeeId && line.reimbursementRequestId).map((line) => line.reimbursementRequestId);
    if (reimbursementIds.length) await client.query("update reimbursement_requests set status='paid',paid_at=$2 where employee_id=$1 and id=any($3::uuid[]) and status='approved'", [employeeId,paidAt,reimbursementIds]);
    if (earningIds.length) await client.query("update earning_submissions set status = 'paid', paid_at = $2, updated_at = now() where employee_id = $1 and job_id = any($3::text[]) and status = 'approved'", [employeeId, paidAt, earningIds]);
    if (earningIds.length) {
      await client.query("update sales_credits set status = 'paid', paid_at = $2, updated_at = now() where salesman_id = $1 and job_id = any($3::text[]) and status = 'approved'", [employeeId, paidAt, earningIds]);
    }
    await client.query("insert into sales_notifications(user_id,title,detail) select id,'Payment recorded',$2 from user_accounts where id=$1 and role='salesman'", [employeeId, `$${totals.netPay.toFixed(2)} paid on ${paidAt}`]);
    const people = new Set([...run.lines.map((line) => line.employeeId), ...run.adjustments.map((item) => item.employeeId)]);
    const paymentCount = await client.query("select count(distinct employee_id)::int as count from payroll_payments where payroll_run_id = $1", [req.params.id]);
    if (paymentCount.rows[0].count >= people.size) await client.query("update payroll_runs set status = 'paid', updated_at = now() where id = $1", [req.params.id]);
    await client.query("commit");
    await audit(req.authUser.id, "record_payroll_payment", "payroll", req.params.id, { employeeId, amount: totals.netPay, paymentMethod });
    void sendPushToUsers([employeeId], { title: "Payment recorded", body: `$${totals.netPay.toFixed(2)} was recorded as paid on ${paidAt}.`, tag: `payroll-payment-${req.params.id}-${employeeId}` }).catch(console.error);
    const updated = await loadPayrollRuns(pool); res.status(201).json(updated.find((item) => item.id === req.params.id));
  } catch (error) { next(error); } finally { await client.query("rollback").catch(() => undefined); client.release(); }
});

function csvCell(value) { return `"${String(value ?? "").replaceAll('"', '""')}"`; }
app.get("/api/owner/payroll/:id/export.csv", requireDatabase, requireOwner, async (req, res, next) => {
  try {
    const runs = await loadPayrollRuns(pool); const run = runs.find((item) => item.id === req.params.id);
    if (!run) return res.status(404).json({ error: "Payroll run not found." });
    const rows = [["Employee", "Work date", "Type", "Description", "Customer", "Gross addition", "Deduction"]];
    run.lines.forEach((line) => rows.push([line.employeeName, line.workDate, line.lineType, line.description, line.customerName, line.amount.toFixed(2), ""]));
    run.adjustments.forEach((item) => rows.push([item.employeeName, "", item.category, item.description, "", item.adjustmentType === "addition" ? item.amount.toFixed(2) : "", item.adjustmentType === "deduction" ? item.amount.toFixed(2) : ""]));
    rows.push(["TOTAL", "", "", "", "", (run.grossEarnings + run.totalAdditions).toFixed(2), run.totalDeductions.toFixed(2)]);
    res.setHeader("Content-Type", "text/csv; charset=utf-8"); res.setHeader("Content-Disposition", `attachment; filename="payroll-${run.periodStart}.csv"`);
    res.send(rows.map((row) => row.map(csvCell).join(",")).join("\n"));
  } catch (error) { next(error); }
});

app.get("/api/employee/payroll", requireDatabase, allowEmployeeOrOwner, async (req, res, next) => {
  try {
    const subject = await employeeSubject(req, res);
    if (!subject) return;
    res.json({ statements: await loadPayrollRuns(pool, subject.id) });
  } catch (error) { next(error); }
});

installSalesRoutes(app, { pool, requireDatabase, requireOwner, runSheetAction, syncUrl, toJob, toCustomer, toLead, toSolicitation, audit, sendPushToRole, sendPushToUsers, refreshSheetsIfStale, loadPayrollRuns });
installReimbursementRoutes(app, { pool, requireDatabase, allowEmployeeOrOwner, requireOwner, employeeSubject, audit, sendPushToRole, sendPushToUsers });

app.use(express.static(distPath));
app.get(/.*/, (_req, res) => {
  res.sendFile(path.join(distPath, "index.html"));
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: "Server error", detail: error.message });
});

async function sendTuesdayContractorPayReminder(now = new Date()) {
  if (!pushEnabled || !pool) return;
  const dateParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const businessDate = Object.fromEntries(dateParts.map((part) => [part.type, part.value]));
  const todayIso = `${businessDate.year}-${businessDate.month}-${businessDate.day}`;
  if (new Date(`${todayIso}T12:00:00Z`).getUTCDay() !== 2) return;

  const period = previousWeeklyPayPeriod(todayIso);
  const notificationKey = `contractor-pay-tuesday|${todayIso}`;
  const owners = await pool.query(
    `select distinct ua.id from user_accounts ua
     join push_subscriptions ps on ps.user_id = ua.id
     where ua.role = 'owner' and ua.active = true
       and not exists (
         select 1 from scheduled_notification_deliveries snd
         where snd.notification_key = $1 and snd.user_id = ua.id
       )`,
    [notificationKey],
  );
  if (!owners.rows.length) return;

  const eligible = await eligiblePayrollLines(pool, period.periodEnd);
  if (!eligible.lines.length && !eligible.missingApprovals) return;
  const amount = eligible.lines.reduce((sum, line) => sum + Number(line.amount || 0), 0);
  const approvalNote = eligible.missingApprovals
    ? ` ${eligible.missingApprovals} submission${eligible.missingApprovals === 1 ? " is" : "s are"} still awaiting approval.`
    : "";
  const ownerIds = owners.rows.map((row) => row.id);
  await sendPushToUsers(ownerIds, {
    title: "Team pay is due today",
    body: `$${amount.toFixed(2)} is ready for the week of ${period.periodStart}–${period.periodEnd}.${approvalNote}`,
    tag: notificationKey,
  });
  await Promise.all(ownerIds.map((userId) => pool.query(
    `insert into scheduled_notification_deliveries (notification_key, user_id)
     values ($1, $2) on conflict do nothing`,
    [notificationKey, userId],
  )));
}

async function startServer() {
  await ensureMapSchema();
  await ensureSalesSchema(pool);
  await ensureReimbursementSchema(pool);
  await ensureWorkforce(pool);
  await refreshServiceCommissionRates(pool);
  void drainJobs();
  setInterval(drainJobs, 5000).unref();
  app.listen(port, "0.0.0.0", () => {
    console.log(`The Powerwashing Pros dashboard listening on ${port}`);
  });
  void sendTuesdayContractorPayReminder().catch((error) => console.error("Unable to send contractor payday reminder", error));
  const checkWeek=()=>{if(pushEnabled&&pool)void weeklyReminder(pool,sendPushToUsers).catch(console.error)};
  checkWeek();
  setInterval(checkWeek,30*60*1000).unref();
  const paydayReminderInterval = setInterval(
    () => void sendTuesdayContractorPayReminder().catch((error) => console.error("Unable to send contractor payday reminder", error)),
    30 * 60 * 1000,
  );
  paydayReminderInterval.unref();
}

startServer().catch((error) => {
  console.error("Unable to initialize the dashboard database", error);
  process.exit(1);
});
