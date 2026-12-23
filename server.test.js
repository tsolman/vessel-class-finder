import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockQuery = vi.fn();

vi.mock("pg", () => {
  const MockPool = vi.fn(function () {
    this.query = mockQuery;
  });
  return {
    default: { Pool: MockPool },
  };
});

vi.mock("bcryptjs", () => ({
  default: {
    hash: vi.fn(() => "hashed_password"),
    compare: vi.fn(() => true),
  },
}));

vi.mock("jsonwebtoken", () => ({
  default: {
    sign: vi.fn(() => "mock_token"),
    verify: vi.fn(() => ({ userId: 1 })),
  },
}));

vi.mock("uuid", () => ({
  v4: vi.fn(() => "mock-uuid-key"),
}));

vi.mock("dotenv", () => ({
  default: { config: vi.fn() },
}));

vi.mock("express-rate-limit", () => ({
  default: vi.fn(() => (req, res, next) => next()),
}));

const mockSendEmail = vi.fn(() => Promise.resolve({}));
vi.mock("resend", () => ({
  Resend: vi.fn(function () {
    this.emails = { send: mockSendEmail };
  }),
}));

const mockStripe = {
  checkout: { sessions: { create: vi.fn() } },
  billingPortal: { sessions: { create: vi.fn() } },
  subscriptions: { retrieve: vi.fn() },
  webhooks: { constructEvent: vi.fn() },
};
vi.mock("stripe", () => ({
  default: vi.fn(function () {
    return mockStripe;
  }),
}));

const mockCapture = vi.fn();
vi.mock("posthog-node", () => ({
  PostHog: vi.fn(function () {
    this.capture = mockCapture;
    this.shutdown = vi.fn(() => Promise.resolve());
  }),
}));

process.env.POSTHOG_KEY = "phc_test";
process.env.RESEND_API_KEY = "re_test";
process.env.STRIPE_SECRET_KEY = "sk_test";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
process.env.STRIPE_PRICE_STARTER = "price_starter";
process.env.STRIPE_PRICE_PRO = "price_pro";

const { app, pruneOldUsage, requestLog, sendActivationNudges } = await import("./server.js");
import request from "supertest";
import bcrypt from "bcryptjs";

const VALID_API_KEY = "test-api-key";

function mockAuthMiddleware() {
  mockQuery.mockResolvedValueOnce({
    rows: [{ user_id: 1 }],
  });
}

// request_log writes are fire-and-forget pool.query calls; stub the sink so they don't
// consume queued mockQuery results. Attribution tests read the rows from this spy.
let logWrites;

beforeEach(() => {
  logWrites = vi.spyOn(requestLog, "write").mockImplementation(() => {});
  mockQuery.mockReset();
  mockSendEmail.mockClear();
  mockCapture.mockClear();
  for (const fn of [
    mockStripe.checkout.sessions.create,
    mockStripe.billingPortal.sessions.create,
    mockStripe.subscriptions.retrieve,
    mockStripe.webhooks.constructEvent,
  ]) fn.mockReset();
});

describe("POST /register", () => {
  it("should register a user successfully", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 42 }] });

    const res = await request(app)
      .post("/register")
      .send({ email: "captain@vesselmail.io", password: "password123" });

    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(42);
    expect(res.body.message).toMatch(/verify/i);
    // User must be inserted as unverified with a token.
    const insertSql = mockQuery.mock.calls[0][0];
    expect(insertSql).toMatch(/verification_token/);
    expect(insertSql).toMatch(/FALSE/);
  });

  it("should return 400 when fields are missing", async () => {
    const res = await request(app).post("/register").send({ email: "" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Missing fields" });
  });

  it("should reject reserved/disposable email domains", async () => {
    const res = await request(app)
      .post("/register")
      .send({ email: "temp_user_x@example.com", password: "password123" });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/non-disposable/);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("should reject malformed email addresses", async () => {
    const res = await request(app)
      .post("/register")
      .send({ email: "notanemail", password: "password123" });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid email/);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("should silently reject bot submissions that fill the honeypot", async () => {
    const res = await request(app)
      .post("/register")
      .send({ email: "bot@vesselmail.io", password: "password123", website: "http://spam.example" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: "User registered" });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("should return 500 on database error", async () => {
    mockQuery.mockRejectedValueOnce(new Error("DB error"));

    const res = await request(app)
      .post("/register")
      .send({ email: "captain@vesselmail.io", password: "password123" });

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/try again/i);
    expect(res.body.error).not.toMatch(/exists|database/i);
  });

  it("should tell people to log in when the email already has an account", async () => {
    mockQuery.mockRejectedValueOnce(Object.assign(new Error("duplicate key"), { code: "23505" }));

    const res = await request(app)
      .post("/register")
      .send({ email: "captain@vesselmail.io", password: "password123" });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already has an account.*log in/i);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});

describe("POST /login", () => {
  it("should login successfully and create an API key when the user has none", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ id: 1, email: "test@example.com", password_hash: "hashed", verified: true }],
      })
      .mockResolvedValueOnce({ rows: [] }) // no active key
      .mockResolvedValueOnce({ rows: [] }); // insert

    const res = await request(app)
      .post("/login")
      .send({ email: "test@example.com", password: "password123" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      message: "Login successful",
      token: "mock_token",
      apiKey: "mock-uuid-key",
      userId: 1,
    });
    expect(mockQuery.mock.calls[2][0]).toMatch(/INSERT INTO api_keys/);
  });

  it("should reuse the existing active API key instead of minting a new one", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ id: 1, email: "test@example.com", password_hash: "hashed", verified: true }],
      })
      .mockResolvedValueOnce({ rows: [{ api_key: "existing-key" }] });

    const res = await request(app)
      .post("/login")
      .send({ email: "test@example.com", password: "password123" });

    expect(res.status).toBe(200);
    expect(res.body.apiKey).toBe("existing-key");
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it("should match emails case-insensitively", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ id: 1, email: "test@example.com", password_hash: "hashed", verified: true }],
      })
      .mockResolvedValueOnce({ rows: [{ api_key: "existing-key" }] });

    const res = await request(app)
      .post("/login")
      .send({ email: "  Test@Example.COM ", password: "password123" });

    expect(res.status).toBe(200);
    expect(mockQuery.mock.calls[0][0]).toMatch(/lower\(email\)/);
    expect(mockQuery.mock.calls[0][1]).toEqual(["test@example.com"]);
  });

  it("should return 401 when email is not a string", async () => {
    const res = await request(app)
      .post("/login")
      .send({ email: { $ne: "" }, password: "password123" });

    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("should block login for an unverified account", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 1, email: "test@example.com", password_hash: "hashed", verified: false }],
    });

    const res = await request(app)
      .post("/login")
      .send({ email: "test@example.com", password: "password123" });

    expect(res.status).toBe(403);
    expect(res.body.unverified).toBe(true);
    // No API key should be issued.
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it("should return 401 for invalid email", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .post("/login")
      .send({ email: "nobody@example.com", password: "password123" });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Invalid credentials" });
  });

  it("should return 401 for wrong password", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 1, email: "test@example.com", password_hash: "hashed" }],
    });
    bcrypt.compare.mockResolvedValueOnce(false);

    const res = await request(app)
      .post("/login")
      .send({ email: "test@example.com", password: "wrongpassword" });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Invalid credentials" });
  });
});

