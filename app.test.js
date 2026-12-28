import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock ALL external modules BEFORE importing app.js
vi.mock("axios", () => ({ default: vi.fn() }));
vi.mock("cheerio", () => ({ load: vi.fn() }));
vi.mock("fs", () => ({
  default: {
    createReadStream: vi.fn(),
    createWriteStream: vi.fn(),
    readdirSync: vi.fn(),
  },
}));
vi.mock("fs-extra", () => ({
  default: { removeSync: vi.fn() },
}));
vi.mock("adm-zip", () => ({
  default: vi.fn().mockImplementation(() => ({
    extractAllTo: vi.fn(),
  })),
}));
vi.mock("csv-parser", () => ({
  default: vi.fn(),
}));
vi.mock("node-cron", () => ({
  default: { schedule: vi.fn() },
}));
vi.mock("dotenv", () => ({
  default: { config: vi.fn() },
}));

const mockClient = {
  query: vi.fn().mockResolvedValue({}),
  release: vi.fn(),
};

vi.mock("pg", () => {
  function Pool() {
    this.connect = vi.fn().mockResolvedValue(mockClient);
  }
  function Client() {}
  return { default: { Pool, Client } };
});

const mockSendEmail = vi.fn();
vi.mock("resend", () => ({
  Resend: vi.fn(function () {
    this.emails = { send: mockSendEmail };
  }),
}));

const { formatDate, extractShipNameAndDate, findZipLinksInPayload, pickLatestFile, pickLatestRecords, hasEnoughShips, hasRecentData, saveToDatabase, refreshAndAlert } =
  await import("./app.js");

// ─── formatDate ─────────────────────────────────────────────────────────────
describe("formatDate", () => {
  it('converts "20230115" to "15/01/2023"', () => {
    expect(formatDate("20230115")).toBe("15/01/2023");
  });

  it("returns empty string for empty input", () => {
    expect(formatDate("")).toBe("");
  });

  it("returns empty string for null input", () => {
    expect(formatDate(null)).toBe("");
  });

  it("returns empty string for undefined input", () => {
    expect(formatDate(undefined)).toBe("");
  });

  it("returns empty string for wrong length input", () => {
    expect(formatDate("2023")).toBe("");
    expect(formatDate("202301151")).toBe("");
  });

  it("returns empty string for NaN input", () => {
    expect(formatDate("abcdefgh")).toBe("");
  });
});

// ─── extractShipNameAndDate ─────────────────────────────────────────────────
describe("extractShipNameAndDate", () => {
  it("extracts name and date from a name with a date suffix", () => {
    expect(extractShipNameAndDate("VESSEL NAME(01/02/23)")).toEqual({
      shipName: "VESSEL NAME",
      updateDate: "01/02/23",
    });
  });

  it("returns the name and empty date when no date is present", () => {
    expect(extractShipNameAndDate("VESSEL NAME")).toEqual({
      shipName: "VESSEL NAME",
      updateDate: "",
    });
  });

  it("trims extra spaces in the name", () => {
    expect(extractShipNameAndDate("  VESSEL  (01/02/23)")).toEqual({
      shipName: "VESSEL",
      updateDate: "01/02/23",
    });
  });
});

// ─── findZipLinksInPayload ──────────────────────────────────────────────────
describe("findZipLinksInPayload", () => {
  it("finds escaped zip URLs in serialized page data with their version", () => {
    const html =
      '<script>window.__NUXT__={download_items:[{file:"https:\\u002F\\u002Fiacs.s3.af-south-1.amazonaws.com\\u002Fwp-content\\u002Fuploads\\u002F2026\\u002F09\\u002F18110306\\u002FEquasisToIACS_20260918_976.zip"},' +
      '{file:"https://iacs.s3.af-south-1.amazonaws.com/wp-content/uploads/2026/09/11150648/EquasisToIACS_20260911_975.zip"}]}</script>';
    const links = findZipLinksInPayload(html);
    expect(links).toHaveLength(2);
    expect(links).toContainEqual({
      url: "https://iacs.s3.af-south-1.amazonaws.com/wp-content/uploads/2026/09/18110306/EquasisToIACS_20260918_976.zip",
      version: 976,
      revision: 0,
    });
    expect(links.map((l) => l.version)).toContain(975);
  });

  it("returns an empty list when there are no zip links", () => {
    expect(findZipLinksInPayload("<html><a href='/file.pdf'>Download File</a></html>")).toEqual([]);
    expect(findZipLinksInPayload(undefined)).toEqual([]);
  });

  it("deduplicates repeated URLs", () => {
    const url = "https://iacs.org.uk/files/EquasisToIACS_20260918_976.zip";
    expect(findZipLinksInPayload(`"${url}" "${url}"`)).toEqual([{ url, version: 976, revision: 0 }]);
  });

  it("finds file names with a revision suffix, as IACS publishes them since December 2026", () => {
    const base = "https://iacs.s3.af-south-1.amazonaws.com/wp-content/uploads/2026/12";
    const html =
      `{file:"${base}/17070151/EquasisToIACS_20261204_989-2.zip"},` +
      `{file:"${base.replaceAll("/", "\\u002F")}\\u002F17134135\\u002FEquasisToIACS_20261217_991-1.zip"}`;
    expect(findZipLinksInPayload(html)).toEqual([
      { url: `${base}/17070151/EquasisToIACS_20261204_989-2.zip`, version: 989, revision: 2 },
      { url: `${base}/17134135/EquasisToIACS_20261217_991-1.zip`, version: 991, revision: 1 },
    ]);
  });
});

