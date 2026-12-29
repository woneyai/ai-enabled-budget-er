import { test, expect } from "@playwright/test";

test("alternate monthly budgets can be saved, edited and selected without mixing limits", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const cats = ["Dining", "Rent", "Transfers", "Income"].map(name => ({
    id: name.toLowerCase(), slug: name.toLowerCase(), name,
  }));
  const existing = {
    id: "old", name: "Everyday", currency: "CAD", household_id: "home", mode: "flexible",
    revision: "initial", categories: [{ category_id: "dining", target: "100", actual: "125", remaining: "-25" }],
  };
  let writes = 0;
  let lists = 0;
  await page.route("**/v1/**", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://127.0.0.1:18127") return route.abort();
    switch (url.pathname) {
      case "/v1/users/me": return route.fulfill({ json: { id: "me", mfa_enabled: true } });
      case "/v1/households/": return route.fulfill({ json: [{ id: "home" }] });
      case "/v1/categories/": return route.fulfill({ json: cats });
      case "/v1/budgets/": lists++; return route.fulfill({ json: [existing] });
      case "/v1/budgets/old": return route.fulfill({ json: existing });
      case "/v1/budgets/plan": {
        const body = route.request().postDataJSON();
        writes++;
        expect(body.name).toBe("Winter");
        expect(body.budget_id).toBe(writes === 1 ? null : "new");
        expect(body.revision).toBe(writes === 1 ? null : "saved-1");
        expect(body.planned_amount).toBe(writes === 1 ? "150.00" : "200.00");
        const target = body.planned_amount;
        return route.fulfill({ json: {
          ...existing, ...body, id: "new", revision: "saved-" + writes,
          categories: [{ category_id: "dining", target, actual: "125", remaining: String(+target - 125) }],
        } });
      }
      default: return route.fulfill({ json: [] });
    }
  });
  await page.goto("/plan");
  const row = page.locator(".txn-row:not(.sk-row)");
  await expect(row).toContainText("25% over");
  await expect(row.getByRole("progressbar")).toHaveAttribute("data-tone", "danger");
  await page.getByRole("button", { name: "Create budget" }).click();
  const editor = page.getByRole("dialog");
  await expect(editor.getByRole("checkbox")).toHaveCount(2);
  await editor.getByLabel("Budget name").fill("Winter");
  await editor.getByRole("checkbox", { name: "Dining" }).check();
  await editor.getByLabel("Dining monthly limit").fill("150");
  await expect(editor.evaluate(el => el.scrollWidth <= el.clientWidth)).resolves.toBe(true);
  await editor.getByRole("button", { name: "Save budget" }).click();
  await expect(row.getByRole("progressbar")).toHaveAttribute("data-tone", "warning");
  await page.getByRole("button", { name: "Edit budget" }).click();
  await editor.getByLabel("Dining monthly limit").fill("200");
  await editor.getByRole("button", { name: "Save budget" }).click();
  await expect(row.getByRole("progressbar")).toHaveAttribute("data-tone", "positive");
  await expect(row).toContainText("62.5% used");
  const listsBeforeSwitch = lists;
  await page.getByLabel("View budget").selectOption("old");
  await expect(row).toContainText("25% over");
  expect(lists).toBe(listsBeforeSwitch);
  expect(writes).toBe(2);
  await page.getByRole("button", { name: "Pie", exact: true }).click();
  await expect(page.getByRole("heading", { name: /Bucket limits/ })).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true);
});

test("virtual savings use explicit adjustments with a balance check and exclusive views", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const goal = {
    id: "trip", household_id: "home", name: "Trip", currency: "CAD", priority: "medium", type: "save",
    status: "active", target_amount: "100.00", current_amount: "25.00", remaining: "75.00",
  };
  let writes = 0;
  await page.route("**/v1/**", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://127.0.0.1:18127") return route.abort();
    switch (url.pathname) {
      case "/v1/users/me": return route.fulfill({ json: { id: "me", mfa_enabled: true } });
      case "/v1/households/": return route.fulfill({ json: [{ id: "home" }] });
      case "/v1/goals/": return route.fulfill({ json: [goal] });
      case "/v1/goals/trip/contribute":
      case "/v1/goals/trip/release": {
        const { expected_amount, amount } = route.request().postDataJSON();
        expect(expected_amount).toBe(goal.current_amount);
        const delta = +amount * (url.pathname.endsWith("/release") ? -1 : 1);
        goal.current_amount = (+goal.current_amount + delta).toFixed(2);
        goal.remaining = (100 - +goal.current_amount).toFixed(2);
        writes++;
        return route.fulfill({ json: goal });
      }
      default: return route.fulfill({ json: [] });
    }
  });
  await page.goto("/goals");
  const card = page.locator(".goal-card");
  await expect(card).toContainText("25% funded");
  await card.getByLabel("Amount for Trip").fill("15");
  await card.getByRole("button", { name: "Record" }).click();
  await expect(card).toContainText("40% funded");
  await card.getByLabel("Adjustment for Trip").selectOption("release");
  await card.getByLabel("Amount for Trip").fill("50");
  await card.getByRole("button", { name: "Record" }).click();
  await expect(card).toContainText("Enter a positive amount");
  await card.getByLabel("Amount for Trip").fill("20");
  await card.getByRole("button", { name: "Record" }).click();
  await expect(card).toContainText("20% funded");
  expect(writes).toBe(2);
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true);
  await page.getByRole("button", { name: "Bar", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /Savings goal targets/ })).toBeVisible();
});