describe("GET /verify", () => {
  it("should verify a valid, unexpired token and mark the user verified", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ id: 7, verified: false, verification_sent_at: new Date().toISOString() }],
      })
      .mockResolvedValueOnce({ rows: [] }); // UPDATE

    const res = await request(app).get("/verify").query({ token: "good-token" });

    expect(res.status).toBe(200);
    expect(res.text).toMatch(/verified/i);
    expect(res.text).toMatch(/\/#login"/);
    expect(res.text).not.toMatch(/#signup/);
    const updateSql = mockQuery.mock.calls[1][0];
    expect(updateSql).toMatch(/verified = TRUE/);
    expect(updateSql).toMatch(/verified_at = NOW\(\)/);
  });

  it("should reject a missing token", async () => {
    const res = await request(app).get("/verify");
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("should reject an unknown token", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await request(app).get("/verify").query({ token: "nope" });
    expect(res.status).toBe(400);
    expect(res.text).toMatch(/invalid/i);
    expect(res.text).toMatch(/\/#login"/);
  });

  it("should reject an expired token without verifying", async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 7, verified: false, verification_sent_at: eightDaysAgo }],
    });

    const res = await request(app).get("/verify").query({ token: "old-token" });

    expect(res.status).toBe(400);
    expect(res.text).toMatch(/expired/i);
    expect(res.text).toMatch(/\/#login"/);
    // Only the SELECT ran — no UPDATE.
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});

describe("POST /resend-verification", () => {
  it("should return a generic response and not leak account existence", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }); // no such user
    const res = await request(app)
      .post("/resend-verification")
      .send({ email: "unknown@vesselmail.io" });

    expect(res.status).toBe(200);
    expect(res.body.message).toMatch(/if that account exists/i);
  });

  it("should reject invalid/reserved emails with the same generic response", async () => {
    const res = await request(app)
      .post("/resend-verification")
      .send({ email: "bot@example.com" });

    expect(res.status).toBe(200);
    expect(res.body.message).toMatch(/if that account exists/i);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

// Helper: mock checkUsageLimit to pass (free user, under limit)
function mockUsageUnderLimit() {
  // subscription lookup — no subscription (free)
  mockQuery.mockResolvedValueOnce({ rows: [] });
  // atomic check-and-charge UPSERT — succeeded, now at 1
  mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 1 }] });
}

describe("POST /vessels", () => {
  it("should return vessel data for valid IMOs", async () => {
    const vesselData = [
      { imo: "1234567", name: "Test Vessel", class: "Tanker" },
    ];

    mockAuthMiddleware();
    mockUsageUnderLimit();
    mockQuery.mockResolvedValueOnce({ rows: vesselData });

    const res = await request(app)
      .post("/vessels")
      .set("x-api-key", VALID_API_KEY)
      .send({ imos: ["1234567"] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(vesselData);
  });

  it("should return 400 when imos field is missing, without charging usage", async () => {
    mockAuthMiddleware();

    const res = await request(app)
      .post("/vessels")
      .set("x-api-key", VALID_API_KEY)
      .send({});

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Provide an array of IMOs" });
    expect(mockQuery).toHaveBeenCalledTimes(1); // only the API key lookup
  });

  it("should return 400 for an empty imos array", async () => {
    mockAuthMiddleware();

    const res = await request(app)
      .post("/vessels")
      .set("x-api-key", VALID_API_KEY)
      .send({ imos: [] });

    expect(res.status).toBe(400);
  });

  it("should return 400 for non-numeric IMOs", async () => {
    mockAuthMiddleware();

    const res = await request(app)
      .post("/vessels")
      .set("x-api-key", VALID_API_KEY)
      .send({ imos: ["1234567", "abc", "12345678"] });

    expect(res.status).toBe(400);
    expect(res.body.invalid).toEqual(["abc", "12345678"]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it("should return 400 when more than 100 unique IMOs are requested", async () => {
    mockAuthMiddleware();
    const imos = Array.from({ length: 101 }, (_, i) => 1000000 + i);

    const res = await request(app)
      .post("/vessels")
      .set("x-api-key", VALID_API_KEY)
      .send({ imos });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/At most 100 IMOs/);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it("should charge one lookup per unique IMO", async () => {
    mockAuthMiddleware();
    mockUsageUnderLimit();
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .post("/vessels")
      .set("x-api-key", VALID_API_KEY)
      .send({ imos: ["1234567", 1234567, "7654321", 9999999] });

    expect(res.status).toBe(200);
    const upsert = mockQuery.mock.calls[2];
    expect(upsert[0]).toMatch(/INSERT INTO api_usage/);
    expect(upsert[1][2]).toBe(3); // cost
    expect(upsert[1][3]).toBe(5); // free-tier limit enforced in SQL
    expect(mockQuery.mock.calls[3][1]).toEqual([[1234567, 7654321, 9999999]]);
  });

  it("should return 429 when the request would exceed the remaining quota", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [] }); // free plan
    mockQuery.mockResolvedValueOnce({ rows: [] }); // UPSERT refused: over limit
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 3 }] }); // current usage for the error

    const res = await request(app)
      .post("/vessels")
      .set("x-api-key", VALID_API_KEY)
      .send({ imos: [1111111, 2222222, 3333333] });

    expect(res.status).toBe(429);
    expect(res.body.usage).toBe(3);
    expect(res.body.requested).toBe(3);
  });

  it("should return 403 when no API key is provided", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await request(app).post("/vessels").send({ imos: ["1234567"] });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "API key required" });
  });

  it("should return 429 when free tier limit is exceeded", async () => {
    mockAuthMiddleware();
    // subscription lookup — no subscription (free, limit 5)
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // UPSERT refused: at limit
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // current usage for the error body
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 5 }] });

    const res = await request(app)
      .post("/vessels")
      .set("x-api-key", VALID_API_KEY)
      .send({ imos: ["1234567"] });

    expect(res.status).toBe(429);
    expect(res.body.error).toMatch(/Monthly lookup limit reached/);
    expect(res.body.upgrade_url).toBe("https://vesselclassfinder.com/#pricing");
    expect(res.body.usage).toBe(5);
    expect(res.body.limit).toBe(5);
    expect(res.body.plan).toBe("free");
  });

  it("should allow paid user with higher limit", async () => {
    const vesselData = [{ imo: "1234567", name: "Test Vessel" }];

    mockAuthMiddleware();
    // subscription lookup — active starter plan
    mockQuery.mockResolvedValueOnce({
      rows: [{ plan: "starter", status: "active", expires_at: new Date(Date.now() + 86400000).toISOString() }],
    });
    // UPSERT succeeds — 201 lookups (over free limit but under starter)
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 201 }] });
    // vessel query
    mockQuery.mockResolvedValueOnce({ rows: vesselData });

    const res = await request(app)
      .post("/vessels")
      .set("x-api-key", VALID_API_KEY)
      .send({ imos: ["1234567"] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(vesselData);
  });
});