// ─── pickLatestFile ─────────────────────────────────────────────────────────
describe("pickLatestFile", () => {
  const pick = (...names) =>
    pickLatestFile(findZipLinksInPayload(names.map((n) => `"https://iacs.org.uk/${n}.zip"`).join(" "))).url;

  it("prefers the higher version over a higher revision", () => {
    expect(pick("E_20261204_989-2", "E_20261217_991-1", "E_20261211_990-1")).toContain("_991-1.zip");
    expect(pick("E_20261204_989-2", "E_20261217_991")).toContain("_991.zip");
  });

  it("prefers the newest revision of the same version, compared as numbers", () => {
    expect(pick("E_20261217_991", "E_20261217_991-10", "E_20261217_991-9")).toContain("_991-10.zip");
  });
});

// ─── pickLatestRecords ──────────────────────────────────────────────────────
describe("pickLatestRecords", () => {
  const row = (overrides = {}) => ({
    imo: "9290361",
    ship_name: "SEAOATH",
    update_date: "12/02/25",
    class: "ABS",
    date_of_survey: "08/02/2020",
    date_of_next_survey: "02/02/2025",
    date_of_latest_status: "31/03/2005",
    status: "Delivered",
    reason_for_status: "",
    ...overrides,
  });

  it("keeps the newest survey cycle instead of the first row", () => {
    const newer = row({ update_date: "10/09/26", date_of_survey: "12/02/2025", date_of_next_survey: "02/02/2030" });
    expect(pickLatestRecords([row(), newer])).toEqual([newer]);
  });

  it("keeps the new society's record after a class transfer", () => {
    const withdrawn = row({ update_date: "10/09/26", status: "Withdrawn", reason_for_status: "Change of class" });
    const newClass = row({ update_date: "10/09/26", class: "LRS", date_of_latest_status: "01/09/2026" });
    expect(pickLatestRecords([withdrawn, newClass])).toEqual([newClass]);
    expect(pickLatestRecords([newClass, withdrawn])).toEqual([newClass]);
  });

  it("reports a withdrawal when it is the newest information", () => {
    const withdrawn = row({ update_date: "10/09/26", status: "Withdrawn" });
    expect(pickLatestRecords([row(), withdrawn])).toEqual([withdrawn]);
  });

  it("falls back to the survey date when row stamps are equal or missing", () => {
    const older = row({ update_date: "", date_of_survey: "08/02/2020" });
    const newer = row({ update_date: "", date_of_survey: "12/02/2025" });
    expect(pickLatestRecords([newer, older])).toEqual([newer]);
  });

  // Societies send their lists on different days, so the row stamps of two societies say nothing about each other
  describe("ships listed by several societies", () => {
    const kr = row({ class: "KR", update_date: "03/12/26", date_of_latest_status: "13/02/2025" });
    const nkk = row({ class: "NKK", update_date: "17/12/26", date_of_latest_status: "13/02/2025" });
    const pickBothWays = (...rows) => {
      const pick = (list) => pickLatestRecords(list).sort((a, b) => a.imo.localeCompare(b.imo));
      const picked = pick(rows);
      expect(pick([...rows].reverse())).toEqual(picked);
      return picked;
    };

    it("keeps the society that classes the ship over a withdrawal in a list sent later", () => {
      const withdrawn = { ...nkk, status: "Withdrawn", reason_for_status: "Transfer of class to another IACS member" };
      expect(pickBothWays(withdrawn, kr)).toEqual([kr]);
    });

    it("keeps the newest status when two societies list the ship as in class", () => {
      const newer = { ...kr, date_of_latest_status: "03/11/2025" };
      expect(pickBothWays(nkk, newer)).toEqual([newer]);
    });

    it("ignores a society that dropped the ship from its list, even without a withdrawal", () => {
      const dropped = { ...kr, update_date: "01/06/26", date_of_latest_status: "01/05/2026" };
      const otherKrShip = row({ imo: "1111111", class: "KR", update_date: "03/12/26" });
      expect(pickBothWays(dropped, nkk, otherKrShip)).toContainEqual(nkk);
    });

    it("does not revive a dropped record when the only current one is a withdrawal", () => {
      const dropped = { ...kr, update_date: "01/06/26" };
      const withdrawn = { ...nkk, status: "Withdrawn" };
      const otherKrShip = row({ imo: "1111111", class: "KR", update_date: "03/12/26" });
      expect(pickBothWays(dropped, withdrawn, otherKrShip)).toContainEqual(withdrawn);
    });

    it("uses only the newest record of each society", () => {
      const before = { ...kr, update_date: "20/11/26" };
      const after = { ...kr, status: "Withdrawn", date_of_latest_status: "01/12/2026" };
      expect(pickBothWays(before, after, nkk)).toEqual([nkk]);
    });
  });

  it("skips records without IMO or ship name and keeps one record per IMO", () => {
    const result = pickLatestRecords([
      row({ imo: "" }),
      row({ ship_name: "" }),
      row({ imo: "1111111" }),
      row(),
      row({ date_of_survey: "01/01/2019" }),
    ]);
    expect(result.map((r) => r.imo)).toEqual(["1111111", "9290361"]);
  });
});

