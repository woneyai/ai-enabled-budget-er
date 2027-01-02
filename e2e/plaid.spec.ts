import { expect, test, type Page } from "@playwright/test";

const script = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
const plaid = "/v1/connections/plaid";
const connect = "/connect?household=sample";
const bankName = "Tartan-Dominion Bank of Canada";

// The real wrapper is exercised. Neither the CDN nor a real Plaid endpoint is contacted.
const linkFixture = `
  window.linkEvents = [];
  window.Plaid = { create(config) {
    window.linkEvents.push("create");
    window.resumedOriginal = config.receivedRedirectUri === location.href
      && config.token === (location.search.includes("repair") ? "update" : "new");
    window.finishLoading = () => config.onLoad();
    window.cancel = () => config.onExit(null, {});
    window.expire = () => config.onExit({error_code: "INVALID_LINK_TOKEN"}, {});
    window.finish = () => config.onSuccess(config.token === "update" ? null : "public-fixture", {
      link_session_id: "session-fixture", accounts: [{name:"ignored"}], institution: {name:"ignored"}
    });
    return {
      open() { window.linkEvents.push("open"); },
      exit() { window.cancel(); },
      destroy() { window.linkEvents.push("destroy"); }
    };
  } };
`;

async function fixtures(page: Page) {
  const state = {
    mode: "test",
    oauth: false,
    mfa: true,
    status: "pending",
    linkFailure: "",
    saveFailure: "",
    scriptBlocked: false,
    scriptLoads: 0,
    verifications: 0,
    posts: [] as Array<{ path: string; body: unknown }>,
  };
  const bank = () => ({
    id: "bank", household_id: "sample", provider: "plaid", institution_name: bankName,
    status: state.status, last_synced_at: null,
  });
  await page.addInitScript(() => {
    if (location.hostname === "127.0.0.1") localStorage.setItem("woney.session", "1");
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.href === script) {
      state.scriptLoads++;
      if (state.scriptBlocked) return route.abort();
      return route.fulfill({ contentType: "text/javascript", body: linkFixture });
    }
    if (url.hostname !== "127.0.0.1") return route.abort();
    if (url.port !== "18127") return route.continue();
    const json = (value: unknown, status = 200) => route.fulfill({ json: value, status });
    const path = url.pathname;
    const body = request.postDataJSON();
    if (request.method() === "POST" && path.startsWith(plaid)) state.posts.push({ path, body });
    switch (path) {
      case "/healthz": return json({ plaid_mode: state.mode, flinks_mode: "disabled" });
      case "/v1/users/me": return json({ id: "me", display_name: "Maple", email: "fixture@example.test", mfa_enabled: state.mfa, plaid_live_allowed: true });
      case "/v1/households/": return json([{ id: "sample", name: "Maple household" }]);
      case "/v1/categories/": return json([]);
      case "/v1/categories/icons": return json({ icons: [], colors: [] });
      case "/v1/connections/": return json([bank()]);
      case "/v1/connections/bank/sync":
        state.status = "active";
        return json(bank());
      case "/v1/auth/mfa/bank":
        if (!/^\d{6}$/.test(body.code) || ++state.verifications === 1) {
          return json({ detail: "bank_code_invalid" }, 400);
        }
        state.linkFailure = "";
        return route.fulfill({ status: 204 });
      case plaid + "/link-resume":
      case plaid + "/link-token":
        if (state.linkFailure) return json({ detail: state.linkFailure }, state.linkFailure.startsWith("bank_") ? 403 : 503);
        return json({
          link_token: body.connection_id ? "update" : "new", update_mode: !!body.connection_id,
          ...(state.oauth ? { attempt_id: "attempt" } : {}),
        });
      case plaid:
      case plaid + "/sandbox":
      case plaid + "/bank/reauth-complete":
        if (state.saveFailure) return json({ detail: state.saveFailure }, 409);
        return json(bank(), 201);
      case plaid + "/bank/disconnect":
        state.status = "disconnected";
        return json(bank());
      default: return json({}, 404);
    }
  });
  return state;
}

const linkEvents = (page: Page) => page.evaluate<string[]>("window.linkEvents");
const agree = (page: Page) => page.getByRole("button", { name: "Agree and continue" }).click();
async function ready(page: Page) {
  await expect(page.getByRole("button", { name: "Preparing Link…" })).toBeDisabled();
  await page.waitForFunction("typeof window.finishLoading === 'function'");
  await page.evaluate("window.finishLoading()");
}

async function fits(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
}

