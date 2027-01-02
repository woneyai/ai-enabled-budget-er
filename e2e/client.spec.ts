import { expect, test } from "@playwright/test";
import { balanceGroups, MemoryTokenStorage, WoneyClient } from "../packages/api-client/src";

test("sum exact cents, signed debt and separate currencies, excluding hidden and import-only rows", () => {
  expect(balanceGroups([
    {balance:"0.1", currency:"CAD"}, {balance:"0.2", currency:"CAD"},
    {balance:"-0.31", currency:"CAD"}, {balance:"0", currency:"USD"},
    {balance:"2000000000", currency:"USD", hidden:true},
    {balance:null, currency:"USD", provider:"csv"},
    {balance:"15", currency:"EUR"}, {balance:null, currency:"EUR"},
    {balance:"100", currency:"EUR"}, {balance:"40", currency:"XXX"},
  ])).toEqual([
    {currency:"CAD", amount:"-0.01"}, {currency:"USD", amount:"0.00"},
    {currency:"EUR", amount:null}, {currency:"XXX", amount:null},
  ]);
});

const original = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = original; });

test("concurrent identical profile reads share one request, one rotation and one retry", async () => {
  const client = new WoneyClient("http://127.0.0.1", new MemoryTokenStorage(), {cookieSession:true});
  let attempts = 0;
  let rotations = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/refresh")) {
      rotations++;
      await new Promise(resolve => setTimeout(resolve, 10));
      return Response.json({access_token:"fixture"});
    }
    attempts++;
    return new Headers(init?.headers).has("authorization")
      ? Response.json({id:"example"}) : Response.json({}, {status:401});
  };
  const results = await Promise.all([client.me(), client.me(), client.me()]);
  expect([attempts, rotations]).toEqual([2, 1]);
  expect(results.map(r => r.id)).toEqual(["example", "example", "example"]);
});

test("a refresh completing after sign out cannot restore the profile", async () => {
  const storage = new MemoryTokenStorage();
  const client = new WoneyClient("http://127.0.0.1", storage, {cookieSession:true});
  let signal!: () => void;
  const pending = new Promise<void>(resolve => { signal = resolve; });
  let resume!: () => void;
  const done = new Promise<void>(resolve => { resume = resolve; });
  globalThis.fetch = async url => {
    if (String(url).endsWith("/refresh")) {
      signal();
      await done;
      return Response.json({access_token:"fixture"});
    }
    if (String(url).endsWith("/logout")) return new Response(null, {status:204});
    return Response.json({}, {status:401});
  };
  const reading = client.me();
  await pending;
  await client.logout();
  resume();
  await expect(reading).rejects.toMatchObject({status:401});
  expect(storage.getAccessToken()).toBeNull();
});

test("a network timeout stops a pending request and does not resubmit a write", async () => {
  const client = new WoneyClient("http://127.0.0.1", undefined, {timeoutMs:10});
  let requests = 0;
  globalThis.fetch = (_, options) => new Promise((_, reject) => {
    requests++;
    options!.signal!.addEventListener("abort", () => reject(new Error("timeout")));
  });
  await expect(client.me()).rejects.toMatchObject({status:408, detail:"Read timed out"});
  await expect(client.correctTransaction("sample", "food")).rejects.toMatchObject({status:408, detail:"Outcome unknown"});
  expect(requests).toBe(2);
});

test("an automatic chat turn has one 85s deadline and cannot be replayed after auth failure", async () => {
  const client = new WoneyClient("http://127.0.0.1", undefined, { cookieSession: true });
  const requests: unknown[] = [];
  const deadlines: number[] = [];
  const timer = globalThis.setTimeout;
  globalThis.fetch = async (url, init) => {
    requests.push([String(url), init?.body && JSON.parse(String(init.body))]);
    return Response.json({}, { status: 401 });
  };
  globalThis.setTimeout = new Proxy(timer, {
    apply(target, receiver, args) {
      deadlines.push(args[1]);
      return Reflect.apply(target, receiver, args);
    },
  });
  let failure: unknown;
  try {
    await client.sendChat("same-chat", "What about my spending?", true);
  } catch (error) {
    failure = error;
  } finally {
    globalThis.setTimeout = timer;
  }
  expect(failure).toMatchObject({ status: 401 });
  expect(deadlines).toEqual([85_000]);
  expect(requests).toEqual([
    ["http://127.0.0.1/v1/assistant/conversations/same-chat/messages", { message: "What about my spending?", automatic: true }],
  ]);
});