// ─── saveToDatabase ─────────────────────────────────────────────────────────
describe("saveToDatabase", () => {
  beforeEach(() => {
    mockClient.query.mockClear();
    mockClient.release.mockClear();
  });

  it("uses parameterized queries and the staging-table approach", async () => {
    const sampleData = [
      {
        imo: "1234567",
        ship_name: "TEST VESSEL",
        update_date: "01/01/23",
        class: "AB",
        date_of_survey: "01/01/2023",
        date_of_next_survey: "01/01/2024",
        date_of_latest_status: "01/01/2023",
        status: "Active",
        reason_for_status: "",
      },
      {
        imo: "7654321",
        ship_name: "ANOTHER VESSEL",
        update_date: "02/02/23",
        class: "CD",
        date_of_survey: "02/02/2023",
        date_of_next_survey: "02/02/2024",
        date_of_latest_status: "02/02/2023",
        status: "Inactive",
        reason_for_status: "Laid up",
      },
    ];

    expect(await saveToDatabase(sampleData)).toBe(true);

    const queryTexts = mockClient.query.mock.calls.map((c) => c[0]);

    // Staging table lifecycle
    expect(queryTexts.some((q) => typeof q === "string" && q.includes("BEGIN"))).toBe(true);
    expect(queryTexts.some((q) => typeof q === "string" && q.includes("CREATE TABLE IF NOT EXISTS vessel_data_staging"))).toBe(true);
    expect(queryTexts.some((q) => typeof q === "string" && q.includes("TRUNCATE vessel_data_staging"))).toBe(true);
    expect(queryTexts.some((q) => typeof q === "string" && q.includes("DROP TABLE IF EXISTS vessel_data"))).toBe(true);
    expect(queryTexts.some((q) => typeof q === "string" && q.includes("RENAME TO vessel_data"))).toBe(true);
    expect(queryTexts.some((q) => typeof q === "string" && q.includes("COMMIT"))).toBe(true);

    // Find the INSERT call — it has two arguments (query string + values array)
    const insertCall = mockClient.query.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].includes("INSERT INTO vessel_data_staging")
    );
    expect(insertCall).toBeDefined();

    const [insertQuery, insertValues] = insertCall;

    // Parameterised placeholders ($1, $2, ...)
    expect(insertQuery).toMatch(/\$1/);
    expect(insertQuery).toMatch(/\$2/);
    expect(insertQuery).toMatch(/\$18/); // 2 records * 9 columns = 18

    // Values array contains actual data
    expect(insertValues).toContain("1234567");
    expect(insertValues).toContain("TEST VESSEL");
    expect(insertValues).toContain("7654321");
    expect(insertValues).toContain("ANOTHER VESSEL");
    expect(insertValues).toContain("Laid up");

    // Client is always released
    expect(mockClient.release).toHaveBeenCalled();
  });

  it("rolls back and reports failure when a query fails", async () => {
    mockClient.query.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("no connection"));
    expect(await saveToDatabase([{ imo: "1234567", ship_name: "TEST VESSEL" }])).toBe(false);
    const queryTexts = mockClient.query.mock.calls.map((c) => c[0]);
    expect(queryTexts).toContain("ROLLBACK;");
    expect(queryTexts).not.toContain("COMMIT;");
    expect(mockClient.release).toHaveBeenCalled();
  });
});

