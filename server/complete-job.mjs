// A job and its pending sheet fields commit together. Claiming a write
// never holds a database transaction open over the external HTTP request.
export const sheetQueueSchema = `
  alter table jobs add column if not exists sheet_patch jsonb;
  alter table jobs add column if not exists sheet_revision bigint not null default 0;
  alter table jobs add column if not exists sheet_attempts integer not null default 0;
  alter table jobs add column if not exists sheet_due timestamptz;
  alter table jobs add column if not exists sheet_lease timestamptz;
  create index if not exists jobs_pending_sheet on jobs(sheet_due) where sheet_patch is not null;
`;

export function paymentState(price, paid) {
  if (
    !Number.isFinite(paid) ||
    paid < 0 ||
    paid > 9999999999.99 ||
    Math.abs(paid * 100 - Math.round(paid * 100)) > 0.00001
  )
    throw Object.assign(
      new Error("Enter the amount collected in dollars and cents."),
      { status: 400 },
    );
  return paid === 0 ? "unpaid" : paid >= price ? "paid" : "partially paid";
}

export async function enqueueJob(db, { jobId, ...fields }) {
  const result = await db.query(
    `update jobs set
    sheet_patch=coalesce(sheet_patch,'{}'::jsonb) || $2::jsonb,
    sheet_revision=sheet_revision+1, sheet_attempts=0,sheet_due=clock_timestamp()
    where id=$1 returning id`,
    [jobId, JSON.stringify(fields)],
  );
  if (!result.rows.length) throw new Error("The assigned job was not found.");
}

export async function completeJobAfterEarnings({ db, jobId, notes }) {
  const updated = await db.query(
    `update jobs set status='completed',notes=coalesce($2,notes),
    website_overrides=website_overrides || $3::jsonb,updated_at=clock_timestamp()
    where id=$1 and status <> 'canceled' and not retained_for_payroll returning id,amount_paid,payment_status`,
    [
      jobId,
      notes,
      JSON.stringify({
        status: true,
        ...(notes !== undefined ? { notes: true } : {}),
      }),
    ],
  );
  if (!updated.rows.length)
    throw Object.assign(new Error("This job is unavailable or canceled."), {
      status: 409,
    });
  const { amount_paid, payment_status } = updated.rows[0];
  await enqueueJob(db, {
    jobId,
    status: "completed",
    notes,
    amountPaid: Number(amount_paid),
    paymentStatus: payment_status,
  });
}

// A lease allows another instance to recover an interrupted delivery. If a
// second edit arrives during delivery, send the merged latest fields next.
export async function flushJob(db, write) {
  const {
    rows: [row],
  } = await db.query(`update jobs set sheet_lease=now()+interval '60 seconds'
    where id=(select id from jobs where sheet_patch is not null and sheet_due<=now()
    and (sheet_lease is null or sheet_lease<now()) order by sheet_due limit 1 for update skip locked)
    returning id,sheet_revision,sheet_patch,sheet_lease::text as lease`);
  if (!row) return false;
  const params = [row.id, row.sheet_revision, row.lease];
  try {
    await write("updateJob", { jobId: row.id, ...row.sheet_patch });
  } catch (error) {
    await db.query(
      `update jobs set sheet_lease=null,
      sheet_due=case when sheet_revision=$2 then now()+interval '5 seconds'*power(2,least(sheet_attempts,6)) else now() end,
      sheet_attempts=sheet_attempts+1 where id=$1 and sheet_lease=$3::timestamptz`,
      params,
    );
    console.warn("Job saved, sheet sync pending", row.id, error.message);
    return true;
  }
  await db.query(
    `update jobs set sheet_lease=null,updated_at=clock_timestamp(),
    sheet_patch=case when sheet_revision=$2 then null else sheet_patch end,
    sheet_attempts=0 where id=$1 and sheet_lease=$3::timestamptz`,
    params,
  );
  return true;
}
