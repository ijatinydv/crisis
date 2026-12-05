import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

// this checks every rendered state against the same wcag requirements
async function expectAccessible(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations).toEqual([]);
}

// this reaches controls with tab alone so interaction coverage cannot hide pointer barriers
async function tabTo(page: Page, target: Locator) {
  for (let index = 0; index < 60; index += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error("Target was not reachable by keyboard navigation");
}

// keeps the primary landmark and heading available to assistive technology
test("home route exposes a main landmark and page heading", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("main")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});

// verifies the supply workflow from reset through proposal persistence and a second reset
test("operator can review and approve a proposal, resume it, change demand, and reset on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByRole("main")).toBeVisible();
  await expect(page.getByRole("region", { name: "Stockout risk table" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    await page.evaluate(() => document.documentElement.clientWidth),
  );

  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("Reset the demo to its starting supply data?");
    await dialog.accept();
  });
  await page.getByRole("button", { name: "Reset demo data" }).click();
  await expect(page.getByRole("status")).toContainText("Demo reset to starting data.");

  const criticalCount = page.locator(".metric-critical .metric-value");
  await expect(criticalCount).not.toHaveText("0");
  const riskTable = page.getByRole("region", { name: "Stockout risk table" });
  await expect(riskTable.getByRole("cell", { name: "Critical", exact: true }).first()).toBeVisible();

  const approveButton = page.getByRole("button", { name: /^Approve transfer of / }).first();
  await expect(approveButton).toBeVisible();
  const proposalCard = page.locator(".transfer-card").filter({ has: approveButton }).first();
  const proposalText = await proposalCard.locator(".transfer-item").innerText();
  const amountMatch = proposalText.match(/([\d,]+)\s+units/i);
  expect(amountMatch, "proposal should show its proposed unit amount").not.toBeNull();
  const amount = Number(amountMatch![1].replaceAll(",", ""));
  const medicine = proposalText.split("·")[0].trim();
  const destination = await proposalCard.locator(".transfer-route strong").innerText();
  const destinationRisk = riskTable
    .getByRole("row")
    .filter({ hasText: destination })
    .filter({ hasText: medicine });
  const coverCell = destinationRisk.getByRole("cell").nth(3);
  const coverBeforeMatch = (await coverCell.innerText()).match(/([\d.]+)\s+days/i);
  expect(coverBeforeMatch, "destination risk row should show days of cover").not.toBeNull();
  const coverBefore = Number(coverBeforeMatch![1]);

  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain(`${amount} units of ${medicine}`);
    expect(dialog.message()).toContain(destination);
    expect(dialog.message()).toContain("simulated approval");
    await dialog.accept();
  });
  await approveButton.click();

  await expect(page.getByRole("status")).toContainText("Transfer simulated as approved.");
  const approvedCard = page
    .locator(".transfer-card")
    .filter({ hasText: medicine })
    .filter({ hasText: destination })
    .filter({ hasText: `${amount} units` });
  await expect(approvedCard.getByText("In Transit", { exact: true })).toBeVisible();
  await expect(approvedCard.locator(".transfer-item")).toContainText(`${amount} units`);
  const coverAfterMatch = (await coverCell.innerText()).match(/([\d.]+)\s+days/i);
  expect(coverAfterMatch, "approved inbound transfer should update destination cover").not.toBeNull();
  const coverAfter = Number(coverAfterMatch![1]);
  expect(coverAfter).toBeGreaterThan(coverBefore);

  await page.reload();
  const resumedCard = page
    .locator(".transfer-card")
    .filter({ hasText: medicine })
    .filter({ hasText: destination })
    .filter({ hasText: `${amount} units` });
  await expect(resumedCard.getByText("In Transit", { exact: true })).toBeVisible();
  await expect(resumedCard.locator(".transfer-item")).toContainText(`${amount} units`);
  const resumedRisk = page
    .getByRole("region", { name: "Stockout risk table" })
    .getByRole("row")
    .filter({ hasText: destination })
    .filter({ hasText: medicine });
  await expect(resumedRisk.getByRole("cell").nth(3)).toHaveText(new RegExp(`${coverAfter}\\s+days`));

  const slider = page.getByRole("slider", { name: /^Demand change/ });
  await slider.focus();
  for (const _ of Array(4)) await slider.press("ArrowRight");
  await expect(page.getByText("+40%", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Run demand scenario" }).click();
  await expect(page.getByRole("status")).toContainText("Demand scenario at 1.4× applied.");

  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("Reset the demo to its starting supply data?");
    await dialog.accept();
  });
  await page.getByRole("button", { name: "Reset demo data" }).click();
  await expect(page.getByRole("status")).toContainText("Demo reset to starting data.");
  await expect(criticalCount).not.toHaveText("0");
  await expect(riskTable.getByRole("cell", { name: "Critical", exact: true }).first()).toBeVisible();
  await expect(
    page
      .locator(".transfer-card")
      .filter({ hasText: medicine })
      .filter({ hasText: destination })
      .filter({ hasText: `${amount} units` })
      .getByRole("button", { name: new RegExp(`^Approve transfer of ${medicine} to ${destination}$`) }),
  ).toBeVisible();
});

