import { expect, test } from "@playwright/test";
import type { MessageResponse } from "@woney/api-client";

for (const [width, colorScheme] of [[1360, "light"], [375, "dark"]] as const) {
  test("assistant delivery and recovery at " + width + "px", async ({ page }) => {
    await page.setViewportSize({ width, height: 860 });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const clientErrors: string[] = [];
    page.on("pageerror", (error) => clientErrors.push(error.message));
    let owner = "test-owner";
    let created = 0;
    let mode = "ok";
    const posted: string[] = [];
    const history: MessageResponse[] = [];
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });

    await page.route("**/v1/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== "http://127.0.0.1:18127") return route.abort();
      const result = (json: unknown, status = 200) => route.fulfill({ json, status });
      if (url.pathname === "/v1/users/me") {
        return result({ id: owner, mfa_enabled: true, display_name: "Example" });
      }
      if (url.pathname === "/v1/households/") {
        return result([{ id: "demo", name: "Example household" }]);
      }
      if (url.pathname === "/v1/assistant/settings") return result({ enabled: true, available: true, provider: "openai", generated_chat: true });
      if (url.pathname === "/v1/assistant/conversations") {
        if(request.method()==="GET") return result(created&&owner==="test-owner"?[{id:"chat-1",household_id:"demo",title:"Balances"}]:[]);
        return result({ id: "chat-" + ++created, household_id: "demo" }, 201);
      }
      if (url.pathname.endsWith("/messages")) {
        if (request.method() === "GET") return result(history);
        const question = request.postDataJSON().message;
        posted.push(question);
        if (mode === "reject") return result({ detail: "Please try again." }, 422);
        if (mode === "unknown") return route.abort();
        if (posted.length === 1) await pending;
        const reply = {
          id: "r" + posted.length,
          role: "assistant",
          content: "Net worth by currency\n$1,500.00 CAD\n$410.00 USD",
          tool_name: null,
        };
        history.push({ id: "q" + posted.length, role: "user", content: question, tool_name: null }, reply);
        return mode === "lost" ? route.abort() : result(reply);
      }
      return result({}, 404);
    });

    await page.goto("/assistant");
    const input = page.getByRole("textbox", { name: "Your question" });
    const log = page.getByRole("log");
    await expect(input).toBeVisible();
    expect(created).toBe(0);
    await page.getByRole("button", { name: /thinking about moving out/i }).click();
    await expect(input).toBeFocused();
    await input.press("Shift+Enter");
    await input.pressSequentially("Please explain.");
    await input.press("Enter");
    await expect.poll(() => posted.length).toBe(1);
    await input.press("Enter");
    release();
    await expect(log).toContainText("1,500.00 CAD");
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("\n");
    expect(created).toBe(1);

    mode = "reject";
    await input.fill("How much did I spend on groceries?");
    await input.press("Enter");
    await expect(page.getByRole("alert").filter({ hasText: /try again/i })).toBeVisible();
    await expect(input).toHaveValue("How much did I spend on groceries?");

    mode = "lost"; // Server saved the reply but the browser missed it.
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await expect(log).toContainText("groceries");
    expect(posted).toHaveLength(3);
    await page.reload();
    await expect(log).toContainText("groceries");
    expect(created).toBe(1);

    mode = "unknown";
    await input.fill("What about USD?");
    await input.press("Enter");
    await expect(input).toHaveValue("What about USD?");
    await page.getByRole("button", { name: "Check for reply" }).click();
    await expect(page.getByRole("button", { name: "Resend" })).toBeVisible();
    expect(posted).toHaveLength(4);
    mode = "ok";
    await page.getByRole("button", { name: "Resend" }).click();
    await expect(input).toHaveValue("");
    expect(posted).toHaveLength(5);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);

    owner = "another-owner";
    await page.reload();
    await expect(input).toBeVisible();
    await expect(log).toHaveCount(0);
    expect(created).toBe(1);
    expect(clientErrors).toEqual([]);
  });
}

