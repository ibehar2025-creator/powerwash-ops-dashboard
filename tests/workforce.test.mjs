import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import express from "express";
import { installWorkforce, ensureWorkforce } from "../server/workforce.mjs";
import {
  commission,
  hours,
  wages,
  monday,
  today,
  shift,
} from "../server/wages.mjs";
test("workweek floor, additional overtime premium, commissions and exclusions", () => {
  assert.equal(wages(480, 1200).gap, 4600);
  assert.equal(wages(2400, 29000).due, 0);
  assert.equal(wages(2700, 45000).due, 2500);
  assert.equal(wages(2700, 45000, 1000).due, 1500);
  assert.equal(wages(2700, 0).due, 34438);
  assert.equal(wages(60, 0, 0, 725, 900).due, 900);
  assert.equal(
    commission({
      standard: 50000,
      first_visit: 0,
      upsell: 50000,
      other: 0,
      tips: 10000,
    }),
    18500,
  );
  assert.equal(
    commission({ standard: 0, first_visit: 10000, upsell: 0, other: 400 }),
    3600,
  );
});
test("validates times, breaks, additional time and explicit zero", () => {
  const b = {
    minutes: 460,
    start_time: "08:00",
    end_time: "16:00",
    meal: 30,
    extra: 10,
  };
  assert.equal(hours(b)[0], 460);
  assert.throws(() => hours({ ...b, minutes: 480 }));
  assert.throws(() => hours({ minutes: 0, meal: 0, extra: 0 }));
  assert.equal(
    hours({ minutes: 0, meal: 0, extra: 0, confirmed_zero: true })[5],
    true,
  );
});
test("PostgreSQL workforce lifecycle and authorization", async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  const db = {
    query: (sql, args) =>
      args ? pg.query(sql, args) : pg.exec(sql).then((r) => r[0]),
    release() {},
  };
  await pg.exec("create role anon;create role authenticated;");
  await pg.exec(
    readFileSync("server/schema.sql", "utf8").replace(
      "create extension if not exists pgcrypto;",
      "",
    ),
  );
  await pg.exec(readFileSync("server/sales-schema.sql", "utf8"));
  await ensureWorkforce(db);
  await ensureWorkforce(db);
  const app = express(),
    users = {},
    push = [];
  for (const key of ["owner", "employee", "contractor", "salesman"]) {
    users[key] = (
      await pg.query(
        "insert into user_accounts(google_sub,email,name,age,role) values($1,$1,$1,23,$2) returning *",
        [key, key === "contractor" ? "employee" : key],
      )
    ).rows[0];
  }
  app.use(express.json(), (req, res, next) => {
    req.authUser = users[req.get("actor")];
    if (req.authUser) next();
    else res.sendStatus(401);
  });
  installWorkforce(
    app,
    { connect: async () => db },
    (req, res, next) =>
      req.authUser.role === "owner" ? next() : res.sendStatus(403),
    async (role, msg) => push.push(msg),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  async function call(actor, path, body, status = 200, headers = {}) {
    const res = await fetch(
      "http://127.0.0.1:" + server.address().port + "/api/workforce/" + path,
      {
        method: body ? "POST" : "GET",
        headers: { actor, "Content-Type": "application/json", ...headers },
        body: body ? JSON.stringify(body) : undefined,
      },
    );
    const text = await res.text();
    assert.equal(res.status, status, path + " " + text.slice(0, 150));
    if (status === 200) return JSON.parse(text);
  }
  const day = shift(monday(today()), -7),
    person = users.employee.id;
  const admin = async () =>
    (await call("owner", "admin?day=" + day)).people.find(
      (p) => p.id === person,
    );
  await call("anon", "mine", null, 401);
  await call("employee", "mine", null, 403);
  await call("employee", "admin", null, 403);
  await call("employee", "classify", { person, kind: "employee" }, 403);
  await call("owner", "classify", { person, kind: "employee", effective: day });
  await call("owner", "classify", {
    person: users.contractor.id,
    kind: "contractor",
  });
  await call("contractor", "mine", null, 403);
  await call("contractor", "preview", null, 403);
  await call("owner", "publish", {
    docs: ["protocol", "policies"].map((doc) => ({
      doc,
      body: "First version",
      version: 0,
    })),
  });
  assert.equal((await call("owner", "preview")).docs.length, 2);
  const sign = {
    doc: "protocol",
    version: 1,
    confirm: true,
    signature: "Sample Name",
  };
  await call("owner", "sign", sign, 403);
  await call("employee", "sign", sign, 403, { "X-Preview": "1" });
  await call("employee", "sign", { ...sign, confirm: false }, 400);
  await call("employee", "sign", sign, 409);
  await call("employee", "open", sign);
  await call("employee", "open", { doc: "policies", version: 1 });
  await call("employee", "sign", sign);
  await call("employee", "sign", { ...sign, doc: "policies" });
  await call("employee", "sign", sign, 409);
  await call("owner", "publish", {
    docs: [{ doc: "protocol", version: 1, body: "Second version" }],
  });
  await call("employee", "sign", sign, 409);
  await call("employee", "open", { doc: "protocol", version: 2 });
  await call("employee", "sign", { ...sign, version: 2 });
  await call("contractor", "archive?doc=protocol&version=1", null, 403);
  assert.equal(
    (await call("owner", "archive?doc=protocol&version=1")).body,
    "First version",
  );
  assert.equal((await call("owner", "admin")).signatures.length, 3);
  assert.equal(push.length, 3);
  assert.equal(new Set(push.map((n) => n.tag)).size, 3);
  await call("employee", "signatures", null, 403);
  const receipts = await call("owner", "signatures");
  assert.equal(receipts.length, 3);
  assert.match(receipts[0].title, /employee signed Employee Protocol/);
  assert.ok(!JSON.stringify(receipts).includes("Sample Name"));
  push.length = 0;
  await pg.exec("insert into customers(id,name) values('c','Sample')");
  await pg.query(
    "insert into jobs(id,date,customer_id,status,payment_status) values('j',$1,'c','completed','unpaid')",
    [day],
  );
  await pg.query(
    "insert into job_assignments(job_id,employee_id,original_job_price,base_commission_pct,upsell_commission_pct,contract_bonus_pct,tip_share_pct) values('j',$1,100,.2,.3,.1,1)",
    [person],
  );
  assert.equal((await call("employee", "mine")).missing.length, 1);
  const work = { day, minutes: 480, meal: 0, extra: 0 };
  await call("employee", "hours", { ...work, minutes: 0 }, 400);
  await call("contractor", "hours", work, 403);
  await call("employee", "hours", work);
  await call("employee", "hours", work, 409);
  assert.ok(push.length);
  let d = (await admin()).days[0];
  assert.equal(d.gap, 5800);
  const verify = {
    action: "verify",
    key: d.key,
    person,
    day,
    note: "Receipt",
    standard: 10000,
    first_visit: 0,
    other: 0,
    upsell: 0,
    premium: 0,
    confirm: true,
  };
  await call("employee", "review", verify, 403);
  await call(
    "owner",
    "review",
    { ...verify, upsell: 100, job: "missing" },
    400,
  );
  await call("owner", "review", { ...verify, first_visit: 100 }, 400);
  await call("owner", "review", verify);
  const p = await admin();
  assert.equal(p.week.due, 3600);
  assert.equal((await call("owner", "alerts")).length, 2);
  await call("owner", "review", {
    ...verify,
    action: "resolve-day",
    key: p.days[0].key,
  });
  await call("owner", "review", {
    ...verify,
    action: "resolve-week",
    key: p.week.key,
  });
  assert.ok((await admin()).week.resolution);
  assert.equal((await call("owner", "alerts")).length, 0);
  await call("owner", "review", {
    ...work,
    person,
    action: "correct",
    minutes: 420,
    key: p.days[0].key,
    note: "Time correction",
  });
  assert.equal((await admin()).week.resolution, undefined);
  const revised = (await admin()).days[0];
  await call("owner", "review", {
    ...verify,
    key: revised.key,
    upsell: 10000,
    job: "j",
  });
  assert.equal((await admin()).week.earned, 5200);
  await pg.query(
    "update user_accounts set upsell_commission_pct=.12 where id=$1",
    [person],
  );
  assert.equal((await admin()).week.earned, 5200);
  await call("owner", "classify", { person, kind: "contractor" });
  await call("employee", "mine", null, 403);
  assert.equal((await admin()).days[0].minutes, 420);
  assert.equal(
    (await pg.query("select count(*) from user_accounts")).rows[0].count,
    4,
  );
  assert.equal(
    (await pg.query("select original_job_price from job_assignments")).rows[0]
      .original_job_price,
    "100.00",
  );
});
