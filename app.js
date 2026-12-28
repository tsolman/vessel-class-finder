import axios from "axios";
import * as cheerio from "cheerio";
import fs from "fs";
import path from "path";
import pkg from 'pg';
import AdmZip from "adm-zip";
import dotenv from "dotenv";
import fsExtra from "fs-extra";
import csvParser from "csv-parser"; // CSV parsing module
import { performance } from "perf_hooks";
import cron from "node-cron";
import { Resend } from "resend";

const { Pool, Client } = pkg;
dotenv.config({ path: "./.env.local" });

// PostgreSQL Connection
const pool = new Pool({
    user: process.env.PGUSER,
    host: process.env.PGHOST,
    database: process.env.PGDATABASE,
    password: process.env.PGPASSWORD,
    port: process.env.DB_PORT,
    ssl: { rejectUnauthorized: false }
});

// What went wrong in this refresh, for the alert email
const problems = [];

function reportProblem(message) {
    console.error(`❌ ${message}`);
    problems.push(message);
}

// "..._<version>.zip" or, when IACS uploads a file again, "..._<version>-<revision>.zip"
function parseZipVersion(url) {
    const match = url.match(/_(\d+)(?:-(\d+))?\.zip$/);
    return match && { version: parseInt(match[1], 10), revision: parseInt(match[2] || "0", 10) };
}

// Newest file first by version, then by revision of the same version
function pickLatestFile(fileLinks) {
    return [...fileLinks].sort((a, b) => b.version - a.version || b.revision - a.revision)[0];
}

