import type { CrewMember, Customer, Expense, Invoice, Job, Lead, PaymentMethod, ServicePlan } from "../types/business";

const businessDate=new Intl.DateTimeFormat("en-CA",{year:"numeric",month:"2-digit",day:"2-digit",timeZone:"America/Chicago"})
export function isoToday(date?: Date) {
  if(!date)return businessDate.format(new Date());
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export const today = isoToday();

export const currency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

export const payoutCurrency = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2,
});

export function amountOwed(invoice: Invoice) {
  return Math.max(invoice.price - invoice.discount + invoice.tip - invoice.amountPaid, 0);
}

export function jobsForCustomer(customerId: string, jobs: Job[]) {
  return jobs.filter((job) => job.customerId === customerId);
}

export function customerSpend(customerId: string, jobs: Job[]) {
  return jobsForCustomer(customerId, jobs).reduce((sum, job) => sum + job.amountPaid + job.tipAmount, 0);
}

export function paymentHistory(customerId: string, invoices: Invoice[]) {
  return invoices.filter((invoice) => invoice.customerId === customerId);
}

export function jobDisplayStatus(job: Job, targetDate = isoToday()): Job["status"] {
  if ((job.status === "scheduled" || job.status === "in progress") && job.date < targetDate) return "past due";
  return job.status;
}

export function isUpcomingJob(job: Job, targetDate = isoToday()) {
  return (job.status === "scheduled" || job.status === "in progress") && job.date >= targetDate;
}

export function recurringPlanType(plan: ServicePlan): ServicePlan["type"] {
  const frequency = plan.notes.toLowerCase();

  if (/quarterly|seasonal(?:ly)?|(?:3|three)[-\s]*months?/.test(frequency)) return "3-month";
  if (/(?:4|four)[-\s]*months?/.test(frequency)) return "4-month";
  if (/bi[-\s]?annual(?:ly)?|semi[-\s]?annual(?:ly)?|(?:6|six)[-\s]*months?/.test(frequency)) return "6-month";
  if (/yearly|annual(?:ly)?|(?:1|one)[-\s]*(?:year|yr)s?|(?:12|twelve)[-\s]*months?/.test(frequency)) return "yearly";
  if (/monthly|(?:1|one)[-\s]*months?/.test(frequency)) return "monthly";

  return plan.type;
}

function recurringCyclesPerYear(plan: ServicePlan) {
  return { monthly: 12, "3-month": 4, "4-month": 3, "6-month": 2, yearly: 1 }[recurringPlanType(plan)] ?? 1;
}

export function annualRecurringRevenue(plans: ServicePlan[]) {
  return plans.reduce((sum, plan) => sum + Math.max(plan.price, 0) * recurringCyclesPerYear(plan), 0);
}

export function crewPay(member: CrewMember, jobs: Job[], targetDate = today) {
  const assigned = jobs.filter((job) => job.crewIds.includes(member.id));
  const dailyJobs = assigned.filter((job) => job.date === targetDate);
  const completed = assigned.filter((job) => job.status === "completed").length;
  const revenueShare = dailyJobs.reduce((sum, job) => sum + job.price * member.commissionPct + job.tipAmount / Math.max(job.crewIds.length, 1), 0);
  const dailyPay = dailyJobs.length ? member.dailyBasePay + revenueShare : 0;
  const weeklyRevenueShare = assigned.reduce((sum, job) => sum + job.price * member.commissionPct + job.tipAmount / Math.max(job.crewIds.length, 1), 0);

  return {
    assignedCount: assigned.length,
    completed,
    dailyPay,
    weeklyPay: member.dailyBasePay * Math.min(assigned.length, 5) + weeklyRevenueShare,
  };
}

