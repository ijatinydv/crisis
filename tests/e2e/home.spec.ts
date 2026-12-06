import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

// this checks every rendered state against the same wcag requirements
async function expectAccessible(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags([
      "wcag2a",
      "wcag2aa",
      "wcag21a",
      "wcag21aa",
      "wcag22aa",
    ])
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

// this supplies stable history data while exercising the dashboard api contract
async function mockConsumptionHistory(
  page: Page,
  options: {
    includeHistory?: boolean;
    malformedHistory?: boolean;
    malformedRisk?: boolean;
    unprojectedStockout?: boolean;
  } = {},
) {
  const includeHistory = options.includeHistory ?? true;
  const malformedHistory = options.malformedHistory ?? false;
  const malformedRisk = options.malformedRisk ?? false;
  const unprojectedStockout = options.unprojectedStockout ?? false;
  const history = [
    {
      id: "north|medicine-a",
      facility: "North Clinic",
      medicine: "Amoxicillin",
      daily_demand: 18,
      observations: [
        { date: "2026-04-01", quantity: 12 }, { date: "2026-04-02", quantity: 15 },
        { date: "2026-04-03", quantity: 14 }, { date: "2026-04-04", quantity: 20 },
        { date: "2026-04-05", quantity: 18 }, { date: "2026-04-06", quantity: 17 },
        { date: "2026-04-07", quantity: 23 }, { date: "2026-04-08", quantity: 19 },
        { date: "2026-04-09", quantity: 25 }, { date: "2026-04-10", quantity: 21 },
        { date: "2026-04-11", quantity: 24 }, { date: "2026-04-12", quantity: 16 },
        { date: "2026-04-13", quantity: 22 }, { date: "2026-04-14", quantity: 26 },
      ],
    },
    {
      id: "south|medicine-b",
      facility: "South Clinic",
      medicine: "Insulin",
      daily_demand: 6,
      observations: [
        { date: "2026-04-01", quantity: 4 }, { date: "2026-04-02", quantity: 6 },
        { date: "2026-04-03", quantity: 5 }, { date: "2026-04-04", quantity: 8 },
        { date: "2026-04-05", quantity: 7 }, { date: "2026-04-06", quantity: 6 },
        { date: "2026-04-07", quantity: 9 }, { date: "2026-04-08", quantity: 5 },
        { date: "2026-04-09", quantity: 10 }, { date: "2026-04-10", quantity: 6 },
        { date: "2026-04-11", quantity: 8 }, { date: "2026-04-12", quantity: 7 },
        { date: "2026-04-13", quantity: 9 }, { date: "2026-04-14", quantity: 11 },
      ],
    },
  ];
  const risks = [
    {
      id: "north|medicine-a", facility: "North Clinic", medicine: "Amoxicillin", stock: 60,
      daily_demand: 18, days_left: 3.3, stockout_date: "2026-04-18", status: "critical", explanation: "High simulated demand.",
    },
    {
      id: "south|medicine-b", facility: "South Clinic", medicine: "Insulin", stock: 42,
      daily_demand: 6, days_left: 7, stockout_date: "2026-04-22", status: "high", explanation: "Monitor upcoming need.",
    },
  ];

  await page.route("**/api/health", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await page.route("**/api/simulate", async (route) => {
    const requestState = route.request().postDataJSON() as { demand_multiplier?: number; actions?: unknown[] };
    const multiplier = requestState.demand_multiplier ?? 1;
    const currentRisks = risks.map((risk) => ({ ...risk, daily_demand: Number((risk.daily_demand * multiplier).toFixed(1)) }));
    const response = {
      state: { demand_multiplier: multiplier, actions: requestState.actions ?? [], origin_date: "2026-04-15" },
      dashboard: {
        as_of: "2026-04-15",
        summary: { facilities: 2, medicines: 2, critical: 1, expiring_units: 0 },
        risks: malformedRisk
          ? [{ id: "north|medicine-a" }]
          : unprojectedStockout
            ? currentRisks.map((risk, index) => index === 0 ? { ...risk, days_left: null, stockout_date: null } : risk)
            : currentRisks,
        expiry: [],
        transfers: [],
        transport_constraints: { cold_chain_medicines: [], routes: [] },
        procurement: [],
        model: {
          name: "Synthetic planning model",
          description: "A simulated demand estimate for testing.",
          validation: {
            method: "chronological holdout, final 14 days",
            observations: 224,
            mae: 1,
            training_mean_baseline_mae: 2,
            limitations: "Synthetic 84-day facility series; 14-day chronological holdout; not validated for operational use.",
          },
        },
        ...(includeHistory ? {
          consumption_history: malformedHistory
            ? [{ id: "north|medicine-a" }]
            : history.map((series) => ({
                ...series,
                daily_demand: currentRisks.find((risk) => risk.id === series.id)!.daily_demand,
              })),
        } : {}),
      },
      consumption_history: [{
        id: "root-only|wrong-series",
        facility: "Wrong root-level series",
        medicine: "Must not render",
        daily_demand: 999,
        observations: [{ date: "2026-04-14", quantity: 999 }],
      }],
    };
    await route.fulfill({ json: response });
  });
}

// keeps the primary landmark and heading available to assistive technology
test("home route exposes a main landmark and page heading", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("main")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});

// this checks the default critical series, visible units, historical table, and accessible chart text
test("consumption history defaults to critical demand and exposes its generated values accessibly", async ({ page }) => {
  await mockConsumptionHistory(page);
  await page.goto("/");

  const historyRegion = page.getByRole("region", { name: "Consumption history" });
  await expect(historyRegion).toBeVisible();
  await expect(historyRegion.getByText(/Most recent 14 days · held-out observations/)).toBeVisible();
  await expect(historyRegion.getByText(/not live facility data or model-training input/)).toBeVisible();
  await expect(historyRegion.getByText(/model trained on the preceding 70 days/)).toHaveCount(2);
  await expect(historyRegion.getByText(/Demand scenarios scale that estimate only; history stays unchanged/)).toBeVisible();
  const seriesSelect = page.getByLabel("Facility and medicine");
  await expect(seriesSelect).toHaveValue("north|medicine-a");
  await expect(seriesSelect.locator("option")).toHaveCount(2);
  await expect(historyRegion.getByRole("img", { name: /14 historical daily values from Apr 1 to Apr 14/ })).toBeVisible();
  await expect(historyRegion.locator(".consumption-bar-slot")).toHaveCount(14);
  await expect(historyRegion.getByText("Units per day", { exact: true })).toBeVisible();
  await expect(historyRegion.getByText("Historical simulated consumption", { exact: true })).toBeVisible();
  await expect(historyRegion.getByText("Seven-day average forecast summary", { exact: true })).toBeVisible();
  await expect(historyRegion.locator(".forecast-value")).toHaveText("18 units per day");

  await historyRegion.getByText("View historical values in a table").click();
  const historicalTable = historyRegion.getByRole("table", { name: "Historical consumption values" });
  await expect(historicalTable.getByRole("row")).toHaveCount(15);
  await expect(historicalTable.getByRole("row").nth(1).getByRole("cell").nth(0)).toHaveText("Apr 1");
  await expect(historicalTable.getByRole("row").nth(1).getByRole("cell").nth(1)).toHaveText("12");
  await expectAccessible(page);
});

// this verifies selection and scenario forecasts move while generated historical readings stay fixed
test("selected consumption history keeps its observations when a demand scenario changes", async ({ page }) => {
  await mockConsumptionHistory(page);
  const initialResponse = page.waitForResponse((response) => response.url().endsWith("/api/simulate") && response.request().method() === "POST");
  await page.goto("/");
  const initialPayload = await (await initialResponse).json();
  const historyRegion = page.getByRole("region", { name: "Consumption history" });
  await page.getByLabel("Facility and medicine").selectOption("south|medicine-b");
  await expect(historyRegion.getByRole("img", { name: /South Clinic, Insulin/ })).toBeVisible();
  await expect(historyRegion.locator(".forecast-value")).toHaveText("6 units per day");
  await historyRegion.getByText("View historical values in a table").click();
  const historicalTable = historyRegion.getByRole("table", { name: "Historical consumption values" });
  const historyBeforeScenario = await historicalTable.innerText();

  const slider = page.getByRole("slider", { name: /^Demand change/ });
  await slider.fill("1.4");
  const scenarioResponse = page.waitForResponse((response) => response.url().endsWith("/api/simulate") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Run demand scenario" }).click();
  const scenarioPayload = await (await scenarioResponse).json();
  const selectedResponse = scenarioPayload.dashboard.consumption_history.find((series: { id: string }) => series.id === "south|medicine-b");
  const matchingRisk = scenarioPayload.dashboard.risks.find((risk: { id: string }) => risk.id === "south|medicine-b");
  expect(selectedResponse.daily_demand).toBe(matchingRisk.daily_demand);
  expect(selectedResponse.daily_demand).not.toBe(initialPayload.dashboard.consumption_history.find((series: { id: string }) => series.id === "south|medicine-b").daily_demand);
  await expect(historyRegion.locator(".forecast-value")).toHaveText(`${selectedResponse.daily_demand} units per day`);
  expect(await historicalTable.innerText()).toBe(historyBeforeScenario);
  await expectAccessible(page);
});

// this keeps older api deployments informative without inventing a historical chart
test("older dashboard responses show an empty consumption history state", async ({ page }) => {
  await mockConsumptionHistory(page, { includeHistory: false });
  await page.goto("/");
  const historyRegion = page.getByRole("region", { name: "Consumption history" });
  await expect(historyRegion.getByText("No historical consumption data is available yet. Older dashboard responses may not include this section.")).toBeVisible();
  await expect(historyRegion.getByRole("img")).toHaveCount(0);
  await expectAccessible(page);
});

// this rejects malformed nested guest history before it can be shown as valid supply data
test("guest dashboard reports malformed nested consumption history", async ({ page }) => {
  await mockConsumptionHistory(page, { malformedHistory: true });
  await page.goto("/");

  await expect(page.getByRole("alert")).toContainText(
    "Dashboard response has invalid consumption history record 1",
  );
  await expect(page.getByRole("region", { name: "Consumption history" })).toHaveCount(0);
});

// this prevents required dashboard data from rendering partially when the api entry is malformed
test("guest dashboard fails closed on malformed required risk entries", async ({ page }) => {
  await mockConsumptionHistory(page, { malformedRisk: true });
  await page.goto("/");

  const error = page.getByRole("alert");
  await expect(error).toContainText("Could not update supply data.");
  await expect(error).toContainText("Dashboard response has invalid stockout risks record 1");
  await expect(page.getByRole("region", { name: "Network at a glance" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Stockout risk table" })).toHaveCount(0);
});

// this displays unavailable stockout projections without inventing dates or coverage
test("guest dashboard labels null stockout projections as not projected", async ({ page }) => {
  await mockConsumptionHistory(page, { unprojectedStockout: true });
  await page.goto("/");

  const northRisk = page
    .getByRole("region", { name: "Stockout risk table" })
    .getByRole("row")
    .filter({ hasText: "North Clinic" })
    .filter({ hasText: "Amoxicillin" });
  await expect(northRisk.getByRole("cell").nth(3)).toHaveText("Not projected");
  await expect(northRisk.getByRole("cell").nth(4)).toHaveText("Not projected");
});

// this keeps synthetic evaluation transparent without implying operational validation or accuracy
test("forecast evaluation labels the synthetic holdout and preserves its complete caveat", async ({ page }) => {
  await mockConsumptionHistory(page);
  await page.goto("/");
  const evaluation = page.getByRole("group", { name: "Synthetic model holdout evaluation metrics" });

  await expect(evaluation).toContainText("Synthetic holdout · 224 observations");
  await expect(evaluation).toContainText("synthetic holdout MAE: 1");
  await expect(evaluation).toContainText("Training-mean baseline MAE: 2");
  await expect(page.locator(".model-disclaimer")).toHaveText("Synthetic 84-day facility series; 14-day chronological holdout; not validated for operational use.");
  await expect(evaluation.locator(".validation-mark")).toHaveCount(0);
  await expect(page.getByText("Validation · 224 observations", { exact: true })).toHaveCount(0);
  await expectAccessible(page);
});

// this verifies the guest dashboard consumes history from the documented api envelope
test("guest api keeps consumption history nested inside the dashboard response", async ({ page }) => {
  const response = await page.request.post("http://127.0.0.1:8000/api/simulate", {
    data: { demand_multiplier: 1, actions: [] },
    headers: { Origin: "http://127.0.0.1:8000" },
  });
  expect(response.ok()).toBeTruthy();
  const payload = await response.json();
  expect(payload.state).toMatchObject({ demand_multiplier: 1, actions: [] });
  expect(Array.isArray(payload.dashboard.consumption_history)).toBeTruthy();
  expect(payload.consumption_history).toBeUndefined();

  await page.goto("/");
  await expect(page.getByRole("region", { name: "Consumption history" })).toBeVisible();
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
  await expectAccessible(page);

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

// this keeps corrupted guest decisions intact until the operator confirms a fresh session
test("corrupted guest session storage is preserved until a confirmed reset loads the dashboard", async ({ page }) => {
  const corruptedState = '{"demand_multiplier":0,"actions":[]}';
  await page.addInitScript(
    `localStorage.setItem("fieldnote.session-state", ${JSON.stringify(corruptedState)})`,
  );
  await page.goto("/");

  const error = page.getByRole("alert");
  await expect(error).toContainText("Saved demo state is invalid and was not replayed");
  await expect(page.getByRole("button", { name: "Reset demo and start a new session" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Network at a glance" })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("fieldnote.session-state"))).toBe(corruptedState);

  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("Saved simulated decisions will be cleared");
    await dialog.accept();
  });
  await page.getByRole("button", { name: "Reset demo and start a new session" }).click();
  await expect(page.getByRole("region", { name: "Network at a glance" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reset demo data" })).toBeVisible();

  const resetState = await page.evaluate(() => JSON.parse(localStorage.getItem("fieldnote.session-state") ?? "{}"));
  expect(resetState).toMatchObject({ demand_multiplier: 1, actions: [] });
  expect(resetState.origin_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
});

// this allows explicit recovery when the server rejects a saved future simulation date
test("server-rejected saved state offers a confirmed reset without discarding it first", async ({ page }) => {
  const savedState = JSON.stringify({ demand_multiplier: 1, actions: [], origin_date: "2099-01-01" });
  await page.addInitScript(`localStorage.setItem("fieldnote.session-state", ${JSON.stringify(savedState)})`);
  await page.goto("/");

  await expect(page.getByRole("alert")).toContainText("The server rejected the saved demo state");
  expect(await page.evaluate(() => localStorage.getItem("fieldnote.session-state"))).toBe(savedState);
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Reset demo and start a new session" }).click();
  await expect(page.getByRole("region", { name: "Network at a glance" })).toBeVisible();
  const resetState = await page.evaluate(() => JSON.parse(localStorage.getItem("fieldnote.session-state") ?? "{}"));
  expect(resetState).toMatchObject({ demand_multiplier: 1, actions: [] });
  expect(resetState.origin_date).not.toBe("2099-01-01");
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
