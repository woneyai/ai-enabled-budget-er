import { expect, test, type Page } from "@playwright/test";

const first = "a".repeat(64);
const second = "b".repeat(64);

/** Local synthetic households only. Every external resource is intercepted. */
async function setup(page: Page, base: string) {
  const state = {
    enabled: true as boolean | undefined, mode: "test", allowed: true as boolean | undefined, householdReads: [] as string[],
    creations: [] as string[], writes: [] as string[], provider: [] as string[],
    accounts: [{ id: "old", name: "Shared household" }, { id: "personal", name: "Maple household" }],
  };
  await page.addInitScript(() => localStorage.setItem("woney.session", "1"));
  await page.route("**/*", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === base) return route.continue();
    if (url.origin !== "http://127.0.0.1:18127") {
      state.provider.push(url.hostname);
      return route.abort();
    }
    const ok = (json: unknown) => route.fulfill({ json });
    const id = url.searchParams.get("household_id") ?? "";
    if (request.method() === "POST") state.writes.push(url.pathname);
    switch (url.pathname) {
      case "/healthz": return ok({ private_beta: true, bank_linking_enabled: state.enabled,
        statements_enabled: false, plaid_mode: state.mode, flinks_mode: "disabled" });
      case "/v1/users/me": return ok({ id: "test", display_name: "Sam", email: "sam@example.test", mfa_enabled: true, plaid_live_allowed: state.allowed });
      case "/v1/households/":
        if (request.method() === "POST") {
          const created = { id: "new", name: request.postDataJSON().name };
          state.creations.push(created.name);
          state.accounts.push(created);
          return ok(created);
        }
        return ok(state.accounts);
      case "/v1/connections/bank-target": return ok({ target: id === "personal" ? second : first });
      case "/v1/connections/":
        state.householdReads.push(id);
        return ok(["plaid", "flinks"].map(provider => ({
          id: provider, household_id: id, provider, status: "reauth", institution_name: provider + " fixture",
          bank_mode: "test",
        })));
      case "/v1/categories/": return ok([]);
      case "/v1/categories/icons": return ok({ icons: [], colors: [] });
      default: return route.fulfill({ status: 404, json: {} });
    }
  });
  return state;
}

test("private beta needs explicit opt-in and a provider mode before consent or a provider call", async ({page, baseURL}) => {
  const state = await setup(page, baseURL!);
  const methods = page.getByRole("group", { name: "Connection method" });
  state.enabled = undefined;
  await page.goto("/connect?tab=plaid");
  await expect(methods.getByRole("button")).toHaveText(["Sample bank", "Sample statement"]);
  state.enabled = true;
  await page.reload();
  await expect(methods.getByRole("button")).toHaveText(["Sample bank", "Sample statement", "Plaid"]);
  await expect(page.getByText("Shared household")).toBeVisible();
  await expect(page.getByRole("button", { name: "Agree and continue" })).toBeVisible();
  expect(state.provider).toEqual([]);
  expect(state.writes).toEqual([]);
  await page.goto("/account#connections");
  await expect(page.getByRole("link", { name: "Reconnect with Plaid" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Reconnect with Flinks" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Disconnect", exact: true })).toHaveCount(2);
});

test("live Plaid is hidden without explicit account access even from a direct link", async ({page, baseURL}) => {
  const state = await setup(page, baseURL!);
  state.mode = "live";
  for (const allowed of [false, undefined]) {
    state.allowed = allowed;
    await page.goto("/connect?tab=plaid");
    await expect(page.getByRole("group", {name: "Connection method"}).getByRole("button")).toHaveText(["Sample bank", "Sample statement"]);
    await expect(page.getByRole("button", {name: "Agree and continue"})).toHaveCount(0);
    await page.goto("/account#connections");
    await expect(page.getByRole("link", {name: "Reconnect with Plaid"})).toHaveCount(0);
  }
  expect(state.provider).toEqual([]);
  expect(state.writes).toEqual([]);
});

test("mismatched and missing mobile destinations cannot start a provider or expose bank management", async ({page, baseURL}) => {
  const state = await setup(page, baseURL!);
  await page.goto("/connect?tab=plaid&mobile=1#target=" + "c".repeat(64));
  await expect(page.locator("main").getByRole("alert")).toContainText("couldn’t match");
  await expect(page.getByRole("button", { name: "Agree and continue" })).toHaveCount(0);
  await page.goto("/account?mobile=1");
  await expect(page.locator("main").getByRole("alert")).toContainText("couldn’t match");
  expect(state.householdReads).toEqual([]);
  expect(state.provider).toEqual([]);
  expect(state.writes).toEqual([]);
});

test("a mobile handoff requires confirmation before switching and keeps that household for bank management", async ({page, baseURL}) => {
  const state = await setup(page, baseURL!);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/connect?tab=plaid&mobile=1#target=" + second);
  await expect(page.getByText("Maple household")).toBeVisible();
  await expect(page.getByRole("button", { name: "Agree and continue" })).toHaveCount(0);
  await page.getByRole("button", { name: "Switch household" }).click();
  await expect(page.getByRole("button", { name: "Agree and continue" })).toBeVisible();
  await expect(page.getByText("Maple household")).toBeVisible();
  await page.goto("/account?mobile=1#target=" + second);
  await expect(page.getByLabel("Choose a household")).toHaveValue("personal");
  await expect(page.getByRole("link", { name: "Reconnect with Plaid" })).toBeVisible();
  expect([...new Set(state.householdReads)]).toEqual(["personal"]);
  await page.getByLabel("Choose a household").selectOption("old");
  await page.getByRole("button", { name: "Switch household" }).click();
  await expect(page.getByText("Shared household")).toBeVisible();
  expect(state.writes).toEqual([]);
});

test("creating a personal household requires explicit confirmation and uses it on reload", async ({page, baseURL}) => {
  const state = await setup(page, baseURL!);
  state.mode = "live";
  await page.goto("/account#households");
  await page.getByText("Create a personal household", { exact: true }).click();
  await page.getByLabel("Household name").fill("Only mine");
  expect(state.creations).toEqual([]);
  await page.getByRole("button", { name: "Create and switch" }).click();
  await expect(page.getByRole("button", { name: "Agree and continue" })).toBeVisible();
  await expect(page.getByText("Only mine")).toBeVisible();
  await page.reload();
  await expect(page.getByText("Only mine")).toBeVisible();
  expect(state.creations).toEqual(["Only mine"]);
});