// checks major dashboard sections and their accessibility tree names
test("dashboard sections expose useful landmarks, headings, and tables", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("region", { name: "Network at a glance" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Stockout risk table" })).toBeVisible();
  await expect(page.getByRole("complementary", { name: "Forecast model information" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Pressure-test demand" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Transfer proposals" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Expiry watch" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Procurement needs" })).toBeVisible();
  await expect(page.getByRole("table")).toHaveCount(2);

  const snapshot = await page.getByRole("main").ariaSnapshot();
  expect(snapshot).toContain('heading "Stockout watch"');
  expect(snapshot).toContain('heading "Procurement needs"');
});

// this confirms insulin proposals disclose only the finalized route constraint values
test("insulin proposal shows cold-chain capability and post-reservation route capacity", async ({ page }) => {
  const responsePromise = page.waitForResponse(
    (response) => response.url().endsWith("/api/simulate") && response.request().method() === "POST",
  );
  await page.goto("/");
  const response = await responsePromise;
  const payload = await response.json();
  const transport = payload.dashboard.transport_constraints;
  const insulin = transport.cold_chain_medicines[0];
  expect(insulin).toBeTruthy();
  const transfer = payload.dashboard.transfers.find((candidate: { medicine: string }) => candidate.medicine === insulin.name);
  expect(transfer).toBeTruthy();
  if (!transfer) throw new Error("Expected a proposal for the cold-chain medicine");
  const route = transport.routes.find(
    (candidate: { source: string; destination: string }) => candidate.source === transfer.source && candidate.destination === transfer.destination,
  );
  expect(route).toBeTruthy();
  if (!route) throw new Error("Expected transport metadata for the insulin proposal route");
  expect(route.cold_chain_available).toBe(true);

  const card = page.locator(".transfer-card").filter({ hasText: transfer.medicine }).filter({ hasText: transfer.destination });
  await expect(card.getByText("Cold-chain requirement: Required")).toBeVisible();
  await expect(card.getByText("Route cold-chain capability: Available")).toBeVisible();
  await expect(card.getByText(
    `Capacity remaining after pending and in-transit reservations: ${new Intl.NumberFormat("en").format(route.remaining_units)} of ${new Intl.NumberFormat("en").format(route.capacity_units)} units (${new Intl.NumberFormat("en").format(route.committed_units)} committed).`,
  )).toBeVisible();
});

// exercises every consequential action using visible focus and keyboard input only
test("operator can review, confirm, change demand, and reset with the keyboard", async ({ page }) => {
  await page.goto("/");

  const transfersLink = page.getByRole("link", { name: /^Transfers/ });
  await tabTo(page, transfersLink);
  await expect(transfersLink).toBeFocused();
  await expect(transfersLink).toHaveCSS("outline-width", "3px");
  await expect(transfersLink).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#transfers$/);

  const approveButton = page.getByRole("button", { name: /^Approve transfer of / }).first();
  await tabTo(page, approveButton);
  await expect(approveButton).toBeFocused();
  await expect(approveButton).toHaveCSS("outline-width", "3px");
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("simulated approval");
    await dialog.accept();
  });
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status")).toContainText("Transfer simulated as approved.");

  const demandSlider = page.getByRole("slider", { name: /^Demand change/ });
  await tabTo(page, demandSlider);
  await page.keyboard.press("ArrowRight");
  await expect(demandSlider).toHaveValue("1.1");

  const runScenario = page.getByRole("button", { name: "Run demand scenario" });
  await tabTo(page, runScenario);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status")).toContainText("Demand scenario at 1.1× applied.");

  const resetButton = page.getByRole("button", { name: "Reset demo data" });
  await tabTo(page, resetButton);
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("Reset the demo to its starting supply data?");
    await dialog.accept();
  });
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status")).toContainText("Demo reset to starting data.");
  await expect(page.getByRole("button", { name: /^Approve transfer of / }).first()).toBeVisible();
});

