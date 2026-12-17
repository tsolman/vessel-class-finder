// 📌 Request attribution: who called the API, through which channel (REST, MCP or
// RapidAPI), and with which client. Rows go to the request_log table (kept 90 days)
// and feed GET /admin/usage-report. Raw IPs are never stored, only a salted hash.
import { createHash, timingSafeEqual } from "crypto";

export const CHANNELS = ["rest", "mcp", "rapidapi"];
export const REQUEST_LOG_RETENTION_DAYS = 90;

const MAX_TEXT = 200;

// Trims a header-ish value to a bounded string, or null.
export function clip(value, max = MAX_TEXT) {
    if (typeof value !== "string") return null;
    const v = value.trim();
    return v ? v.slice(0, max) : null;
}

// First X-Forwarded-For entry (the original client), falling back to the socket IP.
export function clientIp(req) {
    const xff = req.headers?.["x-forwarded-for"];
    const first = typeof xff === "string" ? xff.split(",")[0].trim() : "";
    return first || req.ip || null;
}

let warnedNoSalt = false;

// sha256(IP_HASH_SALT + ip). Without a salt the hash would be reversible by brute
// force over the IPv4 space, so nothing is stored and a single warning is logged.
export function hashIp(ip) {
    const salt = process.env.IP_HASH_SALT;
    if (!salt) {
        if (!warnedNoSalt) {
            console.warn("⚠️  IP_HASH_SALT is not set; request_log.ip_hash will be null");
            warnedNoSalt = true;
        }
        return null;
    }
    if (!ip) return null;
    return createHash("sha256").update(salt + ip).digest("hex");
}

// Known MCP clients by user agent. Claude and OpenAI call from their own servers, so
// the user agent (not the IP) is what tells the platforms apart.
const CRAWLERS = ["AgentReadyProbe", "PluginFast", "openapps", "EW-Flow"];

export function clientFromUserAgent(ua) {
    if (typeof ua !== "string" || !ua.trim()) return "other";
    if (/Claude-User/i.test(ua)) return "claude";
    if (/openai-mcp/i.test(ua)) return /\(Codex\)/i.test(ua) ? "codex" : "chatgpt";
    const crawler = CRAWLERS.find((name) => ua.toLowerCase().includes(name.toLowerCase()));
    if (crawler) return `crawler:${crawler.toLowerCase()}`;
    return "other";
}

const digest = (s) => createHash("sha256").update(String(s)).digest();

let warnedNoSecret = false;

// Returns { rapidapi_user, rapidapi_plan } when the request carries the RapidAPI proxy
// secret, null when it doesn't. X-RapidAPI-User is only trusted once the secret matched.
// Returns { mismatch: true } when the header is present but wrong. With no
// RAPIDAPI_PROXY_SECRET configured nothing can be verified, so it returns null.
export function rapidapiFromHeaders(headers, secret = process.env.RAPIDAPI_PROXY_SECRET) {
    const provided = headers?.["x-rapidapi-proxy-secret"];
    if (typeof provided !== "string" || !provided) return null;
    if (!secret) {
        if (!warnedNoSecret) {
            console.warn("⚠️  RAPIDAPI_PROXY_SECRET is not set; RapidAPI calls are logged as channel rest");
            warnedNoSecret = true;
        }
        return null;
    }
    // Comparing fixed-length digests keeps the comparison constant-time regardless of length.
    if (!timingSafeEqual(digest(provided), digest(secret))) return { mismatch: true };
    return {
        rapidapi_user: clip(headers["x-rapidapi-user"], 100),
        rapidapi_plan: clip(headers["x-rapidapi-subscription"], 32)?.toUpperCase() ?? null,
    };
}

const COLUMNS = [
    "channel", "user_id", "rapidapi_user", "rapidapi_plan", "mcp_method", "mcp_tool",
    "client_name", "client_version", "user_agent", "ip_hash", "imo_count", "status", "duration_ms",
];

const INSERT_SQL = `INSERT INTO request_log (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((_, i) => `$${i + 1}`).join(", ")})`;

let failedWrites = 0;

// Writes one request_log row, fire-and-forget: never throws, never awaited by callers.
// `write` is looked up on the object at call time so tests can replace it.
export function createRequestLog(pool) {
    return {
        write(row) {
            Promise.resolve()
                .then(() => pool.query(INSERT_SQL, COLUMNS.map((c) => row[c] ?? null)))
                .catch((e) => {
                    // Log the first failure and then every 100th, so a DB outage can't flood logs.
                    if (failedWrites++ % 100 === 0) console.error(`⚠️  request_log write failed (${failedWrites} so far):`, e.message);
                });
        },
    };
}

// Starts timing a request and writes its row once the response has finished.
// `build()` runs at finish time, so it sees req.userId, imo counts etc. set later on.
export function logOnFinish(req, res, requestLog, build) {
    const started = process.hrtime.bigint();
    res.on("finish", () => {
        try {
            const row = build();
            if (!row) return;
            requestLog.write({
                user_agent: clip(req.headers["user-agent"], 300),
                ip_hash: hashIp(clientIp(req)),
                status: res.statusCode,
                duration_ms: Number((process.hrtime.bigint() - started) / 1000000n),
                ...row,
            });
        } catch (e) {
            console.error("⚠️  request_log row build failed:", e.message);
        }
    });
}
