# Proposal: ISO 8601 dates in the API

Status: draft, not implemented. The API's response format is unchanged.

## Problem

Every date the API returns is a string in the day-first form IACS uses:

| Field | Today | Example |
|---|---|---|
| `date_of_survey` | `DD/MM/YYYY` | `12/07/2023` |
| `date_of_next_survey` | `DD/MM/YYYY` | `24/09/2028` |
| `date_of_latest_status` | `DD/MM/YYYY` | `25/10/2018` |
| `update_date` (only from `POST /vessels`) | `DD/MM/YY` | `10/09/26` |

A missing date is an empty string `""`.

This format causes three problems:

- **It's ambiguous.** `05/03/2026` reads as 3 May in the US and 5 March elsewhere. Spreadsheets in a US locale silently swap day and month, so the Google Sheets snippet can show wrong next-survey dates.
- **It doesn't sort.** As text, `02/01/2027` sorts before `24/09/2026`. Anyone checking "survey due in the next 90 days" has to parse the string first.
- **`update_date` has a two-digit year.** It's the only field that does.

ISO 8601 calendar dates (`YYYY-MM-DD`) fix all three: they're unambiguous, they sort correctly as text, and every language and spreadsheet parses them natively.

## What would change

The proposed form is `YYYY-MM-DD` for all four fields, with `null` instead of `""` when IACS gives no date. `null` is the honest value, and it keeps a bad date from being parsed as a real one.

## Code paths it touches

**Ingest (`app.js`)**
- `formatDate()` turns IACS's `YYYYMMDD` into `DD/MM/YYYY`. Emitting ISO would just be `YYYY-MM-DD`, so it's simpler.
- `extractShipNameAndDate()` takes `update_date` from the ship-name suffix as `DD/MM/YY`. It would need to expand the year to four digits, which `sortableDate()` already assumes means `20YY`.
- `sortableDate()` and `isMoreRecent()` parse `DD/MM/YYYY` for de-duplication. With ISO storage, plain string comparison works and `sortableDate()` can go.
- The staging table `vessel_data_staging` declares the four columns as `TEXT`. They could become `DATE`. The weekly load rebuilds the table, so there are no live rows to migrate. The loader just writes the new type, and the swap into `vessel_data` is unchanged.

**API (`server.js`)**
- `POST /vessels` returns `SELECT *`, so the format comes straight from the column. Under migration Option A below, this query needs explicit columns plus the new fields.
- `GET /demo/:imo` (website lookup box) uses an explicit column list.
- Both just pass values through; no server code does date arithmetic today.

**MCP (`mcp-remote.js`, `mcp/src/`)**
- `COLUMNS` and the tool results for `lookup_vessel` and `lookup_vessels` pass the strings through to the model.
- The tool descriptions name the date fields but not their format. They would need to state it.
- ISO helps most here: models reading `05/03/2026` have the same day/month ambiguity people do.
- The npm package `vessel-class-finder-mcp` calls the REST API, so it inherits whatever `/vessels` returns.

**Website and docs**
- The homepage response example and sample record (`scripts/seo/static/index.html`) both show dates.
- The demo result renderers (the homepage script and `scripts/seo/static/seo-demo.js`) display the string as received. They would need to format ISO for display, e.g. "24 Sep 2028".
- Other pages and docs with example dates:
  - `/api/` reference (`apiPage()` in `scripts/seo/build.mjs`) and the status-code glossary example
  - `scripts/seo/static/blog/vessel-classification-api.html` and `scripts/seo/static/llms.txt`
  - blog posts in `scripts/seo/blog/*.json` that quote dates, plus `BRIEF.md`
  - `openai-plugin/plugin.json` and the README
- The Google Sheets snippet returns `date_of_next_survey` into a cell. ISO is better there, because Sheets parses it as a date in every locale.

**Tests**
- `app.test.js` builds rows with `DD/MM/YYYY` and `DD/MM/YY` dates to test `isMoreRecent()`. Those fixtures and the expected values would change with the ingest.

**Outside this repo**
- The RapidAPI listing's example responses.
- The Claude and OpenAI directory submissions, if their descriptions show a date.

## Migration options

### Option A: add ISO fields alongside the old ones (recommended)

Keep `date_of_survey` etc. exactly as they are. Add `date_of_survey_iso`, `date_of_next_survey_iso`, `date_of_latest_status_iso` and `update_date_iso` (`YYYY-MM-DD` or `null`).

- **Breaks no one.** Strict clients that reject unknown fields are rare; check the RapidAPI consumers' error logs after release to be sure.
- Store ISO in the database and derive the old strings in SQL, e.g. `to_char(date_of_survey, 'DD/MM/YYYY')`. The legacy format then becomes a compatibility shim rather than the source of truth.
- Document the old fields as deprecated on `/api/`, then remove them later under Option C if you want a clean shape.
- Cost: responses grow by about 100 bytes per record, and the two sets of fields look duplicated.

### Option B: opt-in format flag

The client asks for ISO with a query parameter (`POST /vessels?date_format=iso`) or a header (`Accept-Version: 2` / `x-date-format: iso`). With no flag, the response is unchanged.

- Clean responses for those who opt in, and no duplicated fields.
- Every client has to find and set the flag, and the MCP tools need the same switch.
- A query parameter is the easier one to pass through RapidAPI and spreadsheets.
- Cost: two response shapes to test forever, unless it's paired with a cutover (Option C).

### Option C: dated cutover

Announce a date at least 90 days out. Until then, serve both forms (Option A or B). On the date, switch `date_of_*` to ISO and drop the extras.

- Ends with one clean format.
- Needs a way to reach API users: the registered email addresses through Resend, plus RapidAPI's announcement feature for subscribers there.
- Only safe once `request_log` (PR #21) shows which keys are still calling, so you know who to chase before the date.

### Suggested path

1. Ship Option A, storing ISO in the database and deriving the legacy strings in SQL.
2. Switch the website, MCP tool output and docs to the ISO fields. They are ours, so they can move at once. The MCP tools can return ISO only, since models aren't strict clients.
3. Decide later, based on usage, whether a dated cutover (Option C) is worth it to remove the legacy strings from `/vessels`.

## Open questions

- Should a missing date be `null` in the new fields (proposed), or stay `""` for consistency with the old ones?
- `update_date` comes from IACS as a two-digit year. Is "20YY" safe for every row, i.e. is no entry dated 19YY?
- Is any paying customer known to parse the date strings? The usage report's per-key `request_log` data can show who to ask.
