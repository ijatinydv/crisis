import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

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

// guards common accessible patterns on the rendered dashboard
test("home route has no axe wcag 2 accessibility violations", async ({ page }) => {
  await page.goto("/");
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations).toEqual([]);
});
