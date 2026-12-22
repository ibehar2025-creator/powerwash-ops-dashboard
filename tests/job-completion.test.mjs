import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  sheetQueueSchema,
  enqueueJob,
  paymentState,
  completeJobAfterEarnings,
} from "../server/complete-job.mjs";
import { validateReimbursementItems } from "../server/reimbursements.mjs";

test("job edit, earnings and payment use the real routes without waiting for sheet delivery", async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec("create role anon;create role authenticated;");
  await pg.exec(
    readFileSync("server/schema.sql", "utf8").replace(
      "create extension if not exists pgcrypto;",
      "",
    ),
  );
  await pg.exec(sheetQueueSchema);
  await pg.exec(`alter table earning_submissions add column if not exists reimbursement_items jsonb default '[]';
 insert into customers(id,name) values ('c','Sample');
 insert into jobs(id,date,customer_id,status,price,payment_status) values ('a',(now() at time zone 'America/Chicago')::date,'c','scheduled',250,'unpaid');
 insert into user_accounts(google_sub,email,name,age,role) values('test','test@example.invalid','Test',30,'employee');
 insert into job_assignments(job_id,employee_id,original_job_price,base_commission_pct,upsell_commission_pct,contract_bonus_pct,tip_share_pct)
 select 'a',id,250,0.2,0.3,0.1,1 from user_accounts;`);
  const user = (await pg.query("select * from user_accounts")).rows[0];
  const source = readFileSync("server/index.mjs", "utf8");
  const part = (a, b) =>
    source.slice(source.indexOf(a), source.indexOf(b, source.indexOf(a)));
  const handlers = {};
  const register = (path, ...callbacks) => (handlers[path] = callbacks.at(-1));
  const db = { query: (...args) => pg.query(...args), release() {} };
  const ctx = {
    app: { patch: register, post: register },
    pool: { connect: async () => db },
    requireDatabase() {},
    requireOwner() {},
    allowEmployeeOrOwner() {},
    employeeSubject: async () => user,
    validateReimbursementItems,
    enqueueJob,
    paymentState,
    completeJobAfterEarnings,
    drainJobs: () => new Promise(() => {}),
    sendPushToRole: async () => {},
    audit: async () => {},
    toEarning: (row) => row,
  };
  vm.runInNewContext(
    part("const toJob =", "const toInvoice =") +
      part("const earningSelect =", 'app.get("/api/jobs/sync-pending"') +
      part(
        'app.patch("/api/employee/jobs/:id"',
        'app.post("/api/employee/upsells"',
      ) +
      part('app.patch("/api/jobs/:id"', "\n});") +
      "\n});",
    ctx,
  );
  async function call(route, body) {
    const response = {
      code: 200,
      status(code) {
        this.code = code;
        return this;
      },
      json(value) {
        this.value = value;
      },
    };
    await handlers[route](
      { body, authUser: user, params: { id: "a" } },
      response,
      (e) => {
        throw e;
      },
    );
    return response;
  }
  const patch = "/api/jobs/:id",
    earn = "/api/employee/earnings";
  const saved = await call("/api/employee/jobs/:id", { status: "completed" });
  assert.equal(saved.value.paymentStatus, "unpaid");
  assert.equal(saved.value.syncPending, true);
  assert.equal(
    (await call(patch, { amountPaid: 87.75 })).value.paymentStatus,
    "partially paid",
  );
  assert.equal((await call(earn, { jobId: "a", notes: "New note" })).code, 201);
  assert.equal((await call(earn, { jobId: "a", notes: "New note" })).code, 201);
  assert.equal(
    (await pg.query("select id from earning_submissions")).rows.length,
    1,
  );
  const job = (await pg.query("select * from jobs")).rows[0];
  assert.equal(job.notes, "New note");
  assert.equal(job.sheet_patch.amountPaid, 87.75);
  assert.equal(job.sheet_patch.notes, "New note");
  assert.equal(job.payment_status, "partially paid");
  assert.equal((await call(patch, { status: "canceled" })).code, 200);
  assert.equal((await call(earn, { jobId: "a" })).code, 409);
  assert.equal(
    (await call("/api/employee/jobs/:id", { status: "completed" })).code,
    409,
  );
  assert.equal((await call(patch, { amountPaid: 251 })).code, 400);
});