test("only a transient cold read retries, sharing its deadline", async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  const client = new WoneyClient("http://127.0.0.1");
  globalThis.fetch = async (_, init) => {
    signals.push(init?.signal);
    if (signals.length === 2) return Response.json({ providers: [] });
    return Response.json({}, { status: 503 });
  };
  await expect(client.listOAuthProviders()).resolves.toEqual({ providers: [] });
  expect(signals).toHaveLength(2);
  expect(signals[0]).toBe(signals[1]);
  await expect(client.me()).rejects.toMatchObject({ status: 503 });
  expect(signals).toHaveLength(3);
});

test("a dropped cold read retries once while backoff instructions and writes are respected", async () => {
  let calls = 0;
  const client = new WoneyClient("http://127.0.0.1");
  globalThis.fetch = async () => {
    calls++;
    throw new TypeError("Offline");
  };
  await expect(client.me()).rejects.toThrow("Offline");
  expect(calls).toBe(2);
  await expect(client.googleSignInNonce()).rejects.toThrow("Offline");
  expect(calls).toBe(3);
  globalThis.fetch = async () => {
    calls++;
    return Response.json({}, { status: 503, headers: { "Retry-After": "5" } });
  };
  await expect(client.me()).rejects.toMatchObject({ status: 503 });
  expect(calls).toBe(4);
});

function savedSession() {
  const storage = new MemoryTokenStorage();
  storage.setTokens({ access_token: "", refresh_token: "saved", token_type: "bearer" });
  return { storage, client: new WoneyClient("http://127.0.0.1", storage) };
}

test("resume avoids signed-out traffic and shares one refresh between simultaneous launches", async () => {
  const { storage, client } = savedSession();
  let rotations = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/refresh")) {
      rotations++;
      expect(init?.method).toBe("POST");
      return Response.json({ access_token: "access", refresh_token: "rotated" });
    }
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer access");
    return Response.json({ id: "example" });
  };
  await expect(new WoneyClient("http://127.0.0.1").restoreSession()).resolves.toBeNull();
  const results = await Promise.all([client.restoreSession(), client.restoreSession()]);
  expect(results.map(r => r?.id)).toEqual(["example", "example"]);
  expect(rotations).toBe(1);
  expect(storage.getRefreshToken()).toBe("rotated");
});

test("a temporary failure preserves credentials without automatically replaying refresh", async () => {
  const { storage, client } = savedSession();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({}, { status: 503 });
  };
  await expect(client.restoreSession()).rejects.toMatchObject({ status: 503 });
  expect(calls).toBe(1);
  expect(storage.getRefreshToken()).toBe("saved");
});

test("a denied profile after rotation clears credentials without a second rotation", async () => {
  const { storage, client } = savedSession();
  let calls = 0;
  globalThis.fetch = async () => {
    if (++calls === 1) return Response.json({ access_token: "access", refresh_token: "rotated" });
    return Response.json({}, { status: 401 });
  };
  await expect(client.restoreSession()).resolves.toBeNull();
  expect(calls).toBe(2);
  expect(storage.getRefreshToken()).toBeNull();
  expect(storage.getAccessToken()).toBeNull();
});

test("sign-out clears synchronously and late requests cannot touch a different login", async () => {
  const { storage, client } = savedSession();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  globalThis.fetch = async url => {
    if (String(url).endsWith("/login")) return Response.json({ access_token: "new", refresh_token: "next" });
    await pending;
    if (String(url).endsWith("/logout")) return new Response(null, { status: 204 });
    return Response.json({ access_token: "stale", refresh_token: "old" });
  };
  const restore = client.restoreSession();
  const logout = client.logout();
  expect(storage.getRefreshToken()).toBeNull();
  await client.login("demo@example.com", "fixture");
  release();
  await logout;
  await expect(restore).resolves.toBeNull();
  expect(storage.getAccessToken()).toBe("new");
  expect(storage.getRefreshToken()).toBe("next");
});


test("distinct requests share a token rotation and never retain a profile cache", async () => {
  const client = new WoneyClient("http://127.0.0.1", new MemoryTokenStorage(), {cookieSession:true});
  let attempts = 0, rotations = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/refresh")) {
      rotations++;
      await new Promise(resolve => setTimeout(resolve, 10));
      return Response.json({access_token:"fixture"});
    }
    attempts++;
    if (!new Headers(init?.headers).has("authorization")) return Response.json({}, {status:401});
    return Response.json(String(url).endsWith("/me") ? {id: "example"} : []);
  };
  await Promise.all([client.me(), client.listHouseholds(), client.listHouseholds()]);
  expect([attempts, rotations]).toEqual([4, 1]);
  await client.me();
  expect(attempts).toBe(5);
});
