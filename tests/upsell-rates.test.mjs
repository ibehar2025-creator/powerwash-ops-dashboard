import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { PGlite } from "@electric-sql/pglite";
import { ensureWorkforce } from "../server/workforce.mjs";
import { commissionRateForService } from "../server/commission-rates.mjs";

const source = readFileSync("server/index.mjs", "utf8");
const section = (from, to) =>
  source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));

test("owner can set independent employee and contractor rates without repricing existing assignments", async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  const schema = readFileSync("server/schema.sql", "utf8").replace(
    "create extension if not exists pgcrypto;",
    "",
  );
  await pg.exec("create role anon;create role authenticated;");
  await pg.exec(schema);
  await ensureWorkforce({ query: (s) => pg.exec(s) });
  await pg.exec(
    "insert into customers(id,name) values('c','Sample');insert into jobs(id,date,customer_id,status,payment_status) values('a',current_date,'c','scheduled','unpaid'),('b',current_date,'c','scheduled','unpaid'),('c',current_date,'c','scheduled','unpaid')",
  );
  const ids = {};
  for (const kind of ["owner", "employee", "contractor"]) {
    ids[kind] = (
      await pg.query(
        "insert into user_accounts(name,email,google_sub,age,role,worker_type) values ($1,$1,$1,30,$2,$3) returning id",
        [
          kind,
          kind === "owner" ? "owner" : "employee",
          kind === "owner" ? null : kind,
        ],
      )
    ).rows[0].id;
  }
  const routes = {};
  const register = (path, db, guard, fn) => {
    assert.equal(guard, ctx.requireOwner);
    routes[path] = fn;
  };
  const ctx = vm.createContext({
    app: { patch: register, post: register },
    pool: pg,
    requireDatabase() {},
    requireOwner() {},
    commissionRateForService,
    sendPushToUsers: async () => {},
    console,
  });
  vm.runInContext(
    section("const toEmployeeProfile", "const toEarning") +
      section("async function audit(", "async function employeeSubject") +
      section(
        'app.patch("/api/owner/employees/:id"',
        'app.patch("/api/owner/assignments/:jobId/commission"',
      ),
    ctx,
  );
  async function call(id, body, status = 200) {
    const res = {
      code: 200,
      status(code) {
        this.code = code;
        return this;
      },
      json(data) {
        this.data = data;
      },
    };
    await routes[
      body.jobId ? "/api/owner/assignments" : "/api/owner/employees/:id"
    ]({ params: { id }, authUser: { id: ids.owner }, body }, res, (e) => {
      throw e;
    });
    assert.equal(res.code, status, JSON.stringify(res.data));
    return res.data;
  }
  const save = (person, upsellCommissionPct, status) =>
    call(person, { upsellCommissionPct }, status);
  const assign = (employeeId, jobId) =>
    call(employeeId, { employeeId, jobId }, 201);
  for (const invalid of [-0.1, 1.01, 0.11111, null, "", true])
    await save(ids.employee, invalid, 400);
  assert.equal((await save(ids.employee, 0.1575)).upsellCommissionPct, 0.1575);
  assert.equal((await save(ids.contractor, 0)).upsellCommissionPct, 0);
  assert.equal(
    (await call(ids.employee, { active: true })).upsellCommissionPct,
    0.1575,
  );
  assert.equal((await assign(ids.employee, "a")).upsellCommissionPct, 0.1575);
  assert.equal((await assign(ids.contractor, "b")).upsellCommissionPct, 0);
  await save(ids.employee, 1);
  assert.equal((await assign(ids.employee, "c")).upsellCommissionPct, 1);
  await pg.exec(schema);
  const rates = await pg.query(
    "select upsell_commission_pct from job_assignments order by job_id",
  );
  assert.deepEqual(
    rates.rows.map((r) => Number(r.upsell_commission_pct)),
    [0.1575, 0, 1],
  );
  assert.equal(
    ctx.earningAmounts({ ...rates.rows[0], upsell_amount: 200 }).upsellEarnings,
    31.5,
  );
  assert.doesNotMatch(
    source,
    /update (user_accounts|job_assignments).*set upsell_commission_pct = 0\.30/,
  );
});
