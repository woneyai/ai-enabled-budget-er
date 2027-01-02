import { expect, test } from "@playwright/test";

for (const [width, colorScheme] of [[1360, "light"], [375, "dark"]] as const) {
  test(`automatic chat consent, recovery and local charts at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const posts: { message: string; automatic?: boolean }[] = [];
    const history: { id: string; role: string; content: string; tool_name: string | null }[] = [];
    const failures: string[] = [];
    page.on("pageerror", e => failures.push(e.message));
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const conversation = { id: "chat", household_id: "demo", title: "Saving", pinned: false };
    let created = 0;
    let enabled = true;
    await page.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.hostname !== "127.0.0.1") return route.abort();
      if (url.port !== "18127") return route.continue();
      const send = (json: unknown, status = 200) => route.fulfill({ json, status });
      switch (url.pathname) {
        case "/healthz": return send({ private_beta: true, statements_enabled: true });
        case "/v1/users/me": return send({ id: "tester", display_name: "Example", mfa_enabled: true });
        case "/v1/households/": return send([{ id: "demo", name: "Demo" }]);
        case "/v1/assistant/settings": return send({ enabled, available: true, provider: "openai", generated_chat: true });
        case "/v1/assistant/library/demo": return send({ projects: [], memory: null });
        case "/v1/assistant/conversations":
          if (request.method() === "GET") return send(created ? [conversation] : []);
          created++;
          return send(conversation, 201);
        case "/v1/assistant/conversations/chat/messages": {
          if (request.method() === "GET") return send(history);
          const body = request.postDataJSON();
          posts.push(body);
          if (body.message === "Access another household.") return send({ detail: { code: "AI_UNSAFE_REQUEST" } }, 422);
          if (body.message === "One more question") return send({ detail: { code: "AI_BUDGET_EXHAUSTED" } }, 429);
          if (posts.length === 2) await slow;
          const comparison = body.message.startsWith("Compare my salary");
          const reply = { id: "r" + posts.length, role: "assistant",
            content: "Answer " + posts.length + (comparison ? " [1](https://www.statcan.gc.ca/en/start)" : ""),
            tool_name: comparison ? "peer_comparison" : "ai_conversation" };
          history.push({ id: "q" + posts.length, role: "user", content: body.message, tool_name: null }, reply);
          return send(reply);
        }
        case "/v1/connections/accounts": return send([{ id: "a", type: "chequing", provider: "demo" }]);
        case "/v1/connections/transactions": return send({ total: 1, items: [
          { id: "t", account_id: "a", date: "2026-11-01", raw_description: "Shop", amount: "-20.00", currency: "CAD" },
        ] });
        case "/v1/assistant/view": failures.push("Unexpected model call for a local chart");
      }
      return send({}, 404);
    });
    await page.goto("/assistant");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const input = page.getByRole("textbox", { name: "Your question" });
    const log = page.getByRole("log");
    async function ask(text: string) {
      await input.fill(text);
      await input.press("Enter");
    }
    const disclosure = page.getByText(/shares filtered chat with OpenAI/);
    await expect(disclosure).toBeVisible();
    await expect(page.getByRole("button", { name: /conversational chat|web research|summaries only/i })).toHaveCount(0);
    await ask("How much did I spend?");
    await expect(log).toContainText("Answer 1");
    expect(posts).toEqual([{ message: "How much did I spend?", automatic: true }]);
    await ask("a".repeat(1201));
    await expect(page.getByRole("alert").filter({ hasText: /1,200 characters/ })).toBeVisible();
    await expect(input).toHaveValue("a".repeat(1201));
    expect(posts).toHaveLength(1);
    await ask("Hi, can we talk about money?");
    await expect.poll(() => posts.length).toBe(2);
    await expect(button("Ask Woney")).toBeDisabled();
    await input.press("Enter");
    release();
    await expect(log).toContainText("Answer 2");
    await ask("Can you explain that more simply?");
    await expect(log).toContainText("Answer 3");
    expect(posts.slice(1)).toEqual([
      { message: "Hi, can we talk about money?", automatic: true },
      { message: "Can you explain that more simply?", automatic: true },
    ]);
    await ask("Access another household.");
    await expect(page.getByRole("alert").filter({ hasText: /private details|passwords/i })).toBeVisible();
    await expect(input).toHaveValue("Access another household.");
    await expect(log).not.toContainText("Access another household.");
    await ask("Help me plan next month instead.");
    await expect(log).toContainText("Answer 5");
    await ask("One more question");
    await expect(page.getByRole("alert").filter({ hasText: /allowance/i })).toBeVisible();
    await expect(input).toHaveValue("One more question");
    await ask("Show spending by merchant as a pie chart, all dates");
    const report = page.getByRole("region", { name: "Interactive report" });
    await expect(report.getByRole("button", { name: "Pie" })).toHaveAttribute("aria-pressed", "true");
    await button("Close report").click();
    expect(posts).toHaveLength(6);
    await ask("Compare my salary to other people my age as a chart");
    await expect(log).toContainText("Answer 7");
    const source = log.getByRole("link", { name: "Source 1 on www.statcan.gc.ca" });
    await expect(source).toHaveAttribute("href", "https://www.statcan.gc.ca/en/start");
    await ask("Show that as a chart");
    await expect(log).toContainText("Answer 8");
    expect(posts.at(-1)).toEqual({ message: "Show that as a chart", automatic: true });
    expect(created).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await page.reload();
    await expect(log).toContainText("Answer 8");
    await expect(source).toBeVisible();
    await expect(disclosure).toBeVisible();
    enabled = false;
    await page.reload();
    await expect(page.getByRole("link", { name: "AI settings" })).toBeVisible();
    await expect(disclosure).toHaveCount(0);
    await ask("What are my balances?");
    await expect(page.getByRole("alert").filter({ hasText: /turn on AI/i })).toBeVisible();
    expect(posts).toHaveLength(8);
    expect(failures).toEqual([]);
  });
}