test("prepares once, handles voluntary exit, saves once and manages the pending import", async ({ page }) => {
  const state = await fixtures(page);
  await page.setViewportSize({ width: 360, height: 810 });
  await page.goto(connect);
  await expect(page.getByText("Maple household")).toBeVisible();
  await expect(page.getByText(/simulated bank only/)).toBeVisible();
  expect(state.posts).toHaveLength(0);
  await fits(page);
  await agree(page);
  await ready(page);
  expect(await linkEvents(page)).toEqual(["create"]);
  const open = page.getByRole("button", { name: "Open Plaid Link" });
  await open.press("Enter");
  await page.evaluate("window.cancel()");
  await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
  await open.click();
  await page.evaluate("window.finish(); window.finish()");
  await expect(page).toHaveURL(/account#connections$/);
  await expect(page.getByText(/Transactions are still being prepared/)).toBeVisible();
  expect(await linkEvents(page)).toEqual(["create", "open", "open", "destroy"]);
  expect(state.posts).toEqual([
    { path: plaid + "/link-token", body: { household_id: "sample" } },
    { path: plaid, body: { household_id: "sample", public_token: "public-fixture", link_session_id: "session-fixture" } },
  ]);
  await fits(page);
  await page.getByRole("button", { name: "Sync", exact: true }).click();
  await expect(page.locator(".status-pill")).toHaveText("active");
  const disconnect = page.getByRole("button", { name: "Disconnect", exact: true });
  await disconnect.click();
  await expect(page.getByText(/keep your imported accounts/)).toBeVisible();
  await page.locator(".bank-row").getByRole("button", { name: "Cancel" }).click();
  expect(state.posts).toHaveLength(2);
  await disconnect.click();
  await page.getByRole("button", { name: "Confirm disconnect" }).click();
  await expect(page.locator(".status-pill")).toHaveText("disconnected");
  await expect(page.locator(".bank-row button")).toHaveCount(0);
  expect(state.posts.at(-1)).toEqual({ path: plaid + "/bank/disconnect", body: null });
});

test("Canadian sandbox shortcut uses only the household even if CDN is blocked", async ({ page }) => {
  const state = await fixtures(page);
  state.scriptBlocked = true;
  state.status = "error";
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(connect);
  await agree(page);
  await expect(page.getByRole("button", { name: "Reload page" })).toBeVisible();
  await expect(page.getByText(bankName)).toBeVisible();
  await fits(page);
  await page.getByRole("button", { name: "Add test bank" }).click();
  await expect(page.getByText(/Choose Sync to retry/)).toBeVisible();
  expect(state.posts.filter(({ path }) => !path.endsWith("link-token"))).toEqual([
    { path: plaid + "/sandbox", body: { household_id: "sample" } },
  ]);
});

test("a reauth response repairs the original connection without a new token exchange", async ({ page }) => {
  const state = await fixtures(page);
  state.status = "reauth";
  await page.goto(connect);
  await agree(page);
  await page.getByRole("button", { name: "Add test bank" }).click();
  await page.getByRole("link", { name: "Reconnect with Plaid" }).click();
  await expect(page).toHaveURL(/household=sample&reconnect=bank/);
  await agree(page);
  await ready(page);
  await expect(page.getByRole("button", { name: "Add test bank" })).toHaveCount(0);
  await page.getByRole("button", { name: "Reconnect with Plaid" }).click();
  state.status = "active";
  await page.evaluate("window.finish()");
  await expect(page).toHaveURL(/dashboard$/);
  expect(state.posts.slice(-2)).toEqual([
    { path: plaid + "/link-token", body: { household_id: "sample", connection_id: "bank" } },
    { path: plaid + "/bank/reauth-complete", body: {} },
  ]);
  expect(state.posts.some(({ path }) => path === plaid)).toBe(false);
});

test("live mode omits synthetic controls, retries expired tokens and directs duplicates to Account", async ({ page }) => {
  const state = await fixtures(page);
  state.mode = "live";
  await page.goto(connect);
  await expect(page.getByText(/Live banking requires a private household/)).toBeVisible();
  await agree(page);
  await ready(page);
  await expect(page.getByRole("button", { name: "Add test bank" })).toHaveCount(0);
  const open = page.getByRole("button", { name: "Open Plaid Link" });
  await open.click();
  await page.evaluate("window.expire()");
  await expect(page.locator("main").getByRole("alert")).toContainText("expired");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => linkEvents(page)).toEqual(["create", "open", "destroy", "create"]);
  await ready(page);
  state.saveFailure = "plaid_duplicate";
  await open.click();
  await page.evaluate("window.finish(); window.finish()");
  await expect(page.locator("main").getByRole("alert")).toContainText("already linked");
  await expect(page.getByRole("link", { name: "Review linked banks" })).toHaveAttribute("href", "/account#connections");
  expect(state.posts.filter(({ path }) => path === plaid)).toHaveLength(1);
});