describe("GET /usage", () => {
  it("should return usage for free user", async () => {
    mockAuthMiddleware();
    // subscription lookup — none
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // usage lookup
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 2 }] });

    const res = await request(app)
      .get("/usage")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body.used).toBe(2);
    expect(res.body.limit).toBe(5);
    expect(res.body.plan).toBe("free");
    expect(res.body.month).toMatch(/^\d{4}-\d{2}$/);
  });

  it("should return usage for paid user", async () => {
    mockAuthMiddleware();
    // subscription lookup — active pro plan
    mockQuery.mockResolvedValueOnce({
      rows: [{ plan: "pro", status: "active", expires_at: new Date(Date.now() + 86400000).toISOString() }],
    });
    // usage lookup
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 1500 }] });

    const res = await request(app)
      .get("/usage")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body.used).toBe(1500);
    expect(res.body.limit).toBe(50000);
    expect(res.body.plan).toBe("pro");
  });
});

describe("GET /subscription", () => {
  it("should return active subscription status", async () => {
    const subscription = { status: "active", expires_at: "2026-12-31" };

    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [subscription] });

    const res = await request(app)
      .get("/subscription")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(subscription);
  });

  it("should return inactive when no subscription exists", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .get("/subscription")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "inactive" });
  });
});

describe("POST /subscribe", () => {
  const ADMIN_KEY = "test-admin-key";

  beforeEach(() => {
    process.env.ADMIN_API_KEY = ADMIN_KEY;
  });

  afterEach(() => {
    delete process.env.ADMIN_API_KEY;
  });

  it("should activate subscription with the admin key", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 1 }] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .post("/subscribe")
      .set("x-admin-key", ADMIN_KEY)
      .send({ email: "Test@Example.com", plan: "pro" });

    expect(res.status).toBe(200);
    expect(res.body.message).toBe("Subscription activated");
    expect(res.body.plan).toBe("pro");
    expect(mockQuery.mock.calls[0][1]).toEqual(["test@example.com"]);
    expect(mockQuery.mock.calls[1][1][2]).toBe("pro");
  });

  it("should default to the starter plan", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 1 }] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .post("/subscribe")
      .set("x-admin-key", ADMIN_KEY)
      .send({ email: "test@example.com" });

    expect(res.status).toBe(200);
    expect(res.body.plan).toBe("starter");
  });

  it("should reject a regular user API key", async () => {
    const res = await request(app)
      .post("/subscribe")
      .set("x-api-key", VALID_API_KEY)
      .send({ email: "test@example.com" });

    expect(res.status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("should reject a wrong admin key", async () => {
    const res = await request(app)
      .post("/subscribe")
      .set("x-admin-key", "wrong-key")
      .send({ email: "test@example.com" });

    expect(res.status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("should be disabled when ADMIN_API_KEY is not set", async () => {
    delete process.env.ADMIN_API_KEY;

    const res = await request(app)
      .post("/subscribe")
      .set("x-admin-key", "")
      .send({ email: "test@example.com" });

    expect(res.status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("should reject an unknown plan", async () => {
    const res = await request(app)
      .post("/subscribe")
      .set("x-admin-key", ADMIN_KEY)
      .send({ email: "test@example.com", plan: "free" });

    expect(res.status).toBe(400);
  });

  it("should return 404 when user is not found", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .post("/subscribe")
      .set("x-admin-key", ADMIN_KEY)
      .send({ email: "nonexistent@example.com" });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "User not found" });
  });
});

describe("GET /api-keys", () => {
  it("should return list of API keys", async () => {
    const keys = [
      { api_key: "key-1", active: true, created_at: "2026-01-01" },
      { api_key: "key-2", active: false, created_at: "2025-12-01" },
    ];

    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: keys });

    const res = await request(app)
      .get("/api-keys")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(keys);
  });
});

describe("DELETE /api-keys/:key", () => {
  it("should revoke an API key successfully", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [{ api_key: "key-to-revoke" }] });

    const res = await request(app)
      .delete("/api-keys/key-to-revoke")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: "API key revoked" });
  });

  it("should return 404 when key is not found", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .delete("/api-keys/nonexistent-key")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: "API key not found or already revoked",
    });
  });
});

