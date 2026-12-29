import { expect, test, type Page } from "@playwright/test";
import { accountPreview, bankingMovement, portfolioSeries, recurringPayments, spendingChanges,
  type AccountResponse, type HoldingResponse, type TransactionResponse } from "../packages/api-client/src";

const accounts = Array.from({ length: 8 }, (_, i) => ({
  id: "a"+i, name: "Maple "+i, type: i===5 ? "investment" : "savings",
  provider: "demo", currency: "CAD", balance:String(i*100), connection_id:"c", masked_number:null,
}));
const stock: HoldingResponse = { id:"h",account_id:"a5", symbol:"DEMO",currency:"CAD",name:"Sample fund",
  quantity:"5", price:"101", market_value:"505", as_of:"2026-07-15T00:15:00Z",
  price_history:[{date:"2026-07-14",price:"100"}] };
function txn(id: number, date: string, amount: string): TransactionResponse {
  return {id:"t"+id, account_id:"a1", display_name:"Coffee "+id, merchant_name:"Cafe", raw_description:"Coffee",
    date, amount, currency:"CAD", category_id:"d", category_name:"Dining", needs_review:false};
}
const activity = Array.from({length:28}, (_,i) => txn(i,"2026-07-15", "-"+(10+i)));
activity[25].merchant_name = "Sakura Sushi";
activity[25].display_name = "Sakura Sushi";

test("compare only matching currencies, current holdings and real observations", () => {
  expect(accountPreview(accounts).map(a => a.id)).toEqual(["a7","a6","a5","a4","a3"]);
  const bucket = [accounts[5]];
  expect(portfolioSeries(bucket, [stock], "CAD")?.change).toBeCloseTo(1);
  expect(portfolioSeries(bucket,[stock,{...stock,id:"b",quantity:"10", price:"99", market_value:"990"}],"CAD")?.change).toBeCloseTo(-1/3);
  expect(portfolioSeries(bucket,[{...stock, market_value:null}],"CAD")).toBeNull();
  const option = {...stock, id:"option", price:"2", quantity:"1", market_value:"200",
    price_history:[{date:"2026-07-14",price:"1"}]};
  expect(portfolioSeries(bucket,[{...stock,market_value:"100",price:"100"},option],"CAD")?.change).toBeCloseTo(50);
  expect(portfolioSeries(bucket,[{...stock, price_history:[]}],"CAD")).toBeNull();
  expect(portfolioSeries(bucket,[stock,{...stock, currency:"USD"}],"CAD")).toBeNull();
  expect(portfolioSeries([...bucket, accounts[2]], [stock],"CAD")).toBeNull();
  expect(bankingMovement(accounts,activity,"CAD")).toBe(-10);
  expect(bankingMovement(accounts,activity,"USD")).toBeNull();
  expect(bankingMovement([{...accounts[0],latest_amount:"12"}],activity,"CAD")).toBe(12);
});

test("spending changes exclude transfers and recurring estimates need a matching pattern", () => {
  const rows = [txn(1,"2026-03-15","-10"),txn(2,"2026-04-15","-10"),txn(3,"2026-05-15","-14.55"),
    {...txn(4,"2026-05-15","-120"),category_name:"Transfers"}, {...txn(5,"2026-05-15","-1"),currency:"USD"}];
  const c=spendingChanges(rows,"CAD","2026-05-01","2026-05-30");
  expect(c?.change).toBe(4.55);
  expect(c?.changes[0].name).toBe("Dining");
  expect(spendingChanges(rows.slice(2),"CAD","2026-05-01","2026-05-30")?.comparable).toBe(false);
  expect(recurringPayments(rows, "CAD", "2026-05-30")).toMatchObject([{amount:14.55, previous:10, interval:"Monthly"}]);
  expect(recurringPayments(rows.slice(1), "CAD","2026-05-30")).toEqual([]);
  expect(recurringPayments(rows, "USD","2026-05-30")).toEqual([]);
});

