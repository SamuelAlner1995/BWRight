import { mkdir, readFile, writeFile } from "node:fs/promises";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const buildingLibraryPath = path.join(rootDir, "src", "data", "buildings.json");
const outputPath = path.join(rootDir, "src", "data", "building-costs.json");

const aliases = {
  "Livestock Barn": "Livestock barn",
};

const manualEntries = {
  "Village Fishing Pier": {
    pageTitle: null,
    sourceUrl: "https://bellwright.fandom.com/wiki/Copper_Nails",
    status: "partial",
    notes:
      "No standalone Village Fishing Pier page was available on Bellwright Wiki on 2026-04-18. Copper Nails x8 is sourced from the Copper Nails construction-uses table, so this entry is partial.",
    materials: [{ material: "Copper Nails", amount: 8 }],
  },
};

const wikiApiBase = "https://bellwright.fandom.com/api.php";
const wikiPageBase = "https://bellwright.fandom.com/wiki/";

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

const normalizeCostList = (costs) => {
  const materialToAmount = new Map();
  for (const cost of costs) {
    if (!cost?.material || !Number.isFinite(cost.amount)) continue;
    materialToAmount.set(cost.material.trim(), Number(cost.amount));
  }
  return Array.from(materialToAmount, ([material, amount]) => ({ material, amount }));
};

const getRelevantText = (wikitext) => {
  const patterns = [/== Construction ==/i, /== Building ==/i, /== Costs ==/i];
  const starts = patterns.map((pattern) => wikitext.search(pattern)).filter((index) => index >= 0);
  const start = starts.length ? Math.min(...starts) : 0;
  return wikitext.slice(start);
};

const parseTemplateCosts = (text) => {
  const match = text.match(/\|cost=([^\n\r}]*)/i);
  if (!match) return [];
  return match[1]
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const separatorIndex = part.lastIndexOf("=");
      return {
        material: part.slice(0, separatorIndex).trim(),
        amount: Number(part.slice(separatorIndex + 1).trim()),
      };
    })
    .filter((cost) => cost.material && Number.isFinite(cost.amount));
};

const parseGalleryCosts = (text) => {
  const galleryMatch = text.match(/<gallery[^>]*>([\s\S]*?)<\/gallery>/i);
  if (!galleryMatch) return [];

  return galleryMatch[1]
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split("|").map((part) => part.trim());
      if (parts.length < 3) return null;
      const amount = Number(parts[1]);
      if (!Number.isFinite(amount)) return null;
      const linkPart = parts.find((part) => part.startsWith("link="));
      if (!linkPart) return null;
      const material = linkPart
        .slice(5)
        .replace(/^\[\[/, "")
        .replace(/\]\]$/, "")
        .split("|")[0]
        .trim();
      return material ? { material, amount } : null;
    })
    .filter(Boolean);
};

const parseInlineBuildCostTable = (text) => {
  const tableMatch = text.match(/\{\|[\s\S]*?!\s*Build cost[s]?\s*[\s\S]*?\|\}/i);
  if (!tableMatch) return [];
  return Array.from(
    tableMatch[0].matchAll(/([0-9]+(?:\.[0-9]+)?)×\s*\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g),
    (match) => ({
      material: match[2].trim(),
      amount: Number(match[1]),
    }),
  );
};

const parsePairTableCosts = (text) => {
  const tableMatch = text.match(
    /\{\|[\s\S]*?!\s*(?:Material|Materials|Resource|Resources)\s*(?:!!|\n!|\r\n!)\s*Amount[\s\S]*?\|\}/i,
  );
  if (!tableMatch) return [];

  const table = tableMatch[0];
  const sameLineRows = Array.from(
    table.matchAll(/\|\s*(?:\[\[([^\]|]+)(?:\|[^\]]*)?\]\]|([^\n|]+))\s*\|\|\s*([0-9]+(?:\.[0-9]+)?)/g),
    (match) => ({
      material: (match[1] || match[2]).trim(),
      amount: Number(match[3]),
    }),
  );
  if (sameLineRows.length > 0) {
    return sameLineRows;
  }

  return Array.from(
    table.matchAll(/\|-\s*\n\|\s*(?:\[\[([^\]|]+)(?:\|[^\]]*)?\]\]|([^\n|]+))\s*\n\|\s*([0-9]+(?:\.[0-9]+)?)/g),
    (match) => ({
      material: (match[1] || match[2]).trim(),
      amount: Number(match[3]),
    }),
  );
};