describe("pruneOldUsage", () => {
  it("deletes usage rows older than the 12-month retention window", async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 3 });

    await pruneOldUsage();

    expect(mockQuery.mock.calls[0][0]).toMatch(/DELETE FROM api_usage WHERE month </);
    expect(mockQuery.mock.calls[0][1]).toEqual([12]);
  });

  it("deletes request_log rows older than 90 days", async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 0 });
    mockQuery.mockResolvedValueOnce({ rowCount: 5 });

    await pruneOldUsage();

    expect(mockQuery.mock.calls[1][0]).toMatch(/DELETE FROM request_log WHERE created_at </);
    expect(mockQuery.mock.calls[1][1]).toEqual([90]);
  });

  it("never throws when the database errors", async () => {
    mockQuery.mockRejectedValueOnce(new Error("db down"));
    await expect(pruneOldUsage()).resolves.toBeUndefined();
  });
});

describe("activation nudge", () => {
  it("claims verified users with no lookups in the 24h–7d window, then emails each once", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: "u1", email: "a@ship.co" }, { id: "u2", email: "b@ship.co" }] });

    await sendActivationNudges();

    const sql = mockQuery.mock.calls[0][0];
    expect(sql).toMatch(/SET activation_nudged_at = NOW\(\)/);
    expect(sql).toMatch(/activation_nudged_at IS NULL/);
    expect(sql).toMatch(/verified_at < now\(\) - interval '24 hours'/);
    expect(sql).toMatch(/verified_at > now\(\) - interval '7 days'/);
    expect(sql).toMatch(/NOT EXISTS \(SELECT 1 FROM api_usage/);
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
    expect(mockSendEmail.mock.calls[0][0].to).toBe("a@ship.co");
    expect(mockSendEmail.mock.calls[0][0].html).toMatch(/#login/);
    expect(mockCapture).toHaveBeenCalledWith(expect.objectContaining({ distinctId: "u1", event: "activation_nudge_sent" }));
  });

  it("sends nothing when no one qualifies", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await sendActivationNudges();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("keeps going when one email fails", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: "u1", email: "a@ship.co" }, { id: "u2", email: "b@ship.co" }] });
    mockSendEmail.mockRejectedValueOnce(new Error("bounce"));
    await expect(sendActivationNudges()).resolves.toBeUndefined();
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
  });

  it("never throws when the database errors", async () => {
    mockQuery.mockRejectedValueOnce(new Error("db down"));
    await expect(sendActivationNudges()).resolves.toBeUndefined();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});

describe("usage alert emails", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("emails once when a request crosses 80% of the plan", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [{ plan: "starter", status: "active", expires_at: new Date(Date.now() + 86400000) }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 4001 }] }); // 3999 -> 4001 crosses 4000
    mockQuery.mockResolvedValueOnce({ rows: [{ email: "captain@vesselmail.io" }] }); // flag claimed
    mockQuery.mockResolvedValueOnce({ rows: [] }); // vessel query

    const res = await request(app)
      .post("/vessels")
      .set("x-api-key", VALID_API_KEY)
      .send({ imos: [1234567, 7654321] });
    await flush();

    expect(res.status).toBe(200);
    expect(mockQuery.mock.calls[3][0]).toMatch(/SET warned_80 = TRUE/);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockSendEmail.mock.calls[0][0].to).toBe("captain@vesselmail.io");
    expect(mockSendEmail.mock.calls[0][0].subject).toMatch(/80%/);
  });

  it("doesn't email when this month's alert was already sent", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [{ plan: "starter", status: "active", expires_at: new Date(Date.now() + 86400000) }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 4001 }] });
    mockQuery.mockResolvedValueOnce({ rows: [] }); // flag already set
    mockQuery.mockResolvedValueOnce({ rows: [] });

    await request(app).post("/vessels").set("x-api-key", VALID_API_KEY).send({ imos: [1234567, 7654321] });
    await flush();

    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("skips the 80% email on the free plan, where it would arrive one lookup before the 100% one", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [] }); // free plan
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 4 }] });
    mockQuery.mockResolvedValueOnce({ rows: [] }); // vessel query

    await request(app).post("/vessels").set("x-api-key", VALID_API_KEY).send({ imos: [1234567] });
    await flush();

    expect(mockQuery).toHaveBeenCalledTimes(4);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("doesn't email below the threshold", async () => {
    mockAuthMiddleware();
    mockUsageUnderLimit();
    mockQuery.mockResolvedValueOnce({ rows: [] });

    await request(app).post("/vessels").set("x-api-key", VALID_API_KEY).send({ imos: [1234567] });
    await flush();

    expect(mockQuery).toHaveBeenCalledTimes(4);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("doesn't send the 100% alert when a batch is refused but quota remains", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] }); // refused: 20 IMOs don't fit
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 2 }] });

    const imos = Array.from({ length: 20 }, (_, i) => 1000000 + i);
    const res = await request(app).post("/vessels").set("x-api-key", VALID_API_KEY).send({ imos });
    await flush();

    expect(res.status).toBe(429);
    expect(res.body.error).toMatch(/Monthly lookup limit reached: this request needs 20 lookups and you have 3 left/);
    expect(mockQuery).toHaveBeenCalledTimes(4);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("sends the 100% alert when a request is refused", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] }); // refused
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 5 }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ email: "captain@vesselmail.io" }] });

    const res = await request(app).post("/vessels").set("x-api-key", VALID_API_KEY).send({ imos: [1234567] });
    await flush();

    expect(res.status).toBe(429);
    expect(mockQuery.mock.calls[4][0]).toMatch(/SET warned_100 = TRUE/);
    expect(mockSendEmail.mock.calls[0][0].html).toMatch(/#pricing/);
  });
});