export function businessMetrics(jobs: Job[], invoices: Invoice[], leads: Lead[], expenses: Expense[], crew: CrewMember[], targetDate = isoToday()) {
  const revenueJobs = jobs.filter((job) => job.status !== "canceled");
  const todayJobs = revenueJobs.filter((job) => job.date === targetDate);
  const monthJobs = revenueJobs.filter((job) => job.date.startsWith(targetDate.slice(0, 7)));
  const totalRevenue = revenueJobs.reduce((sum, job) => sum + job.price, 0);
  const projectedRevenue = totalRevenue;
  const completedRevenue = revenueJobs
    .filter((job) => job.status === "completed")
    .reduce((sum, job) => sum + job.price, 0);
  const dailyRevenue = todayJobs.reduce((sum, job) => sum + job.price, 0);
  const monthlyRevenue = monthJobs.reduce((sum, job) => sum + job.price, 0);
  const totalTips = jobs.reduce((sum, job) => sum + job.tipAmount, 0);
  const unpaidInvoices = invoices.filter((invoice) => invoice.status !== "paid");
  const crewPayouts = crew.reduce((sum, member) => sum + crewPay(member, jobs, targetDate).weeklyPay, 0);
  const leadWins = leads.filter((lead) => lead.status === "won" || lead.status === "scheduled").length;
  const conversionRate = leads.length ? Math.round((leadWins / leads.length) * 100) : 0;
  const expenseTotal = expenses.reduce((sum, expense) => sum + expense.amount, 0);

  return {
    dailyRevenue,
    totalRevenue,
    projectedRevenue,
    completedRevenue,
    dailyPay: crew.reduce((sum, member) => sum + crewPay(member, jobs, targetDate).dailyPay, 0),
    jobsToday: todayJobs.length,
    pastDueJobs: jobs.filter((job) => jobDisplayStatus(job, targetDate) === "past due").length,
    monthlyRevenue,
    unpaidInvoiceCount: unpaidInvoices.length,
    unpaidInvoiceTotal: unpaidInvoices.reduce((sum, invoice) => sum + amountOwed(invoice), 0),
    totalTips,
    upcomingJobs: jobs.filter((job) => isUpcomingJob(job, targetDate)).length,
    completedJobs: jobs.filter((job) => job.status === "completed").length,
    crewPayouts,
    conversionRate,
    expenses: expenseTotal,
    netProfit: monthlyRevenue - expenseTotal - crewPayouts,
  };
}

export function revenueByDay(jobs: Job[]) {
  return Object.values(
    jobs.reduce<Record<string, { date: string; revenue: number; tips: number; jobs: number }>>((acc, job) => {
      acc[job.date] ??= { date: job.date.slice(5), revenue: 0, tips: 0, jobs: 0 };
      acc[job.date].revenue += job.amountPaid;
      acc[job.date].tips += job.tipAmount;
      acc[job.date].jobs += 1;
      return acc;
    }, {}),
  ).sort((a, b) => a.date.localeCompare(b.date));
}

export function cumulativeRevenueOverTime(jobs: Job[]) {
  const revenueByDate = jobs
    .filter((job) => job.status !== "canceled")
    .reduce<Record<string, number>>((totals, job) => {
      totals[job.date] = (totals[job.date] ?? 0) + job.price;
      return totals;
    }, {});

  let total = 0;
  return Object.entries(revenueByDate)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, revenue]) => ({
      date,
      label: date.slice(5),
      timestamp: Date.parse(`${date}T12:00:00Z`),
      total: total += revenue,
    }));
}

export function serviceBreakdown(jobs: Job[]) {
  return Object.values(
    jobs.reduce<Record<string, { name: string; count: number; revenue: number }>>((acc, job) => {
      acc[job.serviceType] ??= { name: job.serviceType, count: 0, revenue: 0 };
      acc[job.serviceType].count += 1;
      acc[job.serviceType].revenue += job.price;
      return acc;
    }, {}),
  );
}

export function paymentMethodTotals(jobs: Job[]) {
  return jobs.reduce<Record<PaymentMethod | "unassigned", number>>(
    (acc, job) => {
      const method = job.paymentMethod ?? "unassigned";
      acc[method] = (acc[method] ?? 0) + job.amountPaid;
      return acc;
    },
    { Zelle: 0, cash: 0, card: 0, check: 0, other: 0, unassigned: 0 },
  );
}

export function bestCustomers(customers: Customer[], jobs: Job[]) {
  return customers
    .map((customer) => ({ ...customer, spent: customerSpend(customer.id, jobs) }))
    .sort((a, b) => b.spent - a.spent)
    .slice(0, 4);
}