const parseBulletListCosts = (text) =>
  Array.from(text.matchAll(/^\*\s*\[\[([^\]|]+)(?:\|[^\]]*)?\]\]\s*×\s*([0-9]+(?:\.[0-9]+)?)/gm), (match) => ({
    material: match[1].trim(),
    amount: Number(match[2]),
  }));

const extractCosts = (wikitext) => {
  const relevantText = getRelevantText(wikitext);
  return normalizeCostList([
    ...parseTemplateCosts(relevantText),
    ...parseGalleryCosts(relevantText),
    ...parseInlineBuildCostTable(relevantText),
    ...parsePairTableCosts(relevantText),
    ...parseBulletListCosts(relevantText),
  ]);
};

const hasNoCostNote = (wikitext) => /At no cost\./i.test(wikitext);
const hasUnknownCostNote = (wikitext) => /Build costs:\s*Unknown/i.test(wikitext);

const fetchPageByTitle = async (title) => {
  const url =
    `${wikiApiBase}?action=parse&page=${encodeURIComponent(title)}` +
    "&redirects=true&prop=wikitext&formatversion=2&format=json";
  const json = await getJson(url);
  if (json.error) {
    return null;
  }
  return {
    pageTitle: json.parse.title,
    sourceUrl: wikiPageUrl(json.parse.title),
    wikitext: json.parse.wikitext,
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
  const manualEntry = manualEntries[building.name];
  if (manualEntry) {
    return {
      buildingId: building.id,
      buildingName: building.name,
      ...manualEntry,
    };
  }

  const page = await resolvePage(building.name);
  if (!page) {
    return {
      buildingId: building.id,
      buildingName: building.name,
      pageTitle: null,
      sourceUrl: null,
      status: "unknown",
      notes: "No Bellwright Wiki page could be resolved for this building when the dataset was refreshed.",
      materials: [],
    };
  }

  const materials = extractCosts(page.wikitext);
  if (materials.length > 0) {
    return {
      buildingId: building.id,
      buildingName: building.name,
      pageTitle: page.pageTitle,
      sourceUrl: page.sourceUrl,
      status: "sourced",
      materials,
    };
  }

  if (hasNoCostNote(page.wikitext)) {
    return {
      buildingId: building.id,
      buildingName: building.name,
      pageTitle: page.pageTitle,
      sourceUrl: page.sourceUrl,
      status: "no-cost",
      notes: "The source page explicitly marks this building as costing nothing to place.",
      materials: [],
    };
  }

  if (hasUnknownCostNote(page.wikitext)) {
    return {
      buildingId: building.id,
      buildingName: building.name,
      pageTitle: page.pageTitle,
      sourceUrl: page.sourceUrl,
      status: "unknown",
      notes: "The source page exists, but its build costs are still marked as unknown on the wiki.",
      materials: [],
    };
  }

  return {
    buildingId: building.id,
    buildingName: building.name,
    pageTitle: page.pageTitle,
    sourceUrl: page.sourceUrl,
    status: "unknown",
    notes: "The source page was found, but no parseable build-cost block was available.",
    materials: [],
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
          "Entries marked 'unknown' or 'partial' reflect pages that were missing or incomplete on Bellwright Wiki when this dataset was refreshed.",
        entries,
      },
      null,
      2,
    ),
  );

  const summary = entries.reduce(
    (accumulator, entry) => {
      accumulator[entry.status] = (accumulator[entry.status] ?? 0) + 1;
      return accumulator;
    },
    {},
  );

  console.log(`Saved ${entries.length} building-cost entries to ${outputPath}`);
  console.log(summary);
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