describe("POST /billing/checkout", () => {
  it("creates a Stripe Checkout session for the chosen plan", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [{ email: "captain@vesselmail.io", stripe_customer_id: null, stripe_subscription_id: null, status: null }] });
    mockStripe.checkout.sessions.create.mockResolvedValueOnce({ url: "https://checkout.stripe.com/c/pay/cs_test" });

    const res = await request(app)
      .post("/billing/checkout")
      .set("x-api-key", VALID_API_KEY)
      .send({ plan: "pro" });

    expect(res.status).toBe(200);
    expect(res.body.url).toBe("https://checkout.stripe.com/c/pay/cs_test");
    const params = mockStripe.checkout.sessions.create.mock.calls[0][0];
    expect(params.mode).toBe("subscription");
    expect(params.line_items).toEqual([{ price: "price_pro", quantity: 1 }]);
    expect(params.customer_email).toBe("captain@vesselmail.io");
    expect(params.subscription_data.metadata.userId).toBe("1");
  });

  it("reuses an existing Stripe customer", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [{ email: "captain@vesselmail.io", stripe_customer_id: "cus_1", stripe_subscription_id: "sub_old", status: "inactive", expires_at: new Date(Date.now() - 86400000).toISOString() }] });
    mockStripe.checkout.sessions.create.mockResolvedValueOnce({ url: "https://checkout.stripe.com/x" });

    await request(app).post("/billing/checkout").set("x-api-key", VALID_API_KEY).send({ plan: "starter" });

    const params = mockStripe.checkout.sessions.create.mock.calls[0][0];
    expect(params.customer).toBe("cus_1");
    expect(params.customer_email).toBeUndefined();
  });

  it("rejects unknown plans", async () => {
    mockAuthMiddleware();
    const res = await request(app).post("/billing/checkout").set("x-api-key", VALID_API_KEY).send({ plan: "enterprise" });
    expect(res.status).toBe(400);
    expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("sends active subscribers to the billing portal instead", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [{ email: "captain@vesselmail.io", stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1", status: "active", expires_at: new Date(Date.now() + 86400000).toISOString() }] });

    const res = await request(app).post("/billing/checkout").set("x-api-key", VALID_API_KEY).send({ plan: "pro" });

    expect(res.status).toBe(409);
    expect(res.body.portal).toBe(true);
    expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("blocks checkout for plans granted by hand, without offering the portal", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [{ email: "captain@vesselmail.io", stripe_customer_id: null, stripe_subscription_id: null, status: "active", expires_at: new Date(Date.now() + 86400000).toISOString() }] });

    const res = await request(app).post("/billing/checkout").set("x-api-key", VALID_API_KEY).send({ plan: "starter" });

    expect(res.status).toBe(409);
    expect(res.body.portal).toBeUndefined();
    expect(res.body.error).toMatch(/managed by our team/);
    expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("allows checkout once a hand-granted plan has expired", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [{ email: "captain@vesselmail.io", stripe_customer_id: null, stripe_subscription_id: null, status: "active", expires_at: new Date(Date.now() - 86400000).toISOString() }] });
    mockStripe.checkout.sessions.create.mockResolvedValueOnce({ url: "https://checkout.stripe.com/x" });

    const res = await request(app).post("/billing/checkout").set("x-api-key", VALID_API_KEY).send({ plan: "starter" });

    expect(res.status).toBe(200);
  });
});

describe("POST /billing/portal", () => {
  it("opens the portal for a customer", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [{ stripe_customer_id: "cus_1" }] });
    mockStripe.billingPortal.sessions.create.mockResolvedValueOnce({ url: "https://billing.stripe.com/p/session" });

    const res = await request(app).post("/billing/portal").set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body.url).toBe("https://billing.stripe.com/p/session");
    expect(mockStripe.billingPortal.sessions.create.mock.calls[0][0].customer).toBe("cus_1");
  });

  it("returns 404 for users who never subscribed", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await request(app).post("/billing/portal").set("x-api-key", VALID_API_KEY);
    expect(res.status).toBe(404);
  });
});

describe("POST /billing/webhook", () => {
  const periodEnd = Math.floor(Date.now() / 1000) + 30 * 86400;
  const subscription = (overrides = {}) => ({
    id: "sub_1",
    status: "active",
    customer: "cus_1",
    metadata: { userId: "user-uuid" },
    items: { data: [{ price: { id: "price_starter" }, current_period_end: periodEnd }] },
    ...overrides,
  });

  function postEvent(event) {
    mockStripe.webhooks.constructEvent.mockReturnValueOnce(event);
    return request(app)
      .post("/billing/webhook")
      .set("stripe-signature", "t=1,v1=sig")
      .set("Content-Type", "application/json")
      .send(JSON.stringify(event));
  }

  it("rejects requests with a bad signature", async () => {
    mockStripe.webhooks.constructEvent.mockImplementationOnce(() => { throw new Error("bad sig"); });
    const res = await request(app).post("/billing/webhook").set("Content-Type", "application/json").send("{}");
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("verifies the signature against the raw body", async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValueOnce(subscription());
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await postEvent({ type: "customer.subscription.updated", data: { object: { id: "sub_1" } } });
    const [body, sig, secret] = mockStripe.webhooks.constructEvent.mock.calls[0];
    expect(Buffer.isBuffer(body)).toBe(true);
    expect(sig).toBe("t=1,v1=sig");
    expect(secret).toBe("whsec_test");
  });

  it("activates the plan when checkout completes", async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValueOnce(subscription());
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await postEvent({ type: "checkout.session.completed", data: { object: { mode: "subscription", subscription: "sub_1" } } });

    expect(res.status).toBe(200);
    expect(mockStripe.subscriptions.retrieve).toHaveBeenCalledWith("sub_1");
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO subscriptions/);
    expect(params[0]).toBe("user-uuid");
    expect(params[1]).toBe("active");
    expect(params[2].getTime()).toBeGreaterThan(periodEnd * 1000); // period end plus grace
    expect(params.slice(3)).toEqual(["starter", "cus_1", "sub_1", true]);
  });

  it("maps the Pro price to the pro plan on upgrade", async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValueOnce(
      subscription({ items: { data: [{ price: { id: "price_pro" }, current_period_end: periodEnd }] } })
    );
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await postEvent({ type: "customer.subscription.updated", data: { object: { id: "sub_1" } } });
    expect(mockQuery.mock.calls[0][1][3]).toBe("pro");
  });

  it("downgrades to free when the subscription ends", async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValueOnce(subscription({ status: "canceled" }));
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await postEvent({ type: "customer.subscription.deleted", data: { object: { id: "sub_1" } } });
    const [sql, params] = mockQuery.mock.calls[0];
    expect(params[1]).toBe("inactive"); // DB CHECK allows only active/inactive
    expect(params[2].getTime()).toBeLessThanOrEqual(Date.now());
    // An ended subscription only updates the row if it's the one on record (or none is).
    expect(sql).toMatch(/WHERE \$7 OR subscriptions.stripe_subscription_id IS NULL OR subscriptions.stripe_subscription_id = \$6/);
    expect(params[6]).toBe(false);
  });

  it("lets a live subscription replace whatever is on the row", async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValueOnce(subscription({ id: "sub_new" }));
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await postEvent({ type: "customer.subscription.created", data: { object: { id: "sub_new" } } });
    expect(mockQuery.mock.calls[0][1][6]).toBe(true);
  });

  it("acknowledges events for users that no longer exist", async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValueOnce(subscription());
    mockQuery.mockRejectedValueOnce(Object.assign(new Error("fk"), { code: "23503", detail: "user missing" }));
    const res = await postEvent({ type: "customer.subscription.updated", data: { object: { id: "sub_1" } } });
    expect(res.status).toBe(200);
  });

  it("ignores unrelated events", async () => {
    const res = await postEvent({ type: "invoice.created", data: { object: {} } });
    expect(res.status).toBe(200);
    expect(mockStripe.subscriptions.retrieve).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("returns 500 so Stripe retries when the database fails", async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValueOnce(subscription());
    mockQuery.mockRejectedValueOnce(new Error("db down"));
    const res = await postEvent({ type: "customer.subscription.updated", data: { object: { id: "sub_1" } } });
    expect(res.status).toBe(500);
  });
});

