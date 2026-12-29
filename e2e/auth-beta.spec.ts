import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

const identityScript = "https://accounts.google.com/gsi/client";

// Exercise provider handoffs without opening real sign-in pages, sending mail
// or collecting any user details. The identity SDK fixture validates its setup.
async function fixture(page: Page, baseURL: string) {
  const state = { apple: false, open: true, totp: false, google: 0, handoff: 0, activation: 0, sdk: 0, external: 0,
    silentButton: false, skipPrompt: false, redirect: false, linked: false, offerLink: false };
  const client = "test.apps.googleusercontent.com";
  const serverNonce = randomUUID();
  const appleState = "apple:" + randomUUID();
  const appleCallback = baseURL + "/login/oauth/callback";
  const googleState = "google:" + randomUUID();
  const googleLink = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  googleLink.searchParams.set("state", googleState);
  googleLink.searchParams.set("redirect_uri", appleCallback);
  const appleLink = new URL("https://appleid.apple.com/auth/authorize");
  appleLink.searchParams.set("state", appleState);
  appleLink.searchParams.set("redirect_uri", appleCallback);
  const challenge = () => ({
    mfa_required: true, challenge_token: randomUUID(), expires_in_seconds: 300,
    can_link_google: state.offerLink,
    primary_method: state.totp ? "totp" : "email", totp_available: state.totp,
  });
  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === baseURL) return route.continue();
    if (state.redirect && url.href === googleLink.href) {
      const returned = new URL(appleCallback);
      returned.searchParams.set("state", googleState);
      returned.searchParams.set("code", randomUUID());
      return route.fulfill({ contentType: "text/html", body: `<a href="${returned.href}">Choose synthetic Google account</a>` });
    }
    if (state.apple && url.href === appleLink.href) {
      return route.fulfill({ contentType: "text/html", body: `
        <form method="post" action="${appleCallback}">
          <input type="hidden" name="state" value="${appleState}">
          <input type="hidden" name="code" value="${randomUUID()}">
          <button>Approve synthetic Apple sign-in</button>
        </form>` });
    }
    if (url.href === identityScript) {
      state.sdk++;
      return route.fulfill({ contentType: "application/javascript", body: `
        let config;
        window.google = { accounts: { id: {
          initialize(options) { config = options; },
          renderButton(host, options) {
            if (config.nonce !== "${serverNonce}" || config.client_id !== "${client}" || config.ux_mode !== "popup" || config.use_fedcm_for_button !== false) return;
            const button = document.createElement("button");
            button.textContent = "Synthetic provider";
            button.style.width = options.width + "px";
            button.onclick = () => {
              options.click_listener();
              if (!${state.silentButton}) config.callback({ credential: crypto.randomUUID() });
            };
            host.appendChild(button);
          },
          prompt(notify) {
            if (${state.skipPrompt}) return notify({ isSkippedMoment: () => true });
            const response = { credential: crypto.randomUUID() };
            config.callback(response);
            config.callback(response);
          }
        } } };
      ` });
    }
    if (url.origin !== "http://127.0.0.1:18127") {
      state.external++;
      return route.abort();
    }
    const json = (body: unknown, status = 200) => route.fulfill({ json: body, status });
    switch (url.pathname) {
      case "/v1/auth/oauth/providers":
        return json({ email_signup_available: state.open, providers: [
          { id: "google", name: "Google", enabled: true, client_id: state.redirect ? null : client, auth_url: state.redirect ? googleLink.href : null },
          { id: "apple", name: "Apple", enabled: state.apple, auth_url: state.apple ? appleLink.href : null },
        ] });
      case "/v1/auth/register": return json({ id: "demo" }, 201);
      case "/v1/auth/login":
      case "/v1/auth/mfa/resend": return json(challenge());
      case "/v1/auth/oauth/apple/callback": {
        const data = request.postDataJSON();
        if (data.state !== appleState || !data.code || data.redirect_uri !== appleCallback) return json({}, 400);
        return json(challenge());
      }
      case "/v1/auth/oauth/google/nonce": return json({ nonce: serverNonce, client_id: client, email_signup_available: state.open });
      case "/v1/auth/oauth/google/callback": {
        const data = request.postDataJSON();
        if (!state.redirect || data.state !== googleState || !data.code || data.redirect_uri !== appleCallback) return json({}, 400);
        state.google++;
        return json(challenge());
      }
      case "/v1/auth/oauth/google/id-token": {
        if (!request.postDataJSON().credential || request.method() !== "POST") return json({}, 400);
        state.google++;
        if (state.linked && !state.totp && !request.postDataJSON().mobile) {
          return json({ access_token: randomUUID(), token_type: "bearer", refresh_token: "" });
        }
        return json(challenge());
      }
      case "/v1/auth/oauth/handoff":
        if (!request.postDataJSON().challenge_token) return json({}, 400);
        state.handoff++;
        return json({ pairing_code: randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase(), expires_in_seconds: 120 });
      case "/v1/auth/mfa/verify": return json({ access_token: randomUUID(), token_type: "bearer" });
      case "/v1/auth/mfa/enroll": return json({ secret: randomUUID(), otpauth_uri: "otpauth://totp/Woney?secret=" + randomUUID() });
      case "/v1/auth/mfa/activate":
        if (++state.activation === 1) return json({ detail: "Invalid code" }, 400);
        return json({ recovery_codes: [randomUUID().slice(0, 8)] });
      default: return json([]);
    }
  });
  return state;
}

