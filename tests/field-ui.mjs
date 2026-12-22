import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, relative, extname } from "node:path";
import assert from "node:assert/strict";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const root = resolve("dist");
const server = createServer(async (req, res) => {
  try {
    const file = resolve(root, req.url.split("?")[0].slice(1) || "index.html");
    if (relative(root, file).startsWith("..")) throw Error("Invalid path");
    res.setHeader(
      "Content-Type",
      { ".js": "text/javascript", ".css": "text/css", ".html": "text/html" }[
        extname(file)
      ] || "application/octet-stream",
    );
    res.end(await readFile(file));
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 360, height: 800 },
    { width: 320, height: 700 },
    { width: 1440, height: 1000 },
  ]) {
    const context = await browser.newContext({
      viewport,
      serviceWorkers: "block",
      colorScheme: viewport.width === 390 ? "dark" : "light",
      timezoneId: "America/Chicago",
    });
    const page = await context.newPage(),
      errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route(/\.css$/, async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        body: (await response.text())
          .replaceAll("env(safe-area-inset-top)", "59px")
          .replaceAll("env(safe-area-inset-bottom)", "34px"),
      });
    });
    const today = await page.evaluate(() =>
      new Date().toLocaleDateString("en-CA"),
    );
    const user = {
      id: "00000000-0000-4000-8000-000000000001",
      name: "Test Employee",
      role: "employee",
      workerType: "employee",
      age: 18,
      phone: "",
      email: "employee@example.invalid",
      pictureUrl: "",
    };
    const job = {
      id: "test-job",
      customerId: "customer",
      date: today,
      time: "09:00",
      address: "123 Test Street",
      serviceType: "Windows",
      status: "scheduled",
      price: 250,
      amountPaid: 0,
      tipAmount: 0,
      paymentStatus: "unpaid",
      notes: "",
      employeeInstructions: "",
      source: "manual",
      crewIds: [],
    };
    const data = {
      employee: {
        ...user,
        active: true,
        baseCommissionPct: 0.22,
        pressureWashingCommissionPct: 0.31,
        windowWashingCommissionPct: 0.22,
        upsellCommissionPct: 0.3,
        contractBonusPct: 0.1,
        tipSharePct: 1,
      },
      preview: false,
      jobs: [job],
      customers: [
        {
          id: "customer",
          name: "Test Customer",
          phone: "",
          email: "",
          address: job.address,
          notes: "",
          insights: [],
        },
      ],
      assignments: [
        {
          jobId: job.id,
          employeeId: user.id,
          employeeName: user.name,
          originalJobPrice: 250,
          baseCommissionPct: 0.22,
          commissionRateSource: "service",
          upsellCommissionPct: 0.3,
          contractBonusPct: 0.1,
          tipSharePct: 1,
        },
      ],
      earnings: [],
      contracts: [],
      solicitations: [],
      payouts: [],
      reimbursements: [],
    };
    await context.route("**/*", (r) =>
      r.request().url().startsWith(url) ? r.continue() : r.abort(),
    );
    Object.assign(job, {
      status: "completed",
      amountPaid: 250,
      paymentStatus: "paid",
      time: "08:00",
      address: "112 Oak Lane",
      notes: "Washed upstairs",
    });
    data.customers[0].name = "Jordan Bell";
    for (const [i, status] of [
      "scheduled",
      "in progress",
      "canceled",
    ].entries()) {
      let address =
        "11" +
        (i + 3) +
        " West Meadow Lake Parkway, Suite 205, Springfield, IL 62704";
      data.jobs.push({
        ...job,
        id: "j" + i,
        customerId: "c" + i,
        status,
        time: 10 + i * 2 + ":30",
        paymentStatus: "unpaid",
        amountPaid: 0,
        address,
        serviceType: i === 0 ? "Pressure Washing" : "Window Washing",
        notes: "Do not wash the back deck",
        employeeInstructions: "Gate 2741. Dog in yard. Call before opening.",
      });
      data.assignments.push({ ...data.assignments[0], jobId: "j" + i });
      data.customers.push({
        ...data.customers[0],
        id: "c" + i,
        name: ["Alex Rivera", "Blair Williams", "Casey Brown"][i],
        address,
        phone: viewport.width <= 360 ? "" : "555-010-5555",
      });
    }
    let role = "employee",
      requests = [];
    let submitted;
    await page.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname,
        method = route.request().method();
      requests.push(path);
      if (path === "/api/employee/payroll")
        return route.fulfill({
          status: 500,
          json: { error: "Simulated payroll outage" },
        });
      if (path === "/api/employee/earnings") {
        submitted = route.request().postDataJSON();
        return route.fulfill({
          json: {
            ...submitted,
            id: "e",
            status: "pending",
            employeeId: user.id,
            customerName: "Alex Rivera",
            totalEarnings: 74.85,
            submittedAt: new Date().toISOString(),
          },
        });
      }
      if (path === "/api/sync-sheets")
        return route.fulfill({ status: 503, json: {} });

      const result = {
        "/api/auth/session": { user: { ...user, role } },
        "/api/employee/bootstrap": data,
        "/api/employee/payroll": { statements: [] },
        "/api/workforce/mine": {
          today,
          entries: [],
          missing: [],
          docs: [],
          signatures: [],
        },
        "/api/notifications/read": { readKeys: [] },
        "/api/owner/operations": { ...data, employees: [data.employee] },
        "/api/owner/sales": {
          salesmen: [],
          commissions: [],
          notifications: [],
        },
        "/api/owner/issues": { issues: [] },
        "/api/workforce/signatures": [],
        "/api/bootstrap": {
          ...data,
          leads: [],
          servicePlans: [],
          reviews: [],
          invoices: [],
          expenses: [],
          calendarEvents: [],
        },
      };
      return route.fulfill({ json: result[path] || {} });
    });
    const w = viewport.width,
      btn = (name) =>
        page
          .getByRole("button", { name, exact: typeof name === "string" })
          .first();
    page.setDefaultTimeout(3000);
    const capture = async (name) => {
      await page.waitForTimeout(230);
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await mkdir("artifacts", { recursive: true });
      await page.screenshot({ path: "artifacts/field-" + name + w + ".png" });
    };
    const nav = async (name) => {
      if (w < 1024) await btn(/Open (navigation|menu)/i).click();
      await btn(name).click();
    };

    await page.goto(url);
    await btn("Report time").waitFor();
    await page.getByText("2 remaining today · 1 finished").waitFor();
    await page.getByRole("heading", { name: "Blair Williams" }).waitFor();
    await capture("home");
    await btn("Notifications").click();
    await btn(/Canceled today/).waitFor();
    await btn(/Assigned job today.*Alex Rivera/).click();
    await capture("detail");
    const details = page.getByRole("dialog", { name: "Job details" });
    assert.deepEqual(await details.locator("dt").allTextContents(), [
      "Name",
      "Phone",
      "Date",
      "Time",
      "Service",
      "Price",
    ]);
    assert.equal(await page.getByText("Phone unavailable").count(), 0);
    assert.equal(
      await details.locator('a[href^="tel:"]').count(),
      w <= 360 ? 0 : 1,
    );
    if (w <= 360) {
      assert.equal(
        await details.getByText("No phone number", { exact: true }).count(),
        1,
      );
    } else {
      const call = details.getByRole("link", {
        name: "Call homeowner at 555-010-5555",
      });
      assert.equal(await call.getAttribute("href"), "tel:555-010-5555");
      const phoneBox = details
        .getByText("Phone", { exact: true })
        .locator("..");
      assert.ok(
        await phoneBox.evaluate((box) => {
          const rect = box.getBoundingClientRect();
          return [rect.left + 5, rect.right - 5].every(
            (x) =>
              document
                .elementFromPoint(x, rect.top + rect.height / 2)
                ?.closest("a") === box.querySelector("a"),
          );
        }),
      );
    }
    const directions = await details
      .getByRole("link", { name: "Directions" })
      .boundingBox();
    const earnings = await details
      .getByRole("button", { name: "Earnings & tip" })
      .boundingBox();
    assert.equal(directions.y, earnings.y);
    assert.ok(directions.x + directions.width <= earnings.x);
    assert.ok(await details.evaluate((d) => d.scrollWidth <= d.clientWidth));

    await page.getByLabel("Operational notes").fill("NEW FIELD NOTE");
    await page
      .getByLabel("Status", { exact: true })
      .selectOption("in progress");
    await btn("Earnings & tip").click();
    await capture("earn");
    await page.keyboard.press("Escape");
    assert.equal(
      await page.getByLabel("Operational notes").inputValue(),
      "NEW FIELD NOTE",
    );
    assert.equal(
      await page.getByLabel("Status", { exact: true }).inputValue(),
      "in progress",
    );
    await btn("Earnings & tip").click();
    await btn("Submit earnings & mark completed").click();
    await page.getByText("1 remaining today · 2 finished").waitFor();
    assert.equal(submitted.notes, "NEW FIELD NOTE");
    assert.equal(submitted.jobId, "j0");
    await nav("Earnings");
    await btn("Retry statements").waitFor();
    assert.equal(await page.getByText("Casey Brown").count(), 0);
    await page.getByText("$74.85", { exact: true }).first().waitFor();
    await nav("Schedule");
    await btn("Next week").click();
    assert.equal(await btn("Next week").isDisabled(), true);
    await capture("week");
    role = "owner";
    await page.reload();
    await nav("Jobs");
    await page
      .getByText("Alex Rivera", { exact: true })
      .filter({ visible: true })
      .first()
      .waitFor();
    await capture("jobs");
    await nav("Calendar");
    await page.getByText("Test Employee", { exact: true }).first().waitFor();
    await capture("calendar");
    assert.equal(
      await page.getByText("Unassigned", { exact: true }).count(),
      0,
    );
    assert.deepEqual(errors, []);
    console.log("Passed at", w);
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
}