describe("GET /demo/:imo", () => {
  it("returns one vessel without an API key", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ imo: 9200079, vessel_name: "NORDIC AURORA", class: "DNV" }] });
    const res = await request(app).get("/demo/9200079");
    expect(res.status).toBe(200);
    expect(res.body.class).toBe("DNV");
    expect(mockQuery.mock.calls[0][1]).toEqual([9200079]);
  });

  it("rejects malformed IMO numbers without querying", async () => {
    const res = await request(app).get("/demo/12ab");
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("returns 404 for unknown vessels", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await request(app).get("/demo/1234567");
    expect(res.status).toBe(404);
  });
});

describe("analytics", () => {
  const events = () => mockCapture.mock.calls.map(([c]) => c);

  it("tracks signups by user id, never by email", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: "user-uuid" }] });
    await request(app).post("/register").send({ email: "captain@vesselmail.io", password: "password123" });

    expect(events()).toEqual([{ distinctId: "user-uuid", event: "user_signed_up", properties: { source: "api" } }]);
    expect(JSON.stringify(mockCapture.mock.calls)).not.toMatch(/vesselmail/);
  });

  it("tracks API lookups with batch size and hits", async () => {
    mockAuthMiddleware();
    mockUsageUnderLimit();
    mockQuery.mockResolvedValueOnce({ rows: [{ imo: 1234567 }] });
    await request(app).post("/vessels").set("x-api-key", VALID_API_KEY).send({ imos: [1234567, 7654321] });

    expect(events()).toEqual([{ distinctId: "1", event: "api_lookup", properties: { imos: 2, found: 1, plan: "free", source: "api" } }]);
  });

  it("tracks refused lookups as usage_limit_reached", async () => {
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 5 }] });
    await request(app).post("/vessels").set("x-api-key", VALID_API_KEY).send({ imos: [1234567] });

    expect(events().map((e) => e.event)).toContain("usage_limit_reached");
    expect(events().map((e) => e.event)).not.toContain("api_lookup");
  });

  it("tracks subscription starts from checkout but not the duplicate created event", async () => {
    const sub = {
      id: "sub_1", status: "active", customer: "cus_1", metadata: { userId: "user-uuid" },
      items: { data: [{ price: { id: "price_pro" }, current_period_end: Math.floor(Date.now() / 1000) + 86400 }] },
    };
    for (const type of ["customer.subscription.created", "checkout.session.completed"]) {
      mockStripe.webhooks.constructEvent.mockReturnValueOnce({ type, data: { object: { id: "sub_1", mode: "subscription", subscription: "sub_1" } } });
      mockStripe.subscriptions.retrieve.mockResolvedValueOnce(sub);
      mockQuery.mockResolvedValueOnce({ rows: [] });
      await request(app).post("/billing/webhook").set("stripe-signature", "sig").set("Content-Type", "application/json").send("{}");
    }

    expect(events()).toEqual([{ distinctId: "user-uuid", event: "subscription_started", properties: { plan: "pro", stripe_status: "active", source: "api" } }]);
  });
});

describe("POST /mcp (remote MCP)", () => {
  const rpc = (method, params = {}, id = 1) => ({ jsonrpc: "2.0", id, method, params });
  const post = (body, key) => {
    const r = request(app).post("/mcp").set("Accept", "application/json, text/event-stream").set("Content-Type", "application/json");
    if (key) r.set("Authorization", `Bearer ${key}`);
    return r.send(body);
  };
  const callTool = (name, args, key) => post(rpc("tools/call", { name, arguments: args }), key);
  const toolText = (res) => res.body.result.content[0].text;

  it("initializes and lists three read-only tools with titles", async () => {
    const init = await post(rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }));
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe("vessel-class-finder");

    const list = await post(rpc("tools/list", {}, 2));
    const tools = list.body.result.tools;
    expect(tools.map((t) => t.name).sort()).toEqual(["check_usage", "lookup_vessel", "lookup_vessels"]);
    for (const t of tools) {
      expect(t.title || t.annotations.title).toBeTruthy();
      expect(t.annotations.readOnlyHint).toBe(true);
    }
  });

  it("looks up one ship without a key", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ imo: "9321483", vessel_name: "EMMA MAERSK", class: "ABS", status: "Delivered" }] });
    const res = await callTool("lookup_vessel", { imo: "9321483" });
    const out = JSON.parse(toolText(res));
    expect(out.found).toBe(true);
    expect(out.vessel.in_class).toBe(true);
    expect(mockQuery.mock.calls[0][1]).toEqual([[9321483]]);
  });

  it("reports ships missing from IACS data as not found", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const out = JSON.parse(toolText(await callTool("lookup_vessel", { imo: "1234567" })));
    expect(out.found).toBe(false);
  });

  it("rejects malformed IMOs without querying", async () => {
    const res = await callTool("lookup_vessel", { imo: "12ab" });
    expect(res.body.result.isError).toBe(true);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("requires an API key for batch lookups", async () => {
    const res = await callTool("lookup_vessels", { imos: ["9321483"] });
    expect(res.body.result.isError).toBe(true);
    expect(toolText(res)).toMatch(/API key/);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("rejects an invalid API key with 401", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await post(rpc("tools/list"), "bad-key");
    expect(res.status).toBe(401);
  });

  it("charges batch lookups to the key's plan", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ user_id: "user-uuid" }] }); // key -> user
    mockQuery.mockResolvedValueOnce({ rows: [] }); // subscription: free
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 2 }] }); // charge 2
    mockQuery.mockResolvedValueOnce({ rows: [{ imo: "9321483", class: "NV", status: "Withdrawn" }] });
    const res = await callTool("lookup_vessels", { imos: ["9321483", "9074729", "9321483"] }, "good-key");
    const out = JSON.parse(toolText(res));
    expect(out.requested).toBe(2);
    expect(out.not_found).toEqual(["9074729"]);
    expect(out.vessels[0].in_class).toBe(false);
    expect(mockQuery.mock.calls[2][1][2]).toBe(2); // cost charged
  });

  it("returns a limit error when the plan is used up", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ user_id: "user-uuid" }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] }); // refused
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 5 }] });
    const res = await callTool("lookup_vessels", { imos: ["9321483"] }, "good-key");
    expect(res.body.result.isError).toBe(true);
    expect(toolText(res)).toMatch(/limit reached/);
  });

  it("rejects GET with 405 (stateless server)", async () => {
    const res = await request(app).get("/mcp");
    expect(res.status).toBe(405);
  });
});

