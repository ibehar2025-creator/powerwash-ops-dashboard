import { readFileSync } from "node:fs";
import {
  check,
  date,
  today,
  monday,
  shift,
  hours,
  summarize,
} from "./wages.mjs";
export async function ensureWorkforce(db) {
  if (db)
    await db.query(
      readFileSync(new URL("./workforce.sql", import.meta.url), "utf8"),
    );
}
const titles = { protocol: "Employee Protocol", policies: "Employee Policies" };
const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
const latest = (db) =>
  rows(
    db,
    "select distinct on(doc) * from handbook order by doc, version desc",
  );
const staff = "role in ('employee','salesman')";
const validText = (s, min = 1, max = 1000) =>
  typeof s === "string" && s.trim().length >= min && s.length <= max;
async function report(db, day) {
  const start = monday(day),
    end = shift(start, 6),
    range = [start, end];
  const people = await rows(
    db,
    `select id,name,active,worker_type,role from user_accounts where ${staff} order by name`,
  );
  const changes = await rows(
    db,
    "select *,effective::text as effective from worker_changes order by id desc",
  );
  const entries = await rows(
    db,
    `select d.*,d.day::text as day,case when w.upsell_rate is null then to_jsonb(w)-'upsell_rate' else to_jsonb(w) end as input,coalesce(j.status='completed' and j.date<=d.day,false) as sale_valid from daily_work d left join wage_inputs w using(person,day) left join jobs j on j.id=w.upsell_job where d.day between $1 and $2`,
    range,
  );
  const jobs = await rows(
    db,
    `select j.id,j.date::text as day,j.status,j.service_type,j.price,ja.employee_id as person,
 es.status as approval,es.upsell_amount,cs.id as contract,cs.status='approved' and cs.signed_at is not null and cs.employee_id=ja.employee_id as accepted,
 ja.base_commission_pct,ja.upsell_commission_pct
 from jobs j join job_assignments ja on j.id=ja.job_id
 left join earning_submissions es on es.job_id=j.id and es.employee_id=ja.employee_id
 left join contract_submissions cs on cs.id=es.contract_submission_id
 where j.date between $1 and $2 and j.status<>'canceled'
 order by j.id`,
    range,
  );
  const events = await rows(
    db,
    `select e.*,e.day::text as day,u.name as actor_name from workforce_events e join user_accounts u on u.id=e.actor where e.day between $1 and $2 order by e.id desc`,
    range,
  );
  return {
    start,
    end,
    payday: shift(start, 8),
    events,
    changes,
    people: summarize({
      people,
      changes,
      entries,
      jobs,
      events,
      start,
      end,
      now: today(),
    }),
  };
}
export function installWorkforce(app, pool, requireOwner, push) {
  const base = "/api/workforce";
  app.use(base, (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    if (
      req.method !== "GET" &&
      (!req.is("application/json") || req.get("X-Preview"))
    )
      return res.sendStatus(403);
    next();
  });
  const route = (method, path, admin, fn) =>
    app[method](
      base + path,
      ...(admin ? [requireOwner] : []),
      async (req, res) => {
        let db;
        try {
          db = await pool.connect();
          await db.query("begin isolation level repeatable read");
          const user = req.authUser;
          const b = req.method === "GET" ? req.query : req.body || {};
          if (!admin) {
            const [current] = await rows(
              db,
              `select * from user_accounts where id=$1 and active and ${staff} and worker_type='employee' for share`,
              [user.id],
            );
            check(current, "Employee access required.", 403);
          }
          const { data = {}, notification } = await fn(db, b, user);
          await db.query("commit");
          res.json(data);
          if (notification)
            void push("owner", notification).catch(console.error);
        } catch (e) {
          if (db) await db.query("rollback").catch(console.error);
          const conflict = ["40001", "23505", "40P01"].includes(e.code);
          if (!e.status && !conflict)
            console.error("Workforce request failed", e.code);
          res.status(conflict ? 409 : e.status || 500).json({
            error: conflict
              ? "Record changed. Refresh and retry."
              : e.status
                ? e.message
                : "Unable to load or save workforce information.",
          });
        } finally {
          db?.release();
        }
      },
    );
  route("get", "/preview", true, async (db) => ({
    data: {
      docs: await latest(db),
      entries: [],
      signatures: [],
      today: today(),
    },
  }));
  route("get", "/mine", false, async (db, b, u) => ({
    data: {
      today: today(),
      docs: await latest(db),
      signatures: await rows(
        db,
        "select * from handbook_signatures where person=$1",
        [u.id],
      ),
      entries: await rows(
        db,
        "select *,day::text as day from daily_work where person=$1 order by daily_work.day desc",
        [u.id],
      ),
      missing: await rows(
        db,
        `select distinct j.date::text as day from job_assignments a join jobs j on j.id=a.job_id
 where a.employee_id=$1 and j.status='completed' and j.date<=$2 and
 (select kind from worker_changes where person=$1 and effective<=j.date order by id desc limit 1)='employee'
 and not exists(select from daily_work where person=$1 and day=j.date) order by day desc`,
        [u.id, today()],
      ),
    },
  }));
  route("post", "/open", false, async (db, b, u) => {
    const doc = (await latest(db)).find((d) => d.doc === b.doc);
    check(
      doc && doc.version === b.version,
      "Document updated. Refresh and reopen it.",
      409,
    );
    await db.query(
      "insert into handbook_opens(person,doc,version) values($1,$2,$3) on conflict do nothing",
      [u.id, b.doc, b.version],
    );
    return {};
  });
  route("get", "/archive", true, async (db, b) => {
    check(
      Object.hasOwn(titles, b.doc) && /^[1-9][0-9]{0,8}$/.test(b.version),
      "Select a document and version.",
    );
    const [doc] = await rows(
      db,
      "select * from handbook where doc=$1 and version=$2",
      [b.doc, b.version],
    );
    check(doc, "Version unavailable.", 404);
    return { data: doc };
  });
  route("post", "/sign", false, async (db, b, u) => {
    check(
      b.confirm === true &&
        validText(b.signature, 2, 150) &&
        /\p{L}/u.test(b.signature),
      "Confirm acknowledgment and enter your legal name.",
    );
    await db.query("lock table handbook in share mode");
    const doc = (await latest(db)).find((d) => d.doc === b.doc);
    check(
      doc && doc.version === b.version,
      "Open the current document first.",
      409,
    );
    const opened = await rows(
      db,
      "select opened from handbook_opens where person=$1 and doc=$2 and version=$3",
      [u.id, b.doc, b.version],
    );
    check(opened.length, "Open this version before signing.", 409);
    await db.query(
      "insert into handbook_signatures(person,name,doc,version,signature) values($1,$2,$3,$4,$5)",
      [u.id, u.name, b.doc, b.version, b.signature.trim()],
    );
    return {
      notification: {
        title: "Employee signature received",
        body: u.name + " signed " + doc.title + " v" + doc.version + ".",
        tag: "signature-" + u.id + "-" + doc.doc + "-" + doc.version,
      },
    };
  });
  route("get", "/signatures", true, async (db) => {
    const data = await rows(
      db,
      `select 'signature-'||s.person||'-'||s.doc||'-'||s.version as id,
       left(s.name,150)||' signed '||h.title as title,
       'Version '||s.version||' · '||to_char(s.signed at time zone 'America/Chicago','Mon DD, YYYY HH24:MI')||' CT' as detail
       from handbook_signatures s join handbook h using(doc,version) order by s.signed desc`,
    );
    return { data };
  });
  route("get", "/alerts", true, async (db) => {
    const items = [];
    for (const date of [today(), shift(monday(today()), -1)]) {
      const { people, end } = await report(db, date);
      for (const p of people) {
        for (const d of p.days) {
          if (!d.work && !d.assigned.some((j) => j.status === "completed"))
            continue;
          if (d.work && d.verified && (!d.gap || d.resolution)) continue;
          items.push({
            id: "day-" + p.id + d.key,
            title: p.name + " · " + d.day,
            detail: !d.work
              ? "Missing hours"
              : (!d.verified ? "Unverified earnings · " : "") +
                "Daily estimate $" +
                (d.gap / 100).toFixed(2) +
                " short",
          });
        }
        if (p.week.complete && p.week.due && !p.week.resolution)
          items.push({
            id: "week-" + p.id + p.week.key,
            title: p.name + " · Week ending " + end,
            detail:
              "Review potential adjustment of $" +
              (p.week.due / 100).toFixed(2),
          });
      }
    }
    return { data: items };
  });
  route("get", "/admin", true, async (db, b) => ({
    data: {
      ...(await report(db, date(b.day || today()))),
      today: today(),
      docs: await latest(db),
      signatures: await rows(
        db,
        "select * from handbook_signatures order by signed desc",
      ),
    },
  }));
  route("post", "/publish", true, async (db, b, u) => {
    await db.query("lock table handbook in exclusive mode");
    const docs = await latest(db);
    check(
      Array.isArray(b.docs) && b.docs.length > 0 && b.docs.length <= 2,
      "Choose a document.",
    );
    for (const d of b.docs) {
      const old = docs.find((x) => x.doc === d.doc);
      check(
        Object.hasOwn(titles, d.doc) && validText(d.body, 1, 120000),
        "Provide valid document text.",
      );
      check(
        (old?.version || 0) === d.version && old?.body.trim() !== d.body.trim(),
        "Refresh and check the version or unchanged text.",
        409,
      );
      await db.query(
        "insert into handbook(doc,version,title,body,publisher) values($1,$2,$3,$4,$5)",
        [d.doc, d.version + 1, titles[d.doc], d.body, u.id],
      );
    }
    return {};
  });
  async function person(db, id) {
    check(
      typeof id === "string" && /^[\da-f-]{36}$/i.test(id),
      "Invalid account.",
    );
    const [p] = await rows(
      db,
      `select * from user_accounts where id=$1 and ${staff} for update`,
      [id],
    );
    check(p, "Team account required.", 404);
    return p;
  }
  route("post", "/classify", true, async (db, b, u) => {
    const p = await person(db, b.person);
    check(
      ["employee", "contractor"].includes(b.kind),
      "Choose employee or contractor.",
    );
    if (p.worker_type === b.kind) return {};
    const effective = p.worker_type ? today() : date(b.effective || today());
    check(effective <= today(), "Choose today or an earlier date.");
    await db.query("update user_accounts set worker_type=$2 where id=$1", [
      p.id,
      b.kind,
    ]);
    await db.query(
      "insert into worker_changes(person,actor,kind,effective) values($1,$2,$3,$4)",
      [p.id, u.id, b.kind, effective],
    );
    return {};
  });
  async function event(db, id, actor, day, action, note, snapshot) {
    await db.query(
      "insert into workforce_events(person,actor,day,action,note,snapshot) values($1,$2,$3,$4,$5,$6)",
      [id, actor, day, action, note, snapshot],
    );
  }
  async function warn(db, id, day) {
    const p = (await report(db, day)).people.find((x) => x.id === id);
    const d = p.days.find((x) => x.day === day);
    if (d?.gap || p.week.due || !d?.verified)
      return {
        notification: {
          title: "Wage review needed",
          body: `${p.name} · ${day} · See Team & Pay → People for daily and weekly checks.`,
          tag: "wages-" + id + day,
        },
      };
    return {};
  }
  route("post", "/hours", false, async (db, b, u) => {
    const day = date(b.day);
    check(day <= today(), "Future time cannot be submitted.");
    const [classification] = await rows(
      db,
      "select kind from worker_changes where person=$1 and effective<=$2 order by id desc limit 1",
      [u.id, day],
    );
    check(
      classification?.kind === "employee",
      "Check your employee start date with management.",
      403,
    );
    const [work] = await rows(
      db,
      `insert into daily_work(person,day,minutes,start_time,end_time,meal,extra,confirmed_zero) values($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
      [u.id, day, ...hours(b)],
    );
    await event(db, u.id, u.id, day, "submitted", "", work);
    return warn(db, u.id, day);
  });

  route("post", "/review", true, async (db, b, u) => {
    const p = await person(db, b.person),
      day = date(b.day),
      action = b.action;
    const current = (await report(db, day)).people.find((x) => x.id === p.id);
    const d = current.days.find((x) => x.day === day);
    const target = action === "resolve-week" ? current.week : d;
    check(
      target && target.key === b.key,
      "Record changed. Refresh and try again.",
      409,
    );
    check(validText(b.note), "Include a reason or review note.");
    if (action === "resolve-week" || action === "resolve-day") {
      check(
        !target.resolution &&
          target.due > 0 &&
          (action === "resolve-week" ? target.complete : d.verified),
        "Verify earnings and close the period before resolving.",
      );
      await event(db, p.id, u.id, day, action, b.note, target);
      return {};
    }
    check(d.work, "Hours have not been submitted.");
    if (action === "correct") {
      await db.query(
        `update daily_work set minutes=$3,start_time=$4,end_time=$5,meal=$6,extra=$7,confirmed_zero=$8,reviewer=$9,reviewed=now(),revision=revision+1 where person=$1 and day=$2`,
        [p.id, day, ...hours(b), u.id],
      );
    } else if (action === "verify") {
      const amounts = [
        "standard",
        "first_visit",
        "upsell",
        "other",
        "premium",
      ].map((k) => b[k]);
      check(
        amounts.every((n) => Number.isInteger(n) && n >= 0 && n <= 100000000) &&
          b.confirm === true,
        "Confirm the credited amounts.",
      );
      if (b.standard || b.first_visit)
        check(
          d.assigned.some((j) => j.status === "completed"),
          "Completed assignment required.",
        );
      if (b.first_visit)
        check(
          d.assigned.some((j) => j.status === "completed" && j.accepted),
          "Signed and approved contract required.",
        );
      let upsellRate = null;
      if (b.upsell) {
        const [job] = await rows(
          db,
          `select j.id,ja.upsell_commission_pct from jobs j left join job_assignments ja on ja.job_id=j.id and ja.employee_id=$3 where j.id=$1 and j.status='completed' and j.date<=$2`,
          [b.job, day, p.id],
        );
        check(job, "Enter the completed upsell job ID.");
        // Lock in the rate on first verification, including cases where someone else did the work.
        const previous = d.work.input;
        upsellRate =
          previous?.upsell_job === b.job
            ? (previous.upsell_rate ?? 0.15)
            : (job.upsell_commission_pct ?? p.upsell_commission_pct);
      }
      await db.query(
        `insert into wage_inputs(person,day,standard,first_visit,upsell,other,premium,evidence,verified_by,source,upsell_job,upsell_rate)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
 on conflict(person,day) do update set standard=$3,first_visit=$4,upsell=$5,other=$6,premium=$7,evidence=$8,verified_by=$9,source=$10,upsell_job=$11,upsell_rate=$12,verified_at=now()`,
        [
          p.id,
          day,
          ...amounts,
          b.note,
          u.id,
          d.source,
          b.upsell ? b.job : null,
          upsellRate,
        ],
      );
      await db.query(
        "update daily_work set reviewer=$3,reviewed=now(),revision=revision+1 where person=$1 and day=$2",
        [p.id, day, u.id],
      );
    } else check(false, "Unknown action.");
    await event(db, p.id, u.id, day, action, b.note, {
      before: d.work,
      after: b,
    });
    return warn(db, p.id, day);
  });
}

export async function weeklyReminder(pool, send) {
  const closed = shift(monday(today()), -1);
  const key = "weekly-wages-" + closed;
  const recipients = await rows(
    pool,
    `select distinct u.id from user_accounts u join push_subscriptions s on s.user_id=u.id
 where u.active and u.role='owner' and not exists(select from scheduled_notification_deliveries where notification_key=$1 and user_id=u.id)`,
    [key],
  );
  if (!recipients.length) return;
  const { people } = await report(pool, closed);
  const pending = people.filter(
    (p) =>
      p.days.length && (!p.week.complete || (p.week.due && !p.week.resolution)),
  );
  if (!pending.length) return;
  for (const { id } of recipients) {
    const saved = await rows(
      pool,
      "insert into scheduled_notification_deliveries(notification_key,user_id) values($1,$2) on conflict do nothing returning user_id",
      [key, id],
    );
    if (saved.length)
      await send([id], {
        title: "Weekly wage review",
        body:
          pending.length +
          " employee records need review for the week ending " +
          closed +
          ". See Team & Pay → People.",
        tag: key,
      });
  }
}