test("closed signup leaves existing sign-in available and hides unconfigured providers", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.open = false;
  await page.goto("/register");
  await expect(page.getByRole("heading", { name: "Private beta" })).toBeVisible();
  await expect(page.getByLabel("Password", { exact: true })).toHaveCount(0);
  await page.getByRole("link", { name: "Go to sign in" }).click();
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue with Apple" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Create account" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Create account" })).toBeDisabled();
  await expect(page.locator("#email")).toBeEditable();
  expect(state.sdk).toBe(0);
});

test("Google pairing survives a 40-second cold start on a narrow phone", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.clock.install();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/v1/auth/oauth/providers", async route => {
    await pending;
    await route.fallback();
  });
  const requested = page.waitForRequest("**/v1/auth/oauth/providers");
  await page.goto("/login/google?mobile=1&intent=login");
  await requested;
  await page.clock.fastForward(40_000);
  await expect(page.getByRole("status")).toContainText("Still connecting");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  release();
  await expect(page.getByRole("button", { name: "Synthetic provider" })).toBeVisible();
  expect(state.sdk).toBe(1);
  expect(state.external + state.google).toBe(0);
});

test("sign-in options recover in place after a failed cold start without losing email", async ({ page, baseURL }, testInfo) => {
  const state = await fixture(page, baseURL!);
  state.open = false;
  await page.setViewportSize({ width: 350, height: 750 });
  await page.emulateMedia({ colorScheme: "dark" });
  let attempts = 0;
  await page.route("**/v1/auth/oauth/providers", route => ++attempts <= 2
    ? route.fulfill({ status: 503, json: {} }) : route.fallback());
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill("maple@example.com");
  const retry = page.getByRole("button", { name: "Retry sign-in options" });
  await expect(retry).toBeVisible();
  expect(attempts).toBe(2);
  await expect(page.getByRole("link", { name: "Create account" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  if (process.env.WONEY_QA_PREVIEW) await page.screenshot({ path: testInfo.outputPath("retry.png") });
  await retry.press("Enter");
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible();
  await expect(page.getByLabel("Email", { exact: true })).toHaveValue("maple@example.com");
  await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
  expect(attempts).toBe(3);
  expect(state.google + state.external).toBe(0);
});

test("an unavailable registration check can be retried without allowing a signup", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.open = false;
  await page.route("**/v1/auth/oauth/providers", route => route.fulfill({ json: [] }), { times: 1 });
  await page.goto("/register");
  await page.getByLabel("Full name").fill("Maple");
  await page.locator("#email").fill("maple@example.com");
  await page.locator("#password").fill(randomUUID() + "Z9!");
  await expect(page.getByRole("button", { name: "Create account" })).toBeDisabled();
  await page.getByRole("button", { name: "Retry sign-in options" }).click();
  await expect(page.getByRole("heading", { name: "Private beta" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create account" })).toHaveCount(0);
});

test("the password checklist updates in place and a rejected reuse can be corrected", async ({ page, baseURL }) => {
  await fixture(page, baseURL!);
  let attempts = 0;
  await page.route("**/v1/auth/password-reset/confirm", route => ++attempts === 1
    ? route.fulfill({ status: 409, json: {} }) : route.fulfill({ status: 204 }));
  await page.goto("/reset-password#token=" + randomUUID());
  const first = page.getByLabel("New password", { exact: true });
  const second = page.getByLabel("Confirm password", { exact: true });
  const save = page.getByRole("button", { name: "Update password" });
  const checks = page.getByRole("list", { name: "Password requirements" });
  const met = checks.locator('[data-met="true"]');
  await expect(checks).toBeVisible();
  await expect(page).toHaveURL("/reset-password");
  await expect(met).toHaveCount(0);
  await first.fill("Short1");
  await expect(met).toHaveCount(1);
  await expect(save).toBeDisabled();
  for (let n = 0; n < 2; n++) {
    const value = randomUUID() + "Z9!";
    await first.fill(value);
    await expect(met).toHaveCount(2);
    await second.fill(value);
    await expect(met).toHaveCount(3);
    await save.click();
    if (!n) await expect(page.getByRole("main").getByRole("alert")).toContainText("haven’t used");
  }
  await expect(page.getByRole("heading", { name: "Password updated" })).toBeVisible();
  expect(attempts).toBe(2);
});

test("registration verifies email, then enrolls an authenticator locally and protects recovery codes", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await page.setViewportSize({ width: 350, height: 785 });
  await page.goto("/register");
  await page.getByLabel("Full name").fill("Maple");
  await page.locator("#email").fill("maple@example.com");
  await page.locator("#password").fill(randomUUID() + "Z9!");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("button", { name: "Use recovery code" })).toHaveCount(0);
  await page.getByRole("button", { name: "Resend email code" }).click();
  for (let n = 0; n < 6; n++) await page.locator(".otp-digit").nth(n).fill(String(n));
  await page.getByRole("button", { name: "Add authenticator app" }).click();
  await expect(page.getByRole("img", { name: "Authenticator setup QR code" })).toBeVisible();
  await page.getByText("Show manual setup key").click();
  await expect(page.locator("#mfa-secret")).toBeVisible();
  await page.locator("#mfa-code").fill(Array.from({ length: 6 }, (_, n) => n).join(""));
  await page.locator("#mfa-code").press("Enter");
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  await expect(page.locator("#mfa-code")).toBeEmpty();
  await page.locator("#mfa-code").fill(Array.from({ length: 6 }, (_, n) => n + 1).join(""));
  await page.getByRole("button", { name: "Confirm authenticator" }).click();
  await expect(page.getByRole("list", { name: "Recovery codes" })).toBeVisible();
  await expect(page.locator("#mfa-secret")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(state.sdk + state.external).toBe(0);
});

test("Google is immediately actionable during cold start and redirects without a Woney chooser", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.redirect = true;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/v1/auth/oauth/providers", async route => {
    await pending;
    await route.fallback();
  });
  await page.goto("/login");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await expect(page.getByRole("button", { name: "Cancel" })).toBeVisible();
  release();
  await page.getByRole("link", { name: "Choose synthetic Google account" }).click();
  await expect(page).toHaveURL("/login/mfa");
  expect(state.sdk + state.external).toBe(0);
  expect(state.google).toBe(1);
});

test("linked Google account goes straight to Home with no email or second confirmation", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.linked = true;
  // Stop at the navigation so this test needs no personal dashboard data.
  await page.route(baseURL + "/dashboard", route => route.fulfill({ contentType: "text/html", body: "<h1>Home</h1>" }));
  await page.goto("/login");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await expect(page).toHaveURL("/dashboard");
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  expect(state.google).toBe(1);
  expect(state.handoff + state.external).toBe(0);
});