describe("request attribution", () => {
  const SECRET = "placeholder-proxy-secret";
  const rows = () => logWrites.mock.calls.map(([row]) => row);
  const lastRow = async () => {
    await vi.waitFor(() => expect(logWrites).toHaveBeenCalled());
    return rows().at(-1);
  };
  const events = () => mockCapture.mock.calls.map(([c]) => c);
  const lookup = () => {
    mockAuthMiddleware();
    mockUsageUnderLimit();
    mockQuery.mockResolvedValueOnce({ rows: [{ imo: 1234567 }] });
  };

  beforeEach(() => { process.env.RAPIDAPI_PROXY_SECRET = SECRET; });
  afterEach(() => {
    delete process.env.RAPIDAPI_PROXY_SECRET;
    delete process.env.IP_HASH_SALT;
    delete process.env.ADMIN_API_KEY;
  });

  it("logs normal x-api-key calls as channel rest with the user id", async () => {
    lookup();
    const res = await request(app).post("/vessels").set("x-api-key", VALID_API_KEY).send({ imos: [1234567, 7654321] });
    expect(res.status).toBe(200);
    const row = await lastRow();
    expect(row).toMatchObject({ channel: "rest", user_id: 1, imo_count: 2, status: 200 });
    expect(row.rapidapi_user).toBeUndefined();
  });

  it("logs refused requests too, without counting lookups", async () => {
    const res = await request(app).post("/vessels").send({ imos: [1234567] });
    expect(res.status).toBe(403);
    expect(await lastRow()).toMatchObject({ channel: "rest", user_id: null, status: 403 });
    expect((await lastRow()).imo_count).toBeUndefined();
  });

  it("records RapidAPI subscriber and plan when the proxy secret matches, and still charges the shared account", async () => {
    lookup();
    const res = await request(app)
      .post("/vessels")
      .set("x-api-key", VALID_API_KEY)
      .set("X-RapidAPI-Proxy-Secret", SECRET)
      .set("X-RapidAPI-User", "alice")
      .set("X-RapidAPI-Subscription", "pro")
      .send({ imos: [1234567] });

    expect(res.status).toBe(200);
    // Auth and billing unchanged: the key is looked up and the key's account is charged.
    expect(mockQuery.mock.calls[0][1]).toEqual([VALID_API_KEY]);
    expect(mockQuery.mock.calls[2][0]).toMatch(/INSERT INTO api_usage/);
    expect(mockQuery.mock.calls[2][1][0]).toBe(1);
    expect(await lastRow()).toMatchObject({ channel: "rapidapi", user_id: 1, rapidapi_user: "alice", rapidapi_plan: "PRO", imo_count: 1 });
    expect(events()).toEqual([{
      distinctId: "rapidapi:alice",
      event: "api_lookup",
      properties: { imos: 1, found: 1, channel: "rapidapi", plan: "PRO", account_plan: "free", source: "api" },
    }]);
  });

  it("does not let a matching proxy secret replace the API key", async () => {
    const res = await request(app)
      .post("/vessels")
      .set("X-RapidAPI-Proxy-Secret", SECRET)
      .set("X-RapidAPI-User", "alice")
      .send({ imos: [1234567] });
    expect(res.status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("ignores X-RapidAPI-User when the proxy secret is wrong", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    lookup();
    const res = await request(app)
      .post("/vessels")
      .set("x-api-key", VALID_API_KEY)
      .set("X-RapidAPI-Proxy-Secret", "wrong-secret")
      .set("X-RapidAPI-User", "mallory")
      .send({ imos: [1234567] });

    expect(res.status).toBe(200);
    const row = await lastRow();
    expect(row.channel).toBe("rest");
    expect(row.rapidapi_user).toBeUndefined();
    expect(events()[0].distinctId).toBe("1");
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/does not match/));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/wrong-secret/);
    warn.mockRestore();
  });

  it("ignores RapidAPI headers when RAPIDAPI_PROXY_SECRET is unset", async () => {
    delete process.env.RAPIDAPI_PROXY_SECRET;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockAuthMiddleware();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [{ request_count: 3 }] });
    await request(app).get("/usage").set("x-api-key", VALID_API_KEY)
      .set("X-RapidAPI-Proxy-Secret", SECRET).set("X-RapidAPI-User", "alice");
    expect(await lastRow()).toMatchObject({ channel: "rest", user_id: 1 });
    warn.mockRestore();
  });

  it("hashes the first X-Forwarded-For IP with the salt and never stores the raw IP", async () => {
    process.env.IP_HASH_SALT = "placeholder-salt";
    lookup();
    await request(app).post("/vessels").set("x-api-key", VALID_API_KEY)
      .set("X-Forwarded-For", "203.0.113.7, 10.0.0.1").send({ imos: [1234567] });

    const row = await lastRow();
    const { createHash } = await import("crypto");
    expect(row.ip_hash).toBe(createHash("sha256").update("placeholder-salt203.0.113.7").digest("hex"));
    expect(JSON.stringify(row)).not.toMatch(/203\.0\.113\.7/);
  });

  it("stores no ip_hash when IP_HASH_SALT is unset", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    lookup();
    await request(app).post("/vessels").set("x-api-key", VALID_API_KEY)
      .set("X-Forwarded-For", "203.0.113.7").send({ imos: [1234567] });
    expect((await lastRow()).ip_hash).toBeNull();
    vi.mocked(console.warn).mockRestore();
  });

  it("keeps /vessels working when the request_log insert fails", async () => {
    logWrites.mockRestore();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    lookup();
    mockQuery.mockRejectedValueOnce(new Error("relation request_log does not exist"));

    const res = await request(app).post("/vessels").set("x-api-key", VALID_API_KEY).send({ imos: [1234567] });

    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(mockQuery.mock.calls.some(([sql]) => /INSERT INTO request_log/.test(sql))).toBe(true));
    await vi.waitFor(() => expect(err).toHaveBeenCalled());
    err.mockRestore();
  });

  it("keeps /mcp working when the request_log insert fails", async () => {
    logWrites.mockRestore();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    mockQuery.mockResolvedValueOnce({ rows: [{ imo: "9321483", class: "ABS", status: "Delivered" }] });
    mockQuery.mockRejectedValueOnce(new Error("db down"));

    const res = await request(app).post("/mcp")
      .set("Accept", "application/json, text/event-stream").set("Content-Type", "application/json")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup_vessel", arguments: { imo: "9321483" } } });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body.result.content[0].text).found).toBe(true);
    await vi.waitFor(() => expect(mockQuery.mock.calls.some(([sql]) => /INSERT INTO request_log/.test(sql))).toBe(true));
    err.mockRestore();
  });

  it("logs MCP calls with method, tool and client", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await request(app).post("/mcp")
      .set("Accept", "application/json, text/event-stream").set("Content-Type", "application/json")
      .set("User-Agent", "openai-mcp/1.0.0 (Codex)")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup_vessel", arguments: { imo: "1234567" } } });
    expect(await lastRow()).toMatchObject({ channel: "mcp", mcp_method: "tools/call", mcp_tool: "lookup_vessel", client_name: "codex", imo_count: 1, user_id: null });
  });
});