// keeps unavailable service feedback recoverable through the visible retry control
test("dashboard error state offers a working retry", async ({ page }) => {
  let failFirstRequest = true;
  await page.route("**/api/simulate", async (route) => {
    if (failFirstRequest) {
      failFirstRequest = false;
      await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
      return;
    }
    await route.continue();
  });

  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("Dashboard unavailable (503)");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("region", { name: "Network at a glance" })).toBeVisible();
});

// explains the api history boundary before the browser submits an invalid next action
test("action limit is clear and reset remains available", async ({ page }) => {
  const state = {
    demand_multiplier: 1,
    actions: Array.from({ length: 100 }, () => ({ action: "scenario", demand_multiplier: 1 })),
    origin_date: "2026-12-05",
  };
  const baselineResponsePromise = page.waitForResponse(
    (response) => response.url().endsWith("/api/simulate") && response.request().method() === "POST",
  );
  await page.goto("/");
  const baseline = await (await baselineResponsePromise).json();
  let seedLimitState = true;
  await page.route("**/api/simulate", async (route) => {
    const payload = {
      ...baseline,
      state: seedLimitState ? state : { demand_multiplier: 1, actions: [], origin_date: baseline.state.origin_date },
    };
    await route.fulfill({ json: payload });
  });
  await page.reload();
  await expect(page.getByRole("region", { name: "Network at a glance" })).toBeVisible();
  const seededState = await page.evaluate(() => JSON.parse(localStorage.getItem("fieldnote.session-state") ?? "{}"));
  expect(seededState.actions).toHaveLength(100);
  await page.getByRole("button", { name: "Run demand scenario" }).click();
  await expect(page.getByRole("alert")).toContainText("100-action limit");
  const resetButton = page.getByRole("button", { name: "Reset demo data" });
  await expect(resetButton).toBeEnabled();
  const savedState = await page.evaluate(() => JSON.parse(localStorage.getItem("fieldnote.session-state") ?? "{}"));
  expect(savedState.actions).toHaveLength(100);
  seedLimitState = false;
  page.once("dialog", async (dialog) => dialog.accept());
  await resetButton.click();
  await expect(page.getByRole("status")).toContainText("Demo reset to starting data.");
  const resetState = await page.evaluate(() => JSON.parse(localStorage.getItem("fieldnote.session-state") ?? "{}"));
  expect(resetState.actions).toHaveLength(0);
});