for (const optIn of [false, true]) {
  test("linking Google is optional and submitted with fresh verification, opt-in " + optIn, async ({ page, baseURL }) => {
    const state = await fixture(page, baseURL!);
    state.offerLink = true;
    await page.setViewportSize({ width: 350, height: 790 });
    const choices: boolean[] = [];
    await page.route("**/v1/auth/mfa/verify", route => {
      choices.push(route.request().postDataJSON().link_google === true);
      return route.fulfill({ status: 401, json: { detail: "Invalid code" } });
    });
    await page.goto("/login");
    await page.getByRole("button", { name: "Continue with Google" }).click();
    const choice = page.getByRole("checkbox", { name: "Link this Google account" });
    await expect(choice).not.toBeChecked();
    if (optIn) await choice.check();
    for (let i = 0; i < 6; i++) await page.locator(".otp-digit").nth(i).fill(String(i));
    expect(choices).toEqual([]);
    await page.getByRole("button", { name: optIn ? "Verify and link Google" : "Verify", exact: true }).click();
    await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
    expect(choices).toEqual([optIn]);
    await page.getByRole("button", { name: "Resend email code" }).click();
    await expect(choice).not.toBeChecked();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  });
}

test("Google popup runs on a separate document and a TOTP account stays on authenticator or recovery", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.totp = true;
  await page.goto("/login");
  const document = page.waitForResponse(r => new URL(r.url()).pathname === "/login/google" && r.request().isNavigationRequest());
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const policy = (await document).headers();
  expect(policy["cross-origin-opener-policy"]).toBe("same-origin-allow-popups");
  expect(policy["content-security-policy"]).toContain(identityScript);
  await expect(page).toHaveURL("/login/mfa");
  await expect(page.locator("script[src*='accounts.google.com']")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /email/i })).toHaveCount(0);
  await page.getByRole("button", { name: "Use recovery code" }).click();
  await expect(page.getByLabel("Recovery code", { exact: true })).toBeEditable();
  expect(state.google).toBe(1);
  expect(state.handoff).toBe(0);
});