test("saved GPT choices are labelled, and a statement preview stays local", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 852 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  const preferences: unknown[] = [];
  const views: unknown[] = [];
  const transactions = [
    { id: "p", account_id: "a", date: "2026-11-02", raw_description: "Uber", amount: "-12.25", currency: "CAD" },
    { id: "f", account_id: "b", date: "2026-11-03", raw_description: "Metro", amount: "-18.75", currency: "CAD" },
  ];
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname !== "127.0.0.1") return route.abort();
    if (url.port !== "18127") return route.continue();
    const respond = (json: unknown, status = 200) => route.fulfill({ json, status });
    switch (url.pathname) {
      case "/healthz": return respond({ statements_enabled: true, private_beta: false });
      case "/v1/users/me": return respond({ id: "sample", mfa_enabled: true, display_name: "Example", email: "sample@example.test" });
      case "/v1/households/": return respond([{ id: "household", name: "Sample" }]);
      case "/v1/connections/":
      case "/v1/categories/": return respond([]);
      case "/v1/categories/icons": return respond({ icons: [], colors: [] });
      case "/v1/connections/accounts": return respond([
        { id: "a", type: "chequing", provider: "plaid" },
        { id: "b", type: "chequing", provider: "flinks" },
      ]);
      case "/v1/connections/transactions": return respond({ total: transactions.length, items: transactions });
      case "/v1/assistant/settings":
        if (req.method() === "PATCH") preferences.push(req.postDataJSON());
        return respond({ enabled: !!preferences.length, available: true, provider: "presets" });
      case "/v1/assistant/conversations":
        return req.method() === "GET" ? respond([]) : respond({ id: "demo", household_id: "household" }, 201);
      case "/v1/assistant/conversations/demo/messages":
        return respond({ id: "m", role: "assistant", tool_name: "preset_suggestion", content: "CAD 31.00\n\nCompare periods." });
      case "/v1/assistant/view":
        views.push(req.postDataJSON());
        return respond({ chart: "pie", group: "merchant", source: "preset" });
      case "/v1/connections/import/preview":
        return respond({
          rows: [{ id: "d", date: "2026-11-02", description: "Statement purchase", amount: "-7.50", currency: "CAD" }],
          skipped: 0, issues: [], reconciliation: "unavailable",
        });
      default: return respond({}, 404);
    }
  });
  await page.goto("/account#ai");
  await expect(page.getByText(/No data goes to an external model/)).toBeVisible();
  const toggle = page.getByRole("switch", { name: "AI assistance" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(preferences).toEqual([{ enabled: true, provider: "presets" }]);

  await page.goto("/assistant");
  await expect(page.getByRole("link", { name: "Saved GPT suggestions" })).toBeVisible();
  const prompt = page.getByLabel("Your question");
  await prompt.fill("How much did I spend?");
  await prompt.press("Enter");
  await expect(page.getByRole("log").getByText("Saved suggestion", { exact: true })).toBeVisible();
  await prompt.fill("Show spending by merchant all dates");
  await prompt.press("Enter");
  const report = page.getByRole("region", { name: "Interactive report" });
  await expect(report.getByText("Saved GPT suggestion for this chart.")).toBeVisible();
  await expect(report.getByRole("button", { name: "Pie" })).toHaveAttribute("aria-pressed", "true");
  await report.getByRole("button", { name: "Bar", exact: true }).click();
  await expect(report.getByText(/Saved GPT suggestion/)).toHaveCount(0);
  await page.getByLabel("Attach statement").setInputFiles({
    name: "test.csv", mimeType: "text/csv", buffer: Buffer.from("date,description,amount\n2026-11-02,Statement purchase,-7.50"),
  });
  await expect(page.getByRole("link", { name: "Local tools" })).toBeVisible();
  await expect(report.getByText("Statement preview")).toBeVisible();
  const filter = report.getByLabel("Describe this view");
  await filter.fill("Spending as a pie");
  await filter.press("Enter");
  await expect(report.getByText("View set locally.")).toBeVisible();
  await prompt.fill("Spending by category");
  await prompt.press("Enter");
  await expect(report.getByText("Spending by category", { exact: true }).first()).toBeVisible();
  expect(views).toEqual([{ intent: ["merchant", "spending"] }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});

test("stale provider consent asks for review and an unavailable provider stays off", async ({ page }) => {
  let available = true;
  const choices: unknown[] = [];
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname !== "127.0.0.1") return route.abort();
    if (url.port !== "18127") return route.continue();
    const respond = (json: unknown, status = 200) => route.fulfill({ json, status });
    switch (url.pathname) {
      case "/healthz": return respond({ statements_enabled: true, private_beta: false });
      case "/v1/users/me": return respond({ id: "sample", mfa_enabled: true, display_name: "Example", email: "sample@example.test" });
      case "/v1/households/": return respond([]);
      case "/v1/assistant/settings":
        if (req.method() === "PATCH") {
          choices.push(req.postDataJSON());
          available = false;
          return respond({}, 409);
        }
        return respond({ enabled: false, available, provider: available ? "openai" : null });
      default: return respond({}, 404);
    }
  });
  await page.goto("/account#ai");
  await expect(page.getByText(/OpenAI can suggest charts/)).toBeVisible();
  const toggle = page.getByRole("switch", { name: "AI assistance" });
  await toggle.click();
  await expect(page.getByText(/The provider changed/)).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(choices).toEqual([{ enabled: true, provider: "openai" }]);
  await page.reload();
  await expect(page.getByText(/AI suggestions are currently unavailable/)).toBeVisible();
  await expect(toggle).toBeDisabled();
});