async function fixture(page: Page) {
  const calls: number[]=[];
  await page.route("**/v1/**",route => {
    const url=new URL(route.request().url());
    if (url.origin !== "http://127.0.0.1:18127") return route.abort();
    const send=(json:unknown)=>route.fulfill({json});
    const limit=Number(url.searchParams.get("limit"));
    switch(url.pathname) {
      case "/v1/users/me": return send({id:"u",display_name:"Test",mfa_enabled:true});
      case "/v1/households/": return send([{id:"hh"}]);
      case "/v1/connections/accounts": return send(accounts);
      case "/v1/connections/holdings": return send({items:[stock]});
      case "/v1/connections/transactions":
        calls.push(limit);
        return send({items:activity.slice(0,limit),total:activity.length});
      case "/v1/metrics/period-summary": return send({income_total:"210",spending_total:"44",net:"166",currency:"CAD"});
      default: return send([]);
    }
  });
  return calls;
}

for(const width of [360,1280]) {
  test("Home preview opens Accounts, preserving a single interactive view at "+width,async({page})=>{
    await page.setViewportSize({width,height:860});
    await fixture(page);
    await page.goto("/dashboard");
    await expect(page.locator('a[href^="/accounts/a"]')).toHaveCount(6); // five bank rows plus one holding
    await expect(page.locator('.asset-day svg')).toHaveCount(1);
    await page.getByRole("button",{name:"Hide amounts"}).click();
    await expect(page.locator('.asset-day svg')).toHaveCount(0);
    await page.getByRole("button",{name:"Show amounts"}).click();
    await page.getByRole("link",{name:"Show all",exact:true}).click();
    await expect(page.getByRole("heading",{name:"Accounts",exact:true})).toBeVisible();
    await expect(page.getByRole("link",{name:"Home",exact:true}).first()).toHaveAttribute("aria-current","page");
    await expect(page.locator(".book-row")).toHaveCount(8);
    await page.getByRole("button",{name:"Pie",exact:true}).click();
    await expect(page.locator(".wheel")).toBeVisible();
    await expect(page.locator(".book-row")).toHaveCount(0);
    await page.locator(".measure").first().press("Enter");
    await expect(page.locator(".slice-info")).toContainText("%");
    await page.getByRole("button",{name:"List",exact:true}).click();
    await page.getByRole("button",{name:"Visualize with chart"}).click();
    await page.getByLabel("Filter by name").fill("Maple 4");
    await expect(page.locator(".book-row")).toHaveCount(1);
    await expect(page.locator(".measure")).toHaveCount(1);
    expect(await page.evaluate(()=>document.body.scrollWidth<=innerWidth)).toBe(true);
  });
}
test("Activity fetches one page, completes the prompt, opens all and returns to the list",async({page})=>{
  const calls=await fixture(page);
  await page.goto("/transactions");
  await expect(page.locator(".txn-row .name")).toHaveCount(20);
  expect(calls).toEqual([20]);
  const prompt=page.getByLabel("Describe this view");
  await prompt.press("Tab");
  await expect(prompt).toHaveValue(/Uber Eats/);
  await prompt.press("Tab");
  await expect(page.getByRole("button",{name:"Apply",exact:true})).toBeFocused();
  await page.getByRole("button",{name:"Show all transactions"}).click();
  await expect(page.getByRole("heading",{name:"Transactions"})).toBeVisible();
  await expect(page.locator(".txn-row .name")).toHaveCount(28);
  await page.goBack();
  await expect(page.getByRole("heading",{name:"Activity"})).toBeVisible();
  await expect(page.locator(".txn-row .name")).toHaveCount(20);
  await page.getByRole("button",{name:"Bar",exact:true}).click();
  await expect(page.locator(".txn-row")).toHaveCount(0);
  await expect(page.locator(".measure").first()).toBeVisible();
});

test("Activity prompts include merchants outside the preview", async ({page}) => {
  const calls = await fixture(page);
  await page.goto("/transactions");
  await expect(page.locator(".txn-row .name")).toHaveCount(20);
  await page.getByLabel("Describe this view").fill("Show Sakura Sushi spending as a bar chart");
  await page.getByRole("button", {name:"Apply",exact:true}).click();
  await expect(page.locator(".measure")).toHaveCount(1);
  await expect(page.locator(".measure")).toContainText("35.00");
  expect(calls).toEqual([20,200]);
});