test("requires authenticator enrollment before fetching the Plaid script", async ({ page }) => {
  const state = await fixtures(page);
  state.mode = "live";
  state.linkFailure = "bank_totp_required";
  await page.goto(connect);
  await agree(page);
  await expect(page.getByRole("link", { name: "Set up an authenticator" })).toHaveAttribute("href", "/account#security");
  expect(state.scriptLoads).toBe(0);
});

test("a fresh authenticator check precedes Plaid, including a rejected first attempt", async ({ page }) => {
  const state = await fixtures(page);
  state.mode = "live";
  state.linkFailure = "bank_mfa_required";
  await page.setViewportSize({ width: 360, height: 810 });
  await page.goto(connect);
  await agree(page);
  const verify = page.getByRole("button", { name: "Verify and continue" });
  await expect(verify).toBeDisabled();
  await fits(page);
  const first = page.getByRole("textbox", { name: "Digit 1 of 6" });
  for (const digit of ["0", "1"]) {
    await expect(first).toBeFocused();
    for (let n = 1; n <= 6; n++) {
      const input = page.getByRole("textbox", { name: `Digit ${n} of 6` });
      await expect(input).toBeFocused();
      await input.fill(digit);
    }
    expect(state.scriptLoads).toBe(0);
    await expect(verify).toBeEnabled();
    await verify.click();
    if (digit === "0") {
      await expect(page.locator("main").getByRole("alert")).toContainText("invalid or already used");
      await expect(first).toHaveValue("");
    }
  }
  await ready(page);
  expect(state.verifications).toBe(2);
  expect(state.scriptLoads).toBe(1);
  await page.getByRole("button", { name: "Open Plaid Link" }).click();
  await expect.poll(() => linkEvents(page)).toEqual(["create", "open"]);
});

test("MFA gates initialization and unexpected provider responses remain private", async ({ page }) => {
  const state = await fixtures(page);
  state.mfa = false;
  await page.goto(connect);
  await expect(page.getByText("Open Account security")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add test bank" })).toHaveCount(0);
  expect(state.posts).toHaveLength(0);
  state.mfa = true;
  state.linkFailure = "plaid_setup";
  await page.reload();
  await agree(page);
  await expect(page.locator("main").getByRole("alert")).toContainText("Plaid setup is incomplete");
  state.linkFailure = "";
  state.saveFailure = "internal-fixture-error";
  await page.getByRole("button", { name: "Try again" }).click();
  await ready(page);
  await page.getByRole("button", { name: "Open Plaid Link" }).click();
  await page.evaluate("window.finish()");
  await expect(page.locator("main").getByRole("alert")).toContainText("Check your linked banks");
  await expect(page.locator("body")).not.toContainText("internal-fixture-error");
  await expect(page.getByRole("button", { name: "Add test bank" })).toHaveCount(0);
});


for (const update of [false, true]) {
  test("resumes the same Plaid OAuth " + (update ? "repair" : "link") + " exactly once", async ({ page }) => {
    const state = await fixtures(page);
    state.mode = "live";
    state.oauth = true;
    await page.goto(connect + (update ? "&reconnect=bank" : ""));
    await agree(page);
    await ready(page);
    await page.getByRole("button", {name: update ? "Reconnect with Plaid" : "Open Plaid Link"}).click();
    await page.goto("/connect/plaid/return?oauth_state_id=" + (update ? "repair" : "initial"));
    await ready(page);
    await expect.poll(() => linkEvents(page)).toEqual(["create", "open"]);
    expect(await page.evaluate("window.resumedOriginal")).toBe(true);
    await page.evaluate("window.finish(); window.finish()");
    await expect(page).toHaveURL(/account#connections$/);
    expect(state.posts.map(row => row.path)).toEqual([
      plaid + "/link-token", plaid + "/link-resume", update ? plaid + "/bank/reauth-complete" : plaid,
    ]);
    expect(state.posts[1].body).toEqual({
      household_id: "sample", attempt_id: "attempt", ...(update ? {connection_id:"bank"} : {}),
    });
    expect(state.posts[2].body).toMatchObject({ attempt_id: "attempt" });
    expect(await page.evaluate(() => sessionStorage.getItem("woney.plaid.resume"))).toBeNull();
  });
}

test("an unsolicited Plaid return cannot start a new bank link", async ({ page }) => {
  const state = await fixtures(page);
  await page.goto("/connect/plaid/return?oauth_state_id=orphan");
  await expect(page.locator("main").getByRole("alert")).toContainText("expired");
  await expect(page.getByRole("link", { name: "Back to accounts" })).toBeVisible();
  expect(state.posts).toHaveLength(0);
});
