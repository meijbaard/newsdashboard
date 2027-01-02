/**
 * newslib.js — Gedeelde kernbibliotheek voor het nieuwsdashboard.
 *
 * Verantwoordelijkheden:
 *  - Feeds ophalen (met timeout, retry en per-feed fouttolerantie)
 *  - Artikelen normaliseren (schone titel, ISO-datum, domein als bron)
 *  - TWEE-LAAGS NAAMFILTER:
 *      Laag 1: naam in titel/beschrijving  -> match: "meta"
 *      Laag 2: naam in de artikelpagina    -> match: "body" (met cache)
 *      Niet te verifiëren (paywall, onopgeloste Google-link) -> nooit
 *               publiceren, maar naar het reviewbestand
 *  - Naamgenoten (excludeNames) tellen niet als vermelding
 *  - Ontdubbeling op genormaliseerde titel
 *  - Schema-validatie vóór wegschrijven (nooit meer geneste arrays)
 *
 * Vereist Node 20+ (native fetch) en fast-xml-parser.
 */

const fs = require("fs");
const path = require("path");
const { XMLParser } = require("fast-xml-parser");

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/* ----------------------------------------------------------------
   Configuratie
---------------------------------------------------------------- */

function loadConfig(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.NEWS_CONFIG,
    "config.json",
    ".github/news.config.json",
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const cfg = JSON.parse(fs.readFileSync(p, "utf-8"));
      if (!Array.isArray(cfg.searchTerms) || cfg.searchTerms.length === 0) {
        throw new Error(`Config ${p}: "searchTerms" ontbreekt of is leeg.`);
      }
      if (!cfg.dataFile) throw new Error(`Config ${p}: "dataFile" ontbreekt.`);
      cfg._path = p;
      return cfg;
    }
  }
  throw new Error(
    "Geen config gevonden (config.json of .github/news.config.json)."
  );
}

function toPattern(terms) {
  return terms
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"))
    .join("|");
}

/**
 * Bouwt de naamtoets. Volgorde van de regels:
 *  1. Een ondubbelzinnige naam (confirmNames) telt altijd.
 *  2. Staat er een naamgenoot (excludeNames) in de tekst, dan telt een losse
 *     achternaam niet: die slaat vrijwel zeker op de naamgenoot.
 *  3. Anders volstaat de zoekterm zelf.
 * `signature` maakt oude "match"-oordelen in de cache ongeldig zodra de
 * regels wijzigen.
 */
function buildNameMatcher(cfg) {
  const make = (terms) =>
    terms && terms.length ? new RegExp(toPattern(terms), "i") : null;
  const search = make(cfg.searchTerms);
  const confirm = make(cfg.confirmNames);
  const exclude = make(cfg.excludeNames);
  return {
    signature: [search, confirm, exclude].map(String).join(" "),
    test(text) {
      const t = String(text || "");
      if (confirm && confirm.test(t)) return true;
      if (exclude && exclude.test(t)) return false;
      return search.test(t);
    },
    /** Gaat de tekst aantoonbaar alleen over een naamgenoot? */
    isNamesake(text) {
      const t = String(text || "");
      return Boolean(exclude && exclude.test(t) && !(confirm && confirm.test(t)));
    },
  };
}

/** Laag 1: titel en beschrijving samen beoordelen. */
function metaText(article) {
  return `${article.title || ""} \n ${article.description || ""}`;
}

function metaMatch(article, matcher) {
  return matcher.test(metaText(article));
}

/**
 * Laag 2 voor één artikel. Noemen titel of beschrijving alleen een naamgenoot
 * en is de pagina niet te controleren, dan is dat een afwijzing.
 */
async function articleCheck(article, matcher, cache) {
  const verdict = await bodyCheck(article.link, matcher, cache);
  return verdict === "unverifiable" && matcher.isNamesake(metaText(article))
    ? "nomatch"
    : verdict;
}

/* ----------------------------------------------------------------
   HTTP met timeout + retry
---------------------------------------------------------------- */

async function fetchUrl(
  url,
  { timeoutMs = 12000, retries = 2, method = "GET", headers = {}, body } = {}
) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        body,
        redirect: "follow",
        signal: ctl.signal,
        headers: {
          "User-Agent": UA,
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "nl-NL,nl;q=0.9,en;q=0.6",
          ...headers,
        },
      });
      clearTimeout(timer);
      return res;
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