test("projects, pins and opt-in memory survive a reload and deletion preserves chats", async ({ page }) => {
  await page.setViewportSize({ width: 1380, height: 860 });
  const chat = { id: "one", title: "Travel costs", project_id: null as string | null, pinned: false };
  let projects: { id: string; name: string }[] = [];
  let memory: unknown = null;
  await page.route("**/v1/**", route => {
    const request = route.request();
    const { pathname, origin } = new URL(request.url());
    if (origin !== "http://127.0.0.1:18127") return route.abort();
    const method = request.method();
    const result = (json: unknown) => route.fulfill({ json });
    switch (pathname) {
      case "/v1/users/me": return result({ id: "user", display_name: "Maple", mfa_enabled: true });
      case "/v1/households/": return result([{ id: "hh", name: "Maple" }]);
      case "/v1/assistant/settings": return result({ enabled: false, available: false, generated_chat: true });
      case "/v1/assistant/library/hh": return result({ projects, memory });
      case "/v1/assistant/library/hh/projects":
        projects = [{ id: "p1", name: request.postDataJSON().name }];
        return result(projects[0]);
      case "/v1/assistant/library/hh/projects/p1":
        projects = [];
        chat.project_id = null;
        return route.fulfill({ status: 204 });
      case "/v1/assistant/library/hh/memory":
        memory = method === "DELETE" ? null : request.postDataJSON();
        return memory ? result(memory) : route.fulfill({ status: 204 });
      case "/v1/assistant/conversations": return result([chat]);
      case "/v1/assistant/conversations/one":
        Object.assign(chat, request.postDataJSON());
        return result(chat);
      default: return route.fulfill({ status: 404, json: {} });
    }
  });
  await page.goto("/assistant");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const confirm = (name: string) => dialog.getByRole("button", { name, exact: true }).click();
  await button("New project").click();
  await dialog.getByLabel("Project name").fill("First home");
  await confirm("Create project");
  await expect(dialog).not.toBeVisible();
  await button("All chats").click();
  await button("Manage chat Travel costs").click();
  await dialog.getByLabel("Chat title").fill("Deposit");
  await dialog.getByLabel("Project").selectOption("p1");
  await confirm("Save changes");
  await expect(dialog).not.toBeVisible();
  await button("Manage chat Deposit").click();
  await confirm("Pin chat");
  await expect(page.getByRole("heading", { name: "Pinned" })).toBeVisible();
  expect(chat.project_id).toBe("p1");
  await page.getByRole("searchbox").fill("missing");
  await expect(page.getByText("No matching chat titles.")).toBeVisible();
  await page.getByRole("searchbox").fill("");
  await page.getByRole("button", { name: /Memory.*Off/ }).click();
  await dialog.getByLabel("Currency").selectOption("USD");
  await dialog.getByLabel("Time range").selectOption("90");
  await dialog.getByLabel("Report view").selectOption("pie");
  await confirm("Save preferences");
  await expect(dialog).not.toBeVisible();
  expect(memory).toEqual({ currency: "USD", days: 90, chart: "pie" });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.reload();
  await button("History").click();
  await page.getByRole("button", { name: /Memory.*On/ }).click();
  await expect(dialog.getByLabel("Currency")).toHaveValue("USD");
  await confirm("Forget preferences");
  await confirm("Forget preferences");
  await expect(dialog).not.toBeVisible();
  expect(memory).toBeNull();
  await button("Edit project First home").click();
  await confirm("Delete project");
  await confirm("Delete project");
  await expect(dialog).not.toBeVisible();
  await expect(button("Deposit")).toBeVisible();
  expect(chat.project_id).toBeNull();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});
