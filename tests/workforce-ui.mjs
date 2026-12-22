import assert from "node:assert/strict";
import express from "express";
import { readFileSync } from "node:fs";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const app = express();
app.use(express.static("dist"));
const server = app.listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const source = process.env.HANDBOOK_TEST_FILE
  ? JSON.parse(readFileSync(process.env.HANDBOOK_TEST_FILE, "utf8"))
  : { protocol: "Sample protocol", policies: "Sample policies" };
const docs = ["protocol", "policies"].map((doc) => ({
  doc,
  title: doc === "protocol" ? "Employee Protocol" : "Employee Policies",
  body: source[doc],
  version: 1,
}));
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const width of [360, 1280]) {
    const page = await browser.newPage({
      viewport: { width, height: 800 },
      serviceWorkers: "block",
    });
    const errors = [],
      writes = [];
    page.setDefaultTimeout(5000);
    page.on("pageerror", (e) => errors.push(e.message));
    const user = {
      id: "one",
      name: "Test User",
      role: "owner",
      email: "sample@example.invalid",
    };
    const operations = {
      employees: [],
      earnings: [],
      contracts: [],
      payouts: [],
      assignments: [],
      reimbursements: [],
    };
    const mine = { today: "2026-12-21", entries: [], signatures: [], docs };
    await page.route("**/api/**", (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (req.method() !== "GET") writes.push(path);
      const response = {
        "/api/auth/session": { user },
        "/api/owner/operations": operations,
        "/api/workforce/signatures": [
          {
            id: "signature-one-protocol-1",
            title: "Sample employee signed Employee Protocol",
            detail: "Version 1 · 9:00 CT",
          },
        ],
        "/api/workforce/preview": mine,
        "/api/workforce/mine": mine,
        "/api/employee/bootstrap": {
          ...operations,
          employee: user,
          jobs: [],
          customers: [],
          solicitations: [],
        },
        "/api/employee/payroll": { statements: [] },
        "/api/owner/sales": {
          salesmen: [],
          commissions: [],
          notifications: [],
        },
        "/api/bootstrap": {
          jobs: [],
          customers: [],
          invoices: [],
          leads: [],
          expenses: [],
          servicePlans: [],
          reviews: [],
          solicitations: [],
          calendarEvents: [],
        },
      };
      return route.fulfill({ json: response[path] || {} });
    });
    const button = (name) =>
      page.getByRole("button", { name, exact: typeof name === "string" });
    try {
      await page.goto("http://127.0.0.1:" + server.address().port);
      await button("Open notifications").click();
      await page
        .getByText("Sample employee signed Employee Protocol")
        .waitFor();
      await button("Close notifications").last().click();
      await button("Open profile menu").click();
      await button("Business settings").click();
      await button(/Employee Preview/i).click();
      const dialog = page.getByRole("dialog", {
        name: "Employee Portal",
        exact: true,
      });
      await dialog.waitFor();
      async function navigate(name) {
        if (width < 1024) await button("Open navigation").click();
        await page
          .locator("nav")
          .getByRole("button", { name, exact: true })
          .click();
        await page
          .getByRole("heading", { name, exact: true, level: 1 })
          .waitFor();
      }
      const practiceMarkup = await dialog.innerHTML();
      assert.doesNotMatch(
        practiceMarkup,
        /Preview|View notifications|Practice only|Sign out/i,
      );
      assert.equal(await page.locator(".employee-preview-banner").count(), 0);
      await button("Close").click();
      await navigate("Employee Portal");
      await button(/^Employee Protocol/).click();
      await page.getByRole("dialog", { name: "Employee Protocol" }).waitFor();
      await button("← Both documents").click();
      assert.equal(await page.locator("dialog").count(), 0);
      await navigate("Home");
      await button("Notifications").click();
      await page.getByText("Signature required · Employee Protocol").waitFor();
      await button("Close notifications").click();
      for (const title of ["Employee Protocol", "Employee Policies"]) {
        await button("Notifications").click();
        assert.equal(
          await page.getByText(/Signature required ·/).count(),
          title === "Employee Protocol" ? 2 : 1,
        );
        await button(new RegExp("Signature required · " + title)).click();
        assert.equal(
          await page
            .locator("dialog")
            .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
          true,
        );
        assert.equal(
          await page.getByText(/End-of-Day Responsibilities/).count(),
          0,
        );
        await page.locator("dialog input[type=checkbox]").check();
        await page
          .locator("dialog input[name=signature]")
          .fill("Practice Name");
        await button("Sign " + title).click();
        await dialog.waitFor();
        if (title === "Employee Protocol") await button("Close").click();
      }
      assert.equal(await page.getByText(/Acknowledged/).count(), 2);
      assert.equal(await page.getByText(/Tyson signed/).count(), 0);
      await button("Close").click();
      await button("Notifications").click();
      assert.equal(await page.getByText(/Signature required ·/).count(), 0);
      await button("Close notifications").click();
      await navigate("Employee Portal");
      await page.getByText("Both documents acknowledged.").waitFor();
      await navigate("Home");
      await page.getByText("Tyson", { exact: true }).first().waitFor();
      assert.equal(
        await button("Request reimbursement").evaluate((el) =>
          el.nextElementSibling?.textContent.trim(),
        ),
        "Report time",
      );
      await button("Report time").click();
      await page
        .getByRole("dialog", { name: "Report time · " + mine.today })
        .waitFor();
      assert.equal(await page.locator("dialog input").count(), 1);
      await page.getByLabel("Total hours worked").fill("7.5");
      await button("Submit hours").click();
      await page.getByText(/Submitted · 7h 30m/).waitFor();
      await button("Close").click();
      await button("Open profile menu").click();
      await button("Return to owner").click();
      await button("Open profile menu").click();
      await button("Contractor preview").click();
      await page.getByText(/Contractor preview - changes/).waitFor();
      await button("Request reimbursement").waitFor();
      await page.getByText("Darnell", { exact: true }).first().waitFor();
      assert.equal(await button("Report time").count(), 0);
      if (width < 1024) await button("Open navigation").click();
      assert.equal(await button("Employee Portal").count(), 0);
      if (width < 1024) await button("Home").click();
      assert.deepEqual(
        writes.filter(
          (x) =>
            x.startsWith("/api/workforce") || x.startsWith("/api/employee"),
        ),
        [],
      );
      user.role = "employee";
      user.workerType = "employee";
      await page.reload();
      await page.getByText(/Please sign both/).waitFor();
      assert.equal(await dialog.innerHTML(), practiceMarkup);
      assert.equal(
        await page.locator("dialog").getByText("Report time").count(),
        0,
      );
      await button("Close").click();
      await button("Request reimbursement").waitFor();
      await button("Report time").click();
      await page.getByLabel("Total hours worked").fill("0");
      page.once("dialog", (dialog) => dialog.dismiss());
      await button("Submit hours").click();
      assert.ok(!writes.includes("/api/workforce/hours"));
      user.workerType = "contractor";
      await page.reload();
      await button("Request reimbursement").waitFor();
      assert.equal(await button("Report time").count(), 0);
      if (width < 1024) await button("Open navigation").click();
      assert.equal(await button("Employee Portal").count(), 0);
      if (width < 1024) await button("Home").click();
      assert.equal(await page.locator("dialog").count(), 0);
      assert.deepEqual(errors, []);
      console.log("Passed at " + width + "px");
    } catch (e) {
      console.error(
        errors,
        (await page.locator("body").innerText()).slice(0, 400),
      );
      throw e;
    }
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
