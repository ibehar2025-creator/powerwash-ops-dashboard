import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  completeJobAfterEarnings,
  enqueueJob,
  flushJob,
  paymentState,
  sheetQueueSchema,
} from "./complete-job.mjs";
test("payment requires an explicit receipt", () => {
  assert.equal(paymentState(250, 0), "unpaid");
  assert.equal(paymentState(250, 75.12), "partially paid");
  assert.equal(paymentState(250, 250), "paid");
  assert.throws(() => paymentState(250, -5));
  assert.throws(() => paymentState(250, 0.001));
});
test("completion preserves payment, survives a sheet outage and merges concurrent edits", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`create table jobs(id text primary key,status text,notes text,amount_paid numeric,payment_status text,retained_for_payroll boolean default false,website_overrides jsonb default '{}',updated_at timestamptz);
 insert into jobs values ('a','scheduled','old',75.12,'partially paid'),('b','canceled','',0,'unpaid');`);
  await db.exec(sheetQueueSchema);
  await db.exec(sheetQueueSchema);
  const row = async () =>
    (await db.query("select * from jobs where id='a'")).rows[0];
  for (const jobId of ["b", "missing"])
    await assert.rejects(completeJobAfterEarnings({ db, jobId }), /canceled/);
  await assert.rejects(
    db.transaction(async (tx) => {
      await completeJobAfterEarnings({ db: tx, jobId: "a" });
      throw Error("rollback");
    }),
    /rollback/,
  );
  assert.equal((await row()).sheet_patch, null);
  await db.transaction((tx) =>
    completeJobAfterEarnings({ db: tx, jobId: "a", notes: "final" }),
  );
  const job = await row();
  assert.equal(job.status, "completed");
  assert.equal(job.notes, "final");
  assert.equal(Number(job.amount_paid), 75.12);
  assert.equal(job.payment_status, "partially paid");
  assert.deepEqual(job.sheet_patch, {
    status: "completed",
    amountPaid: 75.12,
    paymentStatus: "partially paid",
    notes: "final",
  });
  await flushJob(db, async () => {
    throw Error("simulated sheet timeout");
  });
  assert.equal((await row()).sheet_attempts, 1);
  assert.equal(await flushJob(db, () => assert.fail()), false);
  await db.exec("update jobs set sheet_due=now() where id='a'");
  await flushJob(db, async () => {
    assert.equal(await flushJob(db, () => assert.fail()), false);
    await enqueueJob(db, { jobId: "a", notes: "new" });
  });
  let sent;
  await flushJob(db, async (action, payload) => {
    sent = { action, payload };
  });
  assert.deepEqual(sent, {
    action: "updateJob",
    payload: {
      jobId: "a",
      notes: "new",
      status: "completed",
      amountPaid: 75.12,
      paymentStatus: "partially paid",
    },
  });
  assert.equal((await row()).sheet_patch, null);
  assert.equal(await flushJob(db, () => assert.fail()), false);
});
