// The one place the public site's URLs are set. Every page build.mjs writes, and the
// hand-written pages it copies from scripts/seo/static/, get the API base from here.
// Override for a build with API_BASE_URL, e.g. API_BASE_URL=https://staging.example node scripts/seo/build.mjs
export const SITE = "https://vesselclassfinder.com";
export const API_BASE = (process.env.API_BASE_URL || "https://api.vesselclassfinder.com").replace(/\/+$/, "");
export const MCP_URL = `${API_BASE}/mcp`;