/* ----------------------------------------------------------------
   Tekst-/datahygiëne
---------------------------------------------------------------- */

function cleanText(text) {
  if (!text) return "";
  return text
    .toString()
    .replace(/<[^>]*>?/gm, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/[\n\r\t]/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function removeBrandSuffix(title) {
  if (!title) return "";
  // Knipt " - Krantnaam" van het einde (door Google Nieuws toegevoegd).
  return title.replace(/\s+[-–|]\s+[^-–|]{2,60}$/, "").trim() || title.trim();
}

function getDedupKey(title) {
  if (!title) return "onbekend";
  return removeBrandSuffix(title)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function getDomain(urlStr) {
  if (!urlStr) return null;
  try {
    return new URL(urlStr).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

function toIso(dateStr) {
  if (!dateStr) return new Date().toISOString();
  let d = new Date(dateStr);
  if (isNaN(d)) d = new Date(String(dateStr).replace(" ", "T") + "Z");
  return isNaN(d) ? new Date().toISOString() : d.toISOString();
}

function getImageUrl(item) {
  const pick = (v) => {
    const o = Array.isArray(v) ? v[0] : v;
    return o && o["@_url"] ? o["@_url"] : "";
  };
  return (
    pick(item.enclosure) ||
    pick(item["media:content"]) ||
    pick(item["media:thumbnail"]) ||
    ""
  );
}

/* ----------------------------------------------------------------
   Feeds parsen
---------------------------------------------------------------- */

async function fetchFeedItems(url) {
  const res = await fetchUrl(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} voor feed ${url}`);
  const xml = await res.text();
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
  });
  const obj = parser.parse(xml);
  let items =
    obj?.rss?.channel?.item ?? obj?.feed?.entry ?? [];
  if (!Array.isArray(items)) items = [items];
  return items.filter(Boolean);
}

function normalizeItem(item, sourceIdHint) {
  const rawTitle = cleanText(item.title?.["#text"] ?? item.title);
  const title = removeBrandSuffix(rawTitle);
  let link = item.link || "";
  if (typeof link === "object") link = link["@_href"] || link["#text"] || "";

  let source_id = sourceIdHint || "";
  if (!source_id && item.source && item.source["@_url"]) {
    source_id = getDomain(item.source["@_url"]) || "";
  }
  if (!source_id) source_id = getDomain(link) || "Onbekende bron";

  let description = cleanText(item.description ?? item.summary ?? "");
  // Google Nieuws stopt vaak alleen (een lijst van) titels in de beschrijving.
  if (description === title || description.startsWith(title)) description = "";
  if (description.includes("Uitgebreide up-to-date")) description = "";

  const article = {
    title,
    link,
    pubDate: toIso(item.pubDate ?? item.published ?? item.updated),
    source_id,
    description,
    image_url: getImageUrl(item),
  };
  const author = cleanText(item.author?.name ?? item.author ?? item["dc:creator"]);
  if (author) article.creator = [author];
  return article;
}

/* ----------------------------------------------------------------
   Google Nieuws-redirects oplossen naar de echte artikel-URL
---------------------------------------------------------------- */

function isGoogleNewsLink(link) {
  return /^https?:\/\/news\.google\./.test(link || "");
}

/**
 * Google Nieuws stuurt niet via HTTP door; de doel-URL moet met de
 * handtekening uit de tussenpagina worden opgevraagd. Lukt dat niet, dan komt
 * de oorspronkelijke link terug en geldt het artikel als niet-verifieerbaar.
 */
async function resolveGoogleLink(link) {
  // Google laat af en toe een verzoek mislukken; een tweede poging helpt dan.
  for (let attempt = 0; attempt < 3 && isGoogleNewsLink(link); attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1500 * attempt));
    link = await resolveGoogleLinkOnce(link);
  }
  return link;
}

async function resolveGoogleLinkOnce(link) {
  try {
    const res = await fetchUrl(link, { timeoutMs: 10000, retries: 1 });
    if (res.url && /^https?:/.test(res.url) && !/\.google\./.test(new URL(res.url).hostname)) {
      return res.url;
    }
    const html = await res.text();
    const id = (html.match(/data-n-a-id="([^"]+)"/) || [])[1];
    const ts = (html.match(/data-n-a-ts="(\d+)"/) || [])[1];
    const sg = (html.match(/data-n-a-sg="([^"]+)"/) || [])[1];
    if (!id || !ts || !sg) return link;

    const inner = JSON.stringify([
      "garturlreq",
      [
        ["X", "X", ["X", "X"], null, null, 1, 1, "US:en", null, 1, null, null, null, null, null, 0, 1],
        "X", "X", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0,
      ],
      id, Number(ts), sg,
    ]);
    const rpc = await fetchUrl(
      "https://news.google.com/_/DotsSplashUi/data/batchexecute",
      {
        timeoutMs: 10000,
        retries: 1,
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        },
        body: new URLSearchParams({
          "f.req": JSON.stringify([[["Fbv4je", inner, null, "generic"]]]),
        }).toString(),
      }
    );
    const line = (await rpc.text())
      .split("\n")
      .find((l) => l.includes("garturlres"));
    const row = line && JSON.parse(line).find((x) => x[1] === "Fbv4je");
    const target = row && JSON.parse(row[2])[1];
    if (/^https?:\/\//.test(target || "")) return target;
  } catch {
    /* laat origineel staan */
  }
  return link;
}

/* ----------------------------------------------------------------
   Laag 2: body-check met cache
   Resultaat: "match" | "nomatch" | "unverifiable"
---------------------------------------------------------------- */

function loadCache(cacheFile) {
  try {
    if (cacheFile && fs.existsSync(cacheFile)) {
      return JSON.parse(fs.readFileSync(cacheFile, "utf-8"));
    }
  } catch {
    /* corrupte cache negeren */
  }
  return {};
}

function saveCache(cacheFile, cache) {
  if (!cacheFile) return;
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 1));
}

function looksLikeConsentWall(html) {
  const small = html.length < 30000;
  const markers =
    /cookiewall|consent|privacy-gate|didomi|cmp__|akkoord met het gebruik van cookies/i;
  return small && markers.test(html);
}

/** Uitgevers melden een betaalmuur zelf in hun gestructureerde data. */
function looksPaywalled(html) {
  return /"isAccessibleForFree"\s*:\s*"?false/i.test(html);
}

const UNVERIFIABLE_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

function cachedVerdict(entry, signature) {
  if (!entry || !entry.result) return null;
  if (entry.result === "match" && entry.rule !== signature) return null;
  if (
    entry.result === "unverifiable" &&
    Date.now() - new Date(entry.checkedAt).getTime() > UNVERIFIABLE_RETRY_MS
  ) {
    return null;
  }
  return entry.result;
}

/** Leesbare tekst van een pagina: zonder scripts, linkteksten en tags. */
function pageText(html) {
  // Veel uitgevers zetten de artikeltekst ook in hun gestructureerde data.
  const bodies = [...html.matchAll(/"articleBody"\s*:\s*"((?:[^"\\]|\\.)*)"/g)]
    .map((m) => m[1].replace(/\\[nrt]/g, " "))
    .join(" ");
  return cleanText(
    `${bodies} ${html}`
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      // Linkteksten weg vóór het matchen. Nieuwssites hangen om elk artikel
      // blokken met 'meest gelezen' en 'gerelateerd'; die teasers linken naar
      // ándere artikelen. Zonder deze stap matcht elk artikel van een lokale
      // krant zodra de naam ergens in zo'n teaser staat. De naam in de eigen
      // lopende tekst is geen link en blijft dus gewoon staan.
      .replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, " ")
      // De samenvatting in de meta-tags hoort wél bij het artikel zelf.
      .replace(/<meta\b[^>]*\bcontent="([^"]*)"[^>]*>/gi, " $1 ")
      .replace(/<[^>]*>/g, " ")
  );
}

async function bodyCheck(url, matcher, cache) {
  if (!url || !/^https?:\/\//.test(url)) return "unverifiable";
  // De tussenpagina van Google zegt niets over het artikel erachter.
  if (isGoogleNewsLink(url)) return "unverifiable";
  const cached = cachedVerdict(cache[url], matcher.signature);
  if (cached) return cached;

  let result = "unverifiable";
  try {
    const res = await fetchUrl(url, { timeoutMs: 15000, retries: 1 });
    if (res.ok) {
      const html = await res.text();
      const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ");
      if (matcher.test(pageText(html))) {
        result = "match";
      } else if (looksLikeConsentWall(text) || looksPaywalled(html)) {
        result = "unverifiable"; // paywall/cookiemuur: geen oordeel mogelijk
      } else if (text.length > 5000) {
        result = "nomatch"; // volwaardige pagina zónder naam: definitief nee
      }
    }
  } catch {
    result = "unverifiable";
  }

  cache[url] = { result, checkedAt: new Date().toISOString() };
  if (result === "match") cache[url].rule = matcher.signature;
  return result;
}

/* ----------------------------------------------------------------
   Schema-validatie — de poortwachter vóór elke schrijfactie
---------------------------------------------------------------- */

const REQUIRED_STRING_FIELDS = ["title", "link", "pubDate", "source_id"];

function validateArticles(articles, { requireMatch = false } = {}) {
  const errors = [];
  if (!Array.isArray(articles)) {
    return ["Data is geen array."];
  }
  const seen = new Map();
  articles.forEach((a, i) => {
    if (Array.isArray(a) || typeof a !== "object" || a === null) {
      errors.push(`Item ${i}: geen plat object (geneste array?).`);
      return;
    }
    for (const f of REQUIRED_STRING_FIELDS) {
      if (typeof a[f] !== "string" || a[f].trim() === "") {
        errors.push(`Item ${i} ("${a.title || "?"}"): veld "${f}" ontbreekt of is leeg.`);
      }
    }
    if (a.pubDate && isNaN(new Date(a.pubDate))) {
      errors.push(`Item ${i}: ongeldige pubDate "${a.pubDate}".`);
    }
    if (requireMatch && !["meta", "body", "archive"].includes(a.match)) {
      errors.push(`Item ${i} ("${a.title}"): geen geldige "match"-herkomst.`);
    }
    const key = getDedupKey(a.title || "");
    if (seen.has(key)) {
      errors.push(`Item ${i}: dubbele titel met item ${seen.get(key)} ("${a.title}").`);
    } else {
      seen.set(key, i);
    }
  });
  return errors;
}

function flattenData(data) {
  if (!Array.isArray(data)) return [];
  return data.reduce(
    (acc, v) => (Array.isArray(v) ? acc.concat(flattenData(v)) : acc.concat(v)),
    []
  );
}

function sortByDateDesc(articles) {
  articles.sort((a, b) => {
    const da = new Date(a.pubDate).getTime();
    const db = new Date(b.pubDate).getTime();
    if (isNaN(da) && isNaN(db)) return 0;
    if (isNaN(da)) return 1;
    if (isNaN(db)) return -1;
    return db - da;
  });
  return articles;
}

function readList(file) {
  return file && fs.existsSync(file)
    ? flattenData(JSON.parse(fs.readFileSync(file, "utf-8")))
    : [];
}

/** Voegt artikelen toe aan een review-/verwijderbestand, zonder dubbelen. */
function mergeList(file, articles, dropKeys = new Set()) {
  const byKey = new Map();
  for (const a of [...readList(file), ...articles]) {
    if (!a || !a.title) continue;
    const key = getDedupKey(a.title);
    if (!dropKeys.has(key)) byKey.set(key, a);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify(sortByDateDesc([...byKey.values()]), null, 2)
  );
  return byKey.size;
}

function writeArticles(dataFile, articles) {
  const errors = validateArticles(articles, { requireMatch: true });
  if (errors.length) {
    throw new Error(
      `Schema-validatie GEFAALD, er wordt NIET geschreven:\n- ` +
        errors.slice(0, 15).join("\n- ")
    );
  }
  fs.mkdirSync(path.dirname(dataFile), { recursive: true });
  fs.writeFileSync(dataFile, JSON.stringify(articles, null, 2));
}

module.exports = {
  loadConfig,
  buildNameMatcher,
  metaMatch,
  articleCheck,
  pageText,
  isGoogleNewsLink,
  mergeList,
  fetchUrl,
  fetchFeedItems,
  normalizeItem,
  resolveGoogleLink,
  bodyCheck,
  loadCache,
  saveCache,
  cleanText,
  removeBrandSuffix,
  getDedupKey,
  getDomain,
  getImageUrl,
  toIso,
  flattenData,
  sortByDateDesc,
  validateArticles,
  writeArticles,
};