// guards the base dashboard and changed simulation state without suppressing axe findings
test("dashboard has no axe wcag 2 violations before or after interactive actions", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("region", { name: "Network at a glance" })).toBeVisible();
  await expectAccessible(page);

  page.once("dialog", async (dialog) => dialog.accept());
  await page.getByRole("button", { name: /^Approve transfer of / }).first().click();
  await expect(page.getByRole("status")).toContainText("Transfer simulated as approved.");
  await expectAccessible(page);

  await page.getByRole("slider", { name: /^Demand change/ }).focus();
  await page.keyboard.press("ArrowRight");
  await page.getByRole("button", { name: "Run demand scenario" }).click();
  await expect(page.getByRole("status")).toContainText("Demand scenario at 1.1× applied.");
  await expectAccessible(page);
});

// this preserves the server-issued seed through actions and requests a fresh seed on reset
test("guest simulation persists its server date and resets with empty action state", async ({ page }) => {
  const requests: Array<Record<string, unknown>> = [];
  await page.route("**/api/simulate", async (route) => {
    requests.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.continue();
  });
  await page.goto("/");
  await expect(page.locator(".metric-grid")).toBeVisible();
  const savedAfterLoad = await page.evaluate(() => JSON.parse(localStorage.getItem("fieldnote.session-state") ?? "{}"));
  expect(savedAfterLoad.origin_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  await page.locator("#demand-range").fill("1.1");
  await page.getByRole("button", { name: /Run demand scenario/ }).click();
  await expect(page.getByRole("status")).toContainText("Demand scenario at 1.1");
  const scenarioRequest = requests.find((state) => Array.isArray(state.actions) && state.actions.length === 1);
  expect(scenarioRequest?.origin_date).toBe(savedAfterLoad.origin_date);
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("new simulation date will be issued");
    await dialog.accept();
  });
  await page.getByRole("button", { name: "Reset demo data" }).click();
  await expect(page.getByRole("status")).toContainText("Demo reset to starting data.");
  expect(requests.at(-1)).toEqual({ demand_multiplier: 1, actions: [] });
  const savedAfterReset = await page.evaluate(() => JSON.parse(localStorage.getItem("fieldnote.session-state") ?? "{}"));
  expect(savedAfterReset.actions).toEqual([]);
  expect(savedAfterReset.origin_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
});

// this prevents replaying legacy decisions whose original simulation seed is unknown
test("legacy saved actions require an explicit reset before simulation", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("fieldnote.session-state", JSON.stringify({
    demand_multiplier: 1,
    actions: [{ action: "reject", transfer_id: "TR-1001" }],
  })));
  const requests: Array<Record<string, unknown>> = [];
  await page.route("**/api/simulate", async (route) => {
    requests.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.continue();
  });
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("original simulation date");
  await expect(page.getByRole("alert")).toContainText("old decisions will not be replayed");
  await expect(page.getByRole("button", { name: "Reset demo and start a new session" })).toBeVisible();
  expect(requests).toHaveLength(0);
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Reset demo and start a new session" }).click();
  await expect(page.getByRole("status")).toContainText("Demo reset to starting data.");
  expect(requests).toEqual([{ demand_multiplier: 1, actions: [] }]);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("fieldnote.session-state") ?? "{}"));
  expect(saved.actions).toEqual([]);
  expect(saved.origin_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
});

// this offers a safe reset path when the server reports a simulation state conflict
test("simulation conflict explains the server response and offers a confirmed reset", async ({ page }) => {
  let allowReset = false;
  let resetRequest: Record<string, unknown> | undefined;
  await page.route("**/api/simulate", async (route) => {
    if (!allowReset) {
      await route.fulfill({ status: 409, json: { detail: "Saved actions have no origin_date and cannot be replayed safely." } });
      return;
    }
    resetRequest = route.request().postDataJSON() as Record<string, unknown>;
    await route.continue();
  });
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("cannot be replayed safely");
  const reset = page.getByRole("button", { name: "Reset demo and start a new session" });
  await expect(reset).toBeVisible();
  allowReset = true;
  page.once("dialog", (dialog) => void dialog.accept());
  await reset.click();
  await expect(page.getByRole("status")).toContainText("Demo reset to starting data.");
  expect(resetRequest).toEqual({ demand_multiplier: 1, actions: [] });
});
