import { mkdir, readFile, writeFile } from "node:fs/promises";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const buildingLibraryPath = path.join(rootDir, "src", "data", "buildings.json");
const outputPath = path.join(rootDir, "src", "data", "building-capacities.json");

const aliases = {
  "Livestock Barn": "Livestock barn",
};

const manualEntries = {
  "Personal Shack": {
    workers: 0,
    housingSlots: 0,
    notes: ["Player-only home/spawn structure; no villager housing slots are documented on the wiki."],
  },
  Cabin: {
    workers: 0,
    housingSlots: 0,
    notes: ["Player-only house page describes personal storage/sleeping only, not settler housing."],
  },
  Cottage: {
    workers: 0,
    housingSlots: 0,
    notes: ["Player-only house page describes personal storage/sleeping only, not settler housing."],
  },
  Lodge: {
    workers: 0,
    housingSlots: 0,
    notes: ["Player-only house page describes a player sleep spot, not villager housing slots."],
  },
  "Village House": {
    workers: 0,
    housingSlots: 2,
    notes: ["Village Improvement page explicitly says it provides two housing slots."],
  },
};

const wikiApiBase = "https://bellwright.fandom.com/api.php";
const wikiPageBase = "https://bellwright.fandom.com/wiki/";

const numberWords = new Map([
  ["zero", 0],
  ["one", 1],
  ["two", 2],
  ["three", 3],
  ["four", 4],
  ["five", 5],
  ["six", 6],
  ["seven", 7],
  ["eight", 8],
  ["nine", 9],
  ["ten", 10],
  ["eleven", 11],
  ["twelve", 12],
  ["thirteen", 13],
  ["fourteen", 14],
  ["fifteen", 15],
  ["sixteen", 16],
  ["seventeen", 17],
  ["eighteen", 18],
  ["nineteen", 19],
  ["twenty", 20],
]);

const getJson = (url) =>
  new Promise((resolve, reject) => {
    https
      .get(url, (response) => {
        let body = "";
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      })
      .on("error", reject);
  });

const wikiPageUrl = (title) => `${wikiPageBase}${encodeURIComponent(title).replace(/%20/g, "_")}`;

const htmlToText = (html) =>
  html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|td|th|h1|h2|h3|h4|h5|h6|section)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

const parseNumberish = (value) => {
  if (!value) return null;
  const cleaned = value
    .replace(/\[\[|\]\]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/[.,]/g, " ")
    .trim()
    .toLowerCase();
  if (!cleaned) return null;
  if (cleaned === "none") return 0;
  const directNumber = cleaned.match(/\b\d+\b/);
  if (directNumber) return Number(directNumber[0]);
  for (const [word, number] of numberWords) {
    if (cleaned.includes(word)) return number;
  }
  return null;
};

const extractTemplateValue = (wikitext, key) => {
  const match = wikitext.match(new RegExp(`\\|\\s*${key}\\s*=\\s*([^\\n\\r|]+)`, "i"));
  return match?.[1]?.trim() ?? null;
};

const extractLabeledHtmlValue = (html, label) => {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = html.match(
    new RegExp(
      `<h3[^>]*>\\s*${escapedLabel}\\s*<\\/h3>\\s*(?:<div[^>]*>)?([\\s\\S]*?)(?:<\\/div>|<h3|<section|<aside)`,
      "i",
    ),
  );
  return match?.[1]?.trim() ?? null;
};

const findFirstNumberByPatterns = (text, patterns) => {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const value = parseNumberish(match[1] ?? match[0]);
    if (value !== null) return value;
  }
  return null;
};

const extractWorkers = (wikitext, html, text) => {
  const templateValue =
    extractTemplateValue(wikitext, "workers") ??
    extractTemplateValue(wikitext, "worker") ??
    extractTemplateValue(wikitext, "workerslots");
  const labeledHtmlValue = extractLabeledHtmlValue(html, "Workers");
  const directValue = parseNumberish(templateValue) ?? parseNumberish(labeledHtmlValue);
  if (directValue !== null) return directValue;

  return findFirstNumberByPatterns(text, [
    /\bWorkers\b[\s:\n]+([A-Za-z0-9]+)/i,
    /\bAllows?\s+([A-Za-z0-9-]+)\s+workers?\s+to be assigned\b/i,
    /\bAllows?\s+([A-Za-z0-9-]+)\s+workers?\b/i,
    /\b([A-Za-z0-9-]+)\s+workers?\s+can use (?:it|this)\b/i,
    /\b([A-Za-z0-9-]+)\s+worker can use (?:it|this)\b/i,
    /\bOne worker can use (?:it|this)\b/i,
  ]);
};