test("mobile Google pairing is issued once without any secrets in navigation", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await page.setViewportSize({ width: 320, height: 735 });
  await page.goto("/login/google?mobile=1&intent=login");
  await page.getByRole("button", { name: "Synthetic provider" }).click();
  await expect(page).toHaveURL("/login/pair");
  await expect(page.getByLabel("Pairing code", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.reload();
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  expect(state.handoff).toBe(1);
  expect(state.google).toBe(1);
});

test("a silent Google window gives feedback and Continue can finish once without reloading", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.silentButton = true;
  await page.clock.install();
  await page.goto("/login/google?intent=login");
  await expect(page.getByText("Start again", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Synthetic provider" }).click();
  await expect(page.getByRole("status")).toHaveText("Waiting for Google…");
  await page.clock.fastForward(8_100);
  await expect(page.getByRole("status")).toContainText("Allow pop-ups");
  const proceed = page.getByRole("button", { name: "Continue", exact: true });
  await proceed.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/login/mfa");
  expect(state.google).toBe(1);
  expect(state.sdk).toBe(1);
  expect(state.external).toBe(0);
});

test("a dismissed Google prompt keeps the account button usable and preserves mobile intent", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.skipPrompt = true;
  await page.goto("/login/google?mobile=1&intent=login&prompt=1");
  const account = page.getByRole("button", { name: "Synthetic provider" });
  const back = page.getByRole("link", { name: "Back to sign in" });
  await expect(back).toHaveAttribute("href", "/login?mobile=google&intent=login");
  for (const width of [1493, 320, 390]) {
    await page.setViewportSize({ width, height: 810 });
    await expect.poll(async () => {
      const [a, c] = await Promise.all([account.boundingBox(), back.boundingBox()]);
      return !!a && !!c && Math.abs(c.x + c.width / 2 - (a.x + a.width / 2)) <= 1 &&
        c.height >= 44 && a.x >= 0 && a.x + a.width <= width;
    }).toBe(true);
  }
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
  expect(state.google).toBe(0);
  await account.click();
  await expect(page).toHaveURL("/login/pair");
  await expect(page.getByLabel("Pairing code", { exact: true })).toBeVisible();
  expect(state.handoff).toBe(1);
});

test("Google credential failure offers an explicit fresh attempt and closed signup stays closed", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await page.route("**/oauth/google/id-token", route => route.fulfill({ status: 401, json: {} }), { times: 1 });
  await page.goto("/login/google");
  await page.getByRole("button", { name: "Synthetic provider" }).click();
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByRole("button", { name: "Synthetic provider" }).click();
  await expect(page).toHaveURL("/login/mfa");
  expect(state.sdk).toBe(2);
  state.open = false;
  await page.goto("/login/google?intent=signup");
  await expect(page.locator("main").getByRole("alert")).toContainText("paused");
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
  expect(state.sdk).toBe(2);
});

test("leaving the Google chooser idle expires the nonce without sending a code", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await page.clock.install();
  await page.goto("/login/google");
  await expect(page.getByRole("button", { name: "Synthetic provider" })).toBeVisible();
  await page.clock.fastForward(601_000);
  await expect(page.locator("main").getByRole("alert")).toContainText("expired");
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
  expect(state.google).toBe(0);
});

test("Apple form POST resolves in the original tab and hands off to phone verification", async ({ page, baseURL }) => {
  // Next middleware canonicalizes loopback hosts to localhost when redirecting.
  // Start on that origin to keep the same tab's return state and secure cookie.
  const origin = baseURL!.replace("127.0.0.1", "localhost");
  const state = await fixture(page, origin);
  state.apple = true;
  await page.goto(origin + "/login?mobile=apple&intent=login");
  await page.getByRole("button", { name: "Continue with Apple" }).click();
  await page.getByRole("button", { name: "Approve synthetic Apple sign-in" }).click();
  await expect(page).toHaveURL(origin + "/login/pair");
  await expect(page.getByLabel("Pairing code", { exact: true })).toBeVisible();
  expect(state.handoff).toBe(1);
  expect(state.google).toBe(0);
});
