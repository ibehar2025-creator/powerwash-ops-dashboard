import { createHash } from "node:crypto";
export const today = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Chicago" }).format(
    new Date(),
  );
export function check(ok, message, status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}
export function date(day) {
  check(
    typeof day === "string" &&
      /^\d{4}-\d\d-\d\d$/.test(day) &&
      Number.isFinite(Date.parse(day)) &&
      shift(day, 0) === day,
    "Invalid date.",
  );
  return day;
}
export const shift = (day, n) =>
  new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
export const monday = (day) =>
  shift(day, -((new Date(day).getUTCDay() + 6) % 7));
export const fingerprint = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
export function hours(b) {
  const { minutes, meal = 0, extra = 0, start_time: start, end_time: end } = b;
  check(
    [minutes, meal, extra].every((n) => Number.isInteger(n) && n >= 0) &&
      minutes + meal <= 1440 &&
      extra <= minutes,
    "Check your hours, breaks and additional minutes.",
  );
  check(
    minutes > 0 || b.confirmed_zero === true,
    "Confirm that you worked zero hours.",
  );
  if (start || end) {
    const clock = (t) => {
      check(/^([01]\d|2[0-3]):[0-5]\d$/.test(t), "Enter both times.");
      return Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
    };
    check(
      clock(end) - clock(start) >= meal &&
        clock(end) - clock(start) - meal + extra === minutes,
      "Total must equal shift less meal plus additional time. Split overnight shifts by date.",
    );
  }
  return [minutes, start || null, end || null, meal, extra, minutes === 0];
}
// All monetary inputs in cents. Straight-time earnings cover all hours.
export function wages(
  minutes,
  earned,
  premium = 0,
  federal = 725,
  texas = 725,
) {
  const rate = Math.max(federal, texas);
  const floor = Math.ceil((minutes * rate) / 60);
  const ot = Math.max(0, minutes - 2400);
  const regular = minutes ? Math.max(rate, (earned * 60) / minutes) : rate;
  const overtime = Math.ceil((regular * ot) / 120);
  const gap = Math.max(0, floor - earned);
  return {
    minutes,
    earned,
    rate,
    floor,
    regular,
    ot,
    overtime,
    premium,
    gap,
    due: gap + Math.max(0, overtime - premium),
  };
}
export function commission(input) {
  return (
    Math.round(
      (input.standard * 2200 +
        input.first_visit * 3200 +
        input.upsell * Math.round((input.upsell_rate ?? 0.15) * 10000)) /
        10000,
    ) + input.other
  );
}
export function summarize({
  people,
  changes,
  entries,
  jobs,
  events,
  start,
  end,
  now,
}) {
  return people.map((person) => {
    const history = changes.filter((c) => c.person === person.id);
    const days = [];
    for (let day = start; day <= end && day <= now; day = shift(day, 1)) {
      const work = entries.find((e) => e.person === person.id && e.day === day);
      if (!work && history.find((c) => c.effective <= day)?.kind !== "employee")
        continue;
      const assigned = jobs.filter(
        (j) => j.person === person.id && j.day === day,
      );
      if (!work && !assigned.length) continue;
      const source = fingerprint(assigned);
      const input = work?.input;
      const verified =
        !!input &&
        input.source === source &&
        (!input.upsell || work.sale_valid);
      const earned = verified ? commission(input) : 0;
      const calculation = wages(work?.minutes || 0, earned);
      const key = fingerprint([day, work, source, calculation]);
      days.push({
        day,
        work,
        assigned,
        source,
        verified,
        ...calculation,
        key,
        resolution: events.find(
          (e) =>
            e.person === person.id &&
            e.action === "resolve-day" &&
            e.snapshot.key === key,
        ),
      });
    }
    const total = (field) => days.reduce((s, d) => s + d[field], 0);
    const premium = days.reduce(
      (s, d) => s + (d.verified ? d.work.input.premium : 0),
      0,
    );
    const week = wages(total("minutes"), total("earned"), premium);
    const key = fingerprint([start, days.map((d) => d.key), week, now > end]);
    return {
      ...person,
      days,
      week: {
        ...week,
        key,
        complete: now > end && days.every((d) => d.verified),
        resolution: events.find(
          (e) =>
            e.person === person.id &&
            e.action === "resolve-week" &&
            e.snapshot.key === key,
        ),
      },
    };
  });
}