const extractHousingSlots = (wikitext, html, text) => {
  const templateValue =
    extractTemplateValue(wikitext, "housingslots") ??
    extractTemplateValue(wikitext, "housing_slots") ??
    extractTemplateValue(wikitext, "housingslots");
  const labeledHtmlValue =
    extractLabeledHtmlValue(html, "Housing Slots") ??
    extractLabeledHtmlValue(html, "Housing") ??
    extractLabeledHtmlValue(html, "Beds");
  const directValue = parseNumberish(templateValue) ?? parseNumberish(labeledHtmlValue);
  if (directValue !== null) return directValue;

  return findFirstNumberByPatterns(text, [
    /\bHousing Slots?\b[\s:\n]+([A-Za-z0-9]+)/i,
    /\bprovides?\s+([A-Za-z0-9-]+)\s+housing slots?\b/i,
    /\boffers?\s+([A-Za-z0-9-]+)\s+housing slots?\b/i,
    /\bcan house up to\s+([A-Za-z0-9-]+)\s+settlers\b/i,
    /\bHouses?\s+([A-Za-z0-9-]+)\s+settlers\b/i,
    /\bcan hold\s+([A-Za-z0-9-]+)\s+people\b/i,
    /\baccommodate\s+([A-Za-z0-9-]+)\s+people\b/i,
    /\bhold\s+([A-Za-z0-9-]+)\s+people\b/i,
  ]);
};

const fetchPageByTitle = async (title) => {
  const url =
    `${wikiApiBase}?action=parse&page=${encodeURIComponent(title)}` +
    "&redirects=true&prop=wikitext|text&formatversion=2&format=json";
  const json = await getJson(url);
  if (json.error) {
    return null;
  }
  return {
    pageTitle: json.parse.title,
    sourceUrl: wikiPageUrl(json.parse.title),
    wikitext: json.parse.wikitext,
    html: json.parse.text,
  };
};

const searchPageTitle = async (name) => {
  const url =
    `${wikiApiBase}?action=query&list=search&srsearch=${encodeURIComponent(`\"${name}\"`)}` +
    "&srlimit=10&format=json";
  const json = await getJson(url);
  return json.query?.search?.[0]?.title ?? null;
};

const resolvePage = async (name) => {
  const candidates = [aliases[name], name].filter(Boolean);
  for (const candidate of candidates) {
    const page = await fetchPageByTitle(candidate);
    if (page) return page;
  }

  const searchedTitle = await searchPageTitle(name);
  if (searchedTitle) {
    return fetchPageByTitle(searchedTitle);
  }

  return null;
};

const loadBuildings = async () => {
  const raw = await readFile(buildingLibraryPath, "utf8");
  const json = JSON.parse(raw);
  return json.buildings;
};

const buildEntry = async (building) => {
  const page = await resolvePage(building.name);
  const manualEntry = manualEntries[building.name] ?? null;

  if (!page && !manualEntry) {
    return {
      buildingId: building.id,
      buildingName: building.name,
      pageTitle: null,
      sourceUrl: null,
      workers: null,
      housingSlots: null,
      notes: ["No Bellwright Wiki page could be resolved for this building when the dataset was refreshed."],
    };
  }

  const text = page ? htmlToText(page.html) : "";
  const scrapedWorkers = page ? extractWorkers(page.wikitext, page.html, text) : null;
  const scrapedHousingSlots = page ? extractHousingSlots(page.wikitext, page.html, text) : null;
  const workers = manualEntry?.workers ?? scrapedWorkers;
  const housingSlots = manualEntry?.housingSlots ?? scrapedHousingSlots;
  const notes = [];
  if (manualEntry?.notes?.length) notes.push(...manualEntry.notes);
  if (workers === null) notes.push("Worker count is not explicitly documented or parseable from the current wiki page.");
  if (housingSlots === null) notes.push("Housing slot count is not explicitly documented or parseable from the current wiki page.");

  return {
    buildingId: building.id,
    buildingName: building.name,
    pageTitle: page?.pageTitle ?? null,
    sourceUrl: page?.sourceUrl ?? null,
    workers,
    housingSlots,
    notes: notes.length ? notes : undefined,
  };
};

const main = async () => {
  const buildings = await loadBuildings();
  const entries = [];

  for (const building of buildings) {
    entries.push(await buildEntry(building));
  }

  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(
    outputPath,
    JSON.stringify(
      {
        version: 1,
        source: "Bellwright Wiki community pages via Fandom MediaWiki API",
        retrievedAt: new Date().toISOString().slice(0, 10),
        notes:
          "Workers and housing slots are scraped from current wiki pages where explicitly documented. Null values mean the wiki did not expose a clear count when this dataset was refreshed.",
        entries,
      },
      null,
      2,
    ),
  );

  const summary = entries.reduce(
    (accumulator, entry) => {
      if (entry.workers === null) accumulator.unknownWorkers += 1;
      else accumulator.knownWorkers += 1;
      if (entry.housingSlots === null) accumulator.unknownHousing += 1;
      else accumulator.knownHousing += 1;
      return accumulator;
    },
    { knownWorkers: 0, unknownWorkers: 0, knownHousing: 0, unknownHousing: 0 },
  );

  console.log(`Saved ${entries.length} building-capacity entries to ${outputPath}`);
  console.log(summary);
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