// ─── hasEnoughShips ─────────────────────────────────────────────────────────
describe("hasEnoughShips", () => {
  const ships = (n, copies = 1) =>
    Array.from({ length: n * copies }, (_, i) => ({ imo: String(1000000 + (i % n)), ship_name: "SHIP" }));

  it("accepts a full file and rejects an empty or partial one", () => {
    expect(hasEnoughShips(ships(50000))).toBe(true);
    expect(hasEnoughShips(ships(49999))).toBe(false);
    expect(hasEnoughShips([])).toBe(false);
  });

  it("counts ships, not rows", () => {
    expect(hasEnoughShips(ships(30000, 2))).toBe(false);
  });
});

// ─── hasRecentData ──────────────────────────────────────────────────────────
describe("hasRecentData", () => {
  const data = [{ update_date: "01/09/26" }, { update_date: "17/12/26" }, { update_date: "" }];

  it("judges the file by its newest row, allowing three weeks", () => {
    expect(hasRecentData(data, new Date("2027-01-07T02:00:00Z"))).toBe(true);
    expect(hasRecentData(data, new Date("2027-01-08T02:00:00Z"))).toBe(false);
  });

  it("rejects a file without any date", () => {
    expect(hasRecentData([{ update_date: "" }], new Date("2027-01-07T02:00:00Z"))).toBe(false);
  });
});

// ─── refreshAndAlert ────────────────────────────────────────────────────────
describe("refreshAndAlert", () => {
  const oldData = [{ update_date: "01/09/26" }];

  beforeEach(() => {
    mockSendEmail.mockReset().mockResolvedValue({ data: { id: "1" }, error: null });
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("ALERT_EMAIL", "owner@example.com");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("sends nothing when the refresh worked", async () => {
    expect(await refreshAndAlert(async () => true)).toBe(true);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("emails the reason when nothing was refreshed", async () => {
    expect(await refreshAndAlert(async () => hasEnoughShips([]))).toBe(false);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const email = mockSendEmail.mock.calls[0][0];
    expect(email.to).toBe("owner@example.com");
    expect(email.subject).toMatch(/failed/);
    expect(email.text).toMatch(/Only 0 ships/);
  });

  it("emails when the refresh throws", async () => {
    expect(await refreshAndAlert(async () => { throw new Error("boom"); })).toBe(false);
    expect(mockSendEmail.mock.calls[0][0].text).toMatch(/boom/);
  });

  it("gives up on a refresh that never ends, and emails", async () => {
    expect(await refreshAndAlert(() => new Promise(() => {}), 20)).toBe(false);
    expect(mockSendEmail.mock.calls[0][0].text).toMatch(/took too long/);
  });

  it("warns when the refresh worked but the file is old", async () => {
    expect(await refreshAndAlert(async () => { hasRecentData(oldData); return true; })).toBe(true);
    expect(mockSendEmail.mock.calls[0][0].subject).toMatch(/old data/);
  });

  it("does not repeat the problems of an earlier run", async () => {
    await refreshAndAlert(async () => hasEnoughShips([]));
    await refreshAndAlert(async () => true);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it("keeps the result when the email cannot be sent", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mockSendEmail.mockResolvedValueOnce({ data: null, error: { message: "invalid key" } });
    expect(await refreshAndAlert(async () => false)).toBe(false);
    mockSendEmail.mockRejectedValueOnce(new Error("offline"));
    expect(await refreshAndAlert(async () => false)).toBe(false);
    expect(log.mock.calls.flat().join("\n")).toMatch(/invalid key[\s\S]*offline/);
    log.mockRestore();
  });

  it("only logs when the alert is not set up", async () => {
    vi.stubEnv("ALERT_EMAIL", "");
    expect(await refreshAndAlert(async () => false)).toBe(false);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});