// Find "EquasisToIACS_<date>_<version>[-<revision>].zip" URLs anywhere in the page source (e.g. serialized Nuxt data,
// where "/" may be escaped as "\u002F"), returning { url, version, revision } like the <a>-tag scan
function findZipLinksInPayload(html) {
    const source = String(html || "").replace(/\\u002F/gi, "/");
    const urls = new Set(source.match(/https?:\/\/[^"'\s<>]+?_\d+(?:-\d+)?\.zip/g) || []);
    return [...urls].map((url) => ({ url, ...parseZipVersion(url) }));
}

// Function to scrape and get the latest Equasis CSV file URL
async function getLatestEquasisFileUrl() {
    try {
        const response = await axios.get("https://iacs.org.uk/membership/vessels-in-class");
        const $ = cheerio.load(response.data);

        let fileLinks = [];

        $("a").each((index, element) => {
            const text = $(element).text().trim().toLowerCase();
            const link = $(element).attr("href");

            if (text.includes("download file") && link.endsWith(".zip")) {
                const parsed = parseZipVersion(link);
                if (parsed) {
                    fileLinks.push({ url: link.startsWith("http") ? link : "https://iacs.org.uk" + link, ...parsed });
                }
            }
        });

        // The page is now a Nuxt app: the download links live in the embedded page data, not in <a> tags
        if (fileLinks.length === 0) {
            fileLinks = findZipLinksInPayload(response.data);
        }

        if (fileLinks.length === 0) {
            throw new Error("No Equasis Data file found.");
        }

        const latestFile = pickLatestFile(fileLinks);

        console.log(`✅ Found latest Equasis Data URL: ${latestFile.url}`);
        return latestFile.url;
    } catch (error) {
        reportProblem(`Error scraping page: ${error.message}`);
        return null;
    }
}

// Function to download the ZIP file
async function downloadFile(url, outputPath) {
    try {
        const response = await axios({
            method: "GET",
            url,
            responseType: "stream",
        });

        const writer = fs.createWriteStream(outputPath);
        response.data.pipe(writer);

        return new Promise((resolve, reject) => {
            writer.on("finish", resolve);
            writer.on("error", reject);
            response.data.on("error", reject); // pipe() does not pass on a broken connection
        });
    } catch (error) {
        reportProblem(`Error downloading file: ${error.message}`);
    }
}

// Function to extract ZIP and find the CSV file
async function extractZip(zipPath, outputDir) {
    try {
        const zip = new AdmZip(zipPath);
        zip.extractAllTo(outputDir, true);
        console.log(`✅ Extracted ZIP to: ${outputDir}`);

        // Find the extracted CSV file
        const files = fs.readdirSync(outputDir);
        const csvFile = files.find((file) => file.endsWith(".csv"));

        if (!csvFile) {
            throw new Error("No CSV file found in ZIP.");
        }

        return path.join(outputDir, csvFile);
    } catch (error) {
        reportProblem(`Error extracting ZIP file: ${error.message}`);
        return null;
    }
}

// Function to format date (YYYYMMDD -> DD/MM/YYYY)
function formatDate(yyyymmdd) {
    if (!yyyymmdd || isNaN(yyyymmdd) || String(yyyymmdd).length !== 8) return "";
    return `${yyyymmdd.slice(6, 8)}/${yyyymmdd.slice(4, 6)}/${yyyymmdd.slice(0, 4)}`;
}

// Function to extract ship name and update date
function extractShipNameAndDate(shipName) {
    const match = shipName.match(/(.*)\((\d{2}\/\d{2}\/\d{2})\)/);
    if (match) return { shipName: match[1].trim(), updateDate: match[2] };
    return { shipName: shipName.trim(), updateDate: "" };
}

// Function to parse CSV data
async function parseCsv(filePath) {
    return new Promise((resolve, reject) => {
        const parsedData = [];

        fs.createReadStream(filePath)
            .pipe(csvParser({ separator: ";" })) // Define CSV separator
            .on("data", (row) => {
                const { shipName, updateDate } = extractShipNameAndDate(row["SHIP NAME"]);

                parsedData.push({
                    imo: row["IMO"],
                    ship_name: shipName,
                    update_date: updateDate,
                    class: row["CLASS"],
                    date_of_survey: formatDate(row["DATE OF SURVEY"]),
                    date_of_next_survey: formatDate(row["DATE OF NEXT SURVEY"]),
                    date_of_latest_status: formatDate(row["DATE OF LATEST STATUS"]),
                    status: row["STATUS"],
                    reason_for_status: row["REASON FOR THE STATUS"] || "",
                });
            })
            .on("end", () => resolve(parsedData))
            .on("error", reject);
    });
}

// DD/MM/YYYY or DD/MM/YY -> sortable YYYYMMDD ("" when missing)
function sortableDate(value) {
    const match = String(value || "").match(/^(\d{2})\/(\d{2})\/(\d{2}|\d{4})$/);
    if (!match) return "";
    const year = match[3].length === 2 ? `20${match[3]}` : match[3];
    return `${year}${match[2]}${match[1]}`;
}

// Compare two records key by key: true when `a` has the higher value in the first key that differs
function ranksHigher(a, b, keys) {
    for (const key of keys) {
        const [ka, kb] = [key(a), key(b)];
        if (ka !== kb) return ka > kb;
    }
    return false;
}

// Is record `a` more recent than record `b`? Newest row stamp first, then an active record over a
// withdrawn one (class transfer reported in the same update), then latest status / survey dates.
const isMoreRecent = (a, b) => ranksHigher(a, b, [
    (r) => sortableDate(r.update_date),
    (r) => (r.status === "Withdrawn" ? "0" : "1"),
    (r) => sortableDate(r.date_of_latest_status),
    (r) => sortableDate(r.date_of_survey),
]);

// Between societies that class the ship now, the latest status change wins
const hasNewerStatus = (a, b) => ranksHigher(a, b, [
    (r) => sortableDate(r.date_of_latest_status),
    (r) => sortableDate(r.date_of_survey),
    (r) => sortableDate(r.update_date),
]);

// A society stamps every ship on its list each time it sends the list. When a ship leaves the list, its stamp
// stays behind, so a record this much older than the society's newest stamp is no longer on the list.
const LISTED_WITHIN_DAYS = 30;

function daysBetween(older, newer) {
    const time = (d) => Date.UTC(d.slice(0, 4), d.slice(4, 6) - 1, d.slice(6, 8));
    return (time(newer) - time(older)) / 86400000;
}

// The IACS file has one row per survey cycle / class society, oldest first, so a vessel can appear several
// times. Keep one row per IMO: the newest row of a society that classes the ship now, or else the newest row
// of all. Row stamps are only comparable within a society: across societies they tell who sent a list last, so
// comparing them reported the old society's withdrawal instead of the new society's class.
function pickLatestRecords(data) {
    const newestStamp = new Map(); // society -> its newest stamp
    const recordsByImo = new Map(); // IMO -> society -> its newest record of the ship
    for (const vessel of data) {
        if (!vessel.imo || !vessel.ship_name) continue; // Skip records with missing IMO or vessel name
        const stamp = sortableDate(vessel.update_date);
        if (stamp > (newestStamp.get(vessel.class) || "")) newestStamp.set(vessel.class, stamp);

        if (!recordsByImo.has(vessel.imo)) recordsByImo.set(vessel.imo, new Map());
        const bySociety = recordsByImo.get(vessel.imo);
        const current = bySociety.get(vessel.class);
        if (!current || isMoreRecent(vessel, current)) bySociety.set(vessel.class, vessel);
    }

    const classesShipNow = (record) => {
        const stamp = sortableDate(record.update_date);
        return record.status !== "Withdrawn" && stamp !== ""
            && daysBetween(stamp, newestStamp.get(record.class)) <= LISTED_WITHIN_DAYS;
    };
    const best = (records, isBetter) => records.reduce((a, b) => (isBetter(b, a) ? b : a));

    return [...recordsByImo.values()].map((bySociety) => {
        const records = [...bySociety.values()];
        const current = records.filter(classesShipNow);
        return current.length > 0 ? best(current, hasNewerStatus) : best(records, isMoreRecent);
    });
}

// Function to save data into PostgreSQL. Returns whether the new data went live.
async function saveToDatabase(data) {
    const client = await pool.connect();
    const batchSize = 500; // Insert 500 records at a time

    try {
        console.log(`🚀 Deduplicating data before inserting...`);

        // **Step 1: Keep the most recent record per IMO and filter out invalid records**
        const uniqueData = pickLatestRecords(data);

        console.log(`✅ Deduplicated and filtered records. Remaining: ${uniqueData.length}`);

        console.log(`🚀 Preparing staging table before inserting new records...`);
        await client.query("BEGIN");

        await client.query(`
      CREATE TABLE IF NOT EXISTS vessel_data_staging (
        imo BIGINT PRIMARY KEY,
        vessel_name TEXT NOT NULL,
        update_date TEXT,
        class TEXT,
        date_of_survey TEXT,
        date_of_next_survey TEXT,
        date_of_latest_status TEXT,
        status TEXT,
        reason_for_status TEXT
      );
    `);
        await client.query("TRUNCATE vessel_data_staging;");

        console.log(`🚀 Inserting ${uniqueData.length} records in batches...`);

        for (let i = 0; i < uniqueData.length; i += batchSize) {
            let batch = uniqueData.slice(i, i + batchSize);

            const values = [];
            const placeholders = batch.map((vessel, j) => {
                const offset = j * 9;
                values.push(vessel.imo, vessel.ship_name, vessel.update_date, vessel.class, vessel.date_of_survey, vessel.date_of_next_survey, vessel.date_of_latest_status, vessel.status, vessel.reason_for_status);
                return `($${offset+1}, $${offset+2}, $${offset+3}, $${offset+4}, $${offset+5}, $${offset+6}, $${offset+7}, $${offset+8}, $${offset+9})`;
            });

            await client.query(`
        INSERT INTO vessel_data_staging
          (imo, vessel_name, update_date, class, date_of_survey, date_of_next_survey, date_of_latest_status, status, reason_for_status)
        VALUES ${placeholders.join(",")};
      `, values);

            console.log(`✅ Inserted batch ${Math.ceil(i / batchSize) + 1}/${Math.ceil(uniqueData.length / batchSize)}`);
        }

        console.log(`🚀 Creating indexes for better performance...`);
        await client.query(`
      CREATE INDEX idx_staging_vessel_name ON vessel_data_staging(vessel_name);
    `);

        await client.query("DROP TABLE IF EXISTS vessel_data CASCADE;");
        await client.query("ALTER TABLE vessel_data_staging RENAME TO vessel_data;");
        await client.query("ALTER INDEX idx_staging_vessel_name RENAME TO idx_vessel_name;");

        await client.query("COMMIT;");
        console.log(`✅ Successfully saved ${uniqueData.length} records to the database.`);
        return true;
    } catch (error) {
        await client.query("ROLLBACK;"); // Rollback in case of error
        reportProblem(`Error saving to database: ${error.message}`);
        return false;
    } finally {
        client.release();
    }
}

// Function to clean up downloaded and extracted files
async function cleanupFiles(zipPath, extractDir) {
    try {
        fsExtra.removeSync(zipPath);
        fsExtra.removeSync(extractDir);
        console.log("✅ Cleaned up all temporary files.");
    } catch (error) {
        console.error("❌ Error cleaning up files:", error.message);
    }
}

// The IACS file has about 60,000 ships. Far fewer means a broken or partial file, which must
// not replace the live table.
const MIN_SHIPS = 50000;

function hasEnoughShips(data) {
    const ships = pickLatestRecords(data).length;
    if (ships >= MIN_SHIPS) return true;
    reportProblem(`Only ${ships} ships in the file, expected at least ${MIN_SHIPS}. Keeping the current data.`);
    return false;
}

// IACS publishes about once a week. When its page or file names change, the import can keep finding an old file
// and save it without any error, so the age of the data is checked too.
const MAX_DATA_AGE_DAYS = 21;

function hasRecentData(data, now = new Date()) {
    const newest = data.reduce((max, r) => {
        const stamp = sortableDate(r.update_date);
        return stamp > max ? stamp : max;
    }, "");
    const today = now.toISOString().slice(0, 10).replace(/-/g, "");
    if (newest !== "" && daysBetween(newest, today) <= MAX_DATA_AGE_DAYS) return true;
    reportProblem(`The newest file found is old: its latest date is ${formatDate(newest) || "missing"}.`);
    return false;
}

// Main function to execute all steps. Returns whether the data was refreshed.
async function run() {
    const zipPath = "./equasis_data.zip";
    const extractDir = "./equasis_extracted";
    const start = performance.now();
    console.log("🚀 Starting Equasis Scraper...");
    const equasisUrl = await getLatestEquasisFileUrl();
    if (!equasisUrl) return false;

    await downloadFile(equasisUrl, zipPath);
    const extractedCsvFile = await extractZip(zipPath, extractDir);

    let saved = false;
    if (extractedCsvFile) {
        const parsedData = await parseCsv(extractedCsvFile);
        console.log(`📊 Parsed ${parsedData.length} records from CSV.`);

        saved = hasEnoughShips(parsedData) && (await saveToDatabase(parsedData));
        if (saved) hasRecentData(parsedData); // only a warning: the file is still the newest one found
        await cleanupFiles(zipPath, extractDir);
    }
    const end = performance.now();
    console.log(`Finished class finder process!  (${((end - start) / 1000).toFixed(1)}s)`);
    return saved;
}

// Reject when `promise` has not settled in time. The timer also keeps the process alive until then: a download
// that breaks off can leave nothing else to wait for, and Node would exit with code 0.
function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const ALERT_TIMEOUT_MS = 15 * 1000;

// Email the problems of this refresh to ALERT_EMAIL. Never throws: the exit code must still tell the result.
async function sendAlert(refreshed) {
    const { RESEND_API_KEY, ALERT_EMAIL, EMAIL_FROM } = process.env;
    if (!RESEND_API_KEY || !ALERT_EMAIL) {
        console.error("❌ No alert sent: RESEND_API_KEY or ALERT_EMAIL is not set.");
        return;
    }
    const reasons = problems.length > 0 ? problems : ["No reason was reported."];
    try {
        const { error } = await withTimeout(new Resend(RESEND_API_KEY).emails.send({
            from: EMAIL_FROM || "VesselClassFinder <hello@vesselclassfinder.com>",
            to: ALERT_EMAIL,
            subject: refreshed ? "Vessel data refresh found only old data" : "Vessel data refresh failed",
            text: [
                refreshed
                    ? "The weekly vessel data refresh ran, but there may be a problem with the data:"
                    : "The weekly vessel data refresh failed. The site and the API keep serving the previous data.",
                "",
                ...reasons.map((reason) => `- ${reason}`),
                "",
                "See the logs of the import service for details. To try again, run the import once more.",
            ].join("\n"),
        }), ALERT_TIMEOUT_MS, "the email service did not answer");
        if (error) throw new Error(error.message);
        console.log("📧 Alert email sent.");
    } catch (error) {
        console.error("❌ Could not send the alert email:", error.message);
    }
}

// The time limit is there because a run that never ends would make the scheduler skip the next ones
const ONCE_TIMEOUT_MS = 10 * 60 * 1000;

// Refresh once and send an alert if anything went wrong. Returns whether the data was refreshed.
async function refreshAndAlert(refresh = run, timeoutMs = ONCE_TIMEOUT_MS) {
    problems.length = 0;
    let refreshed = false;
    try {
        refreshed = await withTimeout(refresh(), timeoutMs, "it took too long, giving up");
    } catch (error) {
        reportProblem(`Refresh failed: ${error.message}`);
    }
    if (!refreshed || problems.length > 0) await sendAlert(refreshed);
    return refreshed;
}

export { formatDate, extractShipNameAndDate, findZipLinksInPayload, pickLatestFile, pickLatestRecords, hasEnoughShips, hasRecentData, saveToDatabase, parseCsv, run, refreshAndAlert };

if (process.env.NODE_ENV !== "test") {
    if (process.argv.includes("--once")) {
        // `node app.js --once`: refresh once and exit, for a scheduler such as a Railway cron service. The exit
        // code is 1 when nothing was refreshed, so the run shows up as failed.
        refreshAndAlert().then((refreshed) => process.exit(refreshed ? 0 : 1));
    } else {
        // Execute the scraper immediately on startup, then every Sunday at 2:00 AM
        run();
        cron.schedule("0 2 * * 0", () => {
            console.log("🕐 Scheduled data refresh starting...");
            run();
        });
    }
}