describe("GET /admin/usage-report", () => {
  const ADMIN_KEY = "placeholder-admin-key";
  beforeEach(() => { process.env.ADMIN_API_KEY = ADMIN_KEY; });
  afterEach(() => { delete process.env.ADMIN_API_KEY; });

  it("requires the admin key", async () => {
    expect((await request(app).get("/admin/usage-report")).status).toBe(403);
    expect((await request(app).get("/admin/usage-report").set("x-admin-key", "wrong")).status).toBe(403);
    expect((await request(app).get("/admin/usage-report").set("x-api-key", VALID_API_KEY)).status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("returns grouped aggregates over the requested window", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ channel: "mcp", client_name: "claude", requests: 12, lookups: 9 }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ rapidapi_user: "alice", plan: "PRO", requests: 4, lookups: 40 }] });
    mockQuery.mockResolvedValueOnce({ rows: [
      { mcp_method: "tools/call", mcp_tool: "lookup_vessel", user_agent: "Claude-User", requests: 2 },
      { mcp_method: "tools/call", mcp_tool: "lookup_vessel", user_agent: "Mozilla/5.0 (compatible; Claude-User/1.0)", requests: 3 },
      { mcp_method: "initialize", mcp_tool: null, user_agent: "Claude-User", requests: 4 },
      { mcp_method: "initialize", mcp_tool: null, user_agent: "openai-mcp/1.0.0", requests: 1 },
    ] });
    mockQuery.mockResolvedValueOnce({ rows: [{ client_name: "claude-ai", client_version: "0.1.0", initializes: 4 }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ day: "2026-12-16", channel: "rest", requests: 3, lookups: 5 }] });

    const res = await request(app).get("/admin/usage-report?days=7").set("x-admin-key", ADMIN_KEY);

    expect(res.status).toBe(200);
    expect(res.body.days).toBe(7);
    expect(res.body.by_channel_client[0].client_name).toBe("claude");
    expect(res.body.top_rapidapi_users[0]).toMatchObject({ rapidapi_user: "alice", lookups: 40 });
    expect(res.body.per_day).toHaveLength(1);
    // The MCP funnel lines up by platform: user agents are mapped and merged.
    expect(res.body.mcp_methods).toEqual([
      { mcp_method: "tools/call", mcp_tool: "lookup_vessel", platform: "claude", requests: 5 },
      { mcp_method: "initialize", mcp_tool: null, platform: "claude", requests: 4 },
      { mcp_method: "initialize", mcp_tool: null, platform: "chatgpt", requests: 1 },
    ]);
    expect(res.body.mcp_declared_clients[0].client_name).toBe("claude-ai");
    expect(JSON.stringify(res.body)).not.toMatch(/user_agent/);
    for (const [sql, params] of mockQuery.mock.calls) {
      expect(sql).toMatch(/FROM request_log/);
      // ip_hash only ever appears inside count(DISTINCT ...), never as a returned column.
      expect(sql.replace(/count\(DISTINCT ip_hash\)/g, "")).not.toMatch(/ip_hash|api_key/);
      expect(params).toEqual([7]);
    }
  });

  it("clamps days to the 90-day retention window", async () => {
    for (let i = 0; i < 5; i++) mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await request(app).get("/admin/usage-report?days=1000").set("x-admin-key", ADMIN_KEY);
    expect(res.body.days).toBe(90);
    expect(mockQuery.mock.calls[0][1]).toEqual([90]);
  });
});

describe("GET /.well-known/openai-apps-challenge", () => {
  afterEach(() => { delete process.env.OPENAI_APPS_CHALLENGE; });

  it("returns 404 when no challenge token is configured", async () => {
    const res = await request(app).get("/.well-known/openai-apps-challenge");
    expect(res.status).toBe(404);
  });

  it("returns the exact token as plain text", async () => {
    process.env.OPENAI_APPS_CHALLENGE = " tok_abc123\n";
    const res = await request(app).get("/.well-known/openai-apps-challenge");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/plain/);
    expect(res.text).toBe("tok_abc123");
  });
});
