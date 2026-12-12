import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { Impit } from "impit";

const PORT = Number(process.env.PORT || 4173);
const ROOT = fileURLToPath(new URL("./public", import.meta.url));
const JSON_LIMIT = 64_000;
const FETCH_TIMEOUT = 15_000;
const browserClient = new Impit({ browser: "chrome", followRedirects: false });
const firefoxClient = new Impit({ browser: "firefox", followRedirects: false });
let telegramBot = null;

const mime = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".webmanifest": "application/manifest+json; charset=utf-8"
};

function send(res, status, value, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(Buffer.isBuffer(value) ? value : typeof value === "string" ? value : JSON.stringify(value));
}

async function jsonBody(req) {
  let value = "";
  for await (const chunk of req) {
    value += chunk;
    if (value.length > JSON_LIMIT) throw Object.assign(new Error("Request is too large."), { status: 413 });
  }
  try { return value ? JSON.parse(value) : {}; }
  catch { throw Object.assign(new Error("Request must contain valid JSON."), { status: 400 }); }
}

function allowedUrl(value) {
  let url;
  try { url = new URL(String(value || "").trim()); }
  catch { throw Object.assign(new Error("Paste a valid BookMyShow movie link."), { status: 400 }); }
  if (url.protocol !== "https:" || !/(^|\.)bookmyshow\.com$/i.test(url.hostname)) {
    throw Object.assign(new Error("Only HTTPS links from bookmyshow.com are supported."), { status: 400 });
  }
  url.hash = "";
  return url;
}

function decodeHtml(text = "") {
  return text.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function meta(html, key) {
  const safe = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${safe}["'][^>]+content=["']([^"']*)["'][^>]*>`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${safe}["'][^>]*>`, "i")
  ];
  return decodeHtml((patterns.map((pattern) => html.match(pattern)?.[1]).find(Boolean) || "").trim());
}

function cleanTitle(value = "") {
  return decodeHtml(value).replace(/\s*[|–-]\s*(?:Movie Tickets|BookMyShow).*$/i, "").replace(/^Book tickets for\s+/i, "").trim();
}

function movieArtwork(html) {
  const decoded = html.replace(/\\u002F/gi, "/").replace(/\\\//g, "/").replace(/&amp;/g, "&");
  const candidates = [
    meta(html, "og:image"), meta(html, "twitter:image"),
    decoded.match(/https:\/\/assets-in\.bmscdn\.com\/iedb\/movies\/images\/(?:mobile\/thumbnail\/xlarge|website\/posters|website\/posters\/large)\/[^"'<>\s?]+(?:\?[^"'<>\s]*)?/i)?.[0],
    decoded.match(/https:\/\/assets-in\.bmscdn\.com\/iedb\/movies\/images\/[^"'<>\s]+/i)?.[0]
  ];
  return decodeHtml(candidates.find((value) => /^https:\/\//i.test(value || "")) || "");
}

// Deliberately mirrors the proven curl_cffi Python checker: an exact
// "Book ticket(s)" CTA in the returned HTML is the source of truth.
function findBookTickets(html) {
  const anchor = html.match(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>[\s\S]*?\bBook\s+tickets?\b[\s\S]*?<\/a>/i);
  if (anchor) return { found: true, bookingUrl: decodeHtml(anchor[1]) };
  const exactElement = /<(?:button|a)\b[^>]*>[\s\S]*?\bBook\s+tickets?\b[\s\S]*?<\/(?:button|a)>/i.test(html);
  if (exactElement) return { found: true, bookingUrl: "" };
  // Same fallback used by test.py for JS-handled CTAs.
  return { found: /\bBook\s+tickets?\b/i.test(html), bookingUrl: "" };
}

function extractDetails(pageUrl, html, checkedAt = new Date()) {
  const path = pageUrl.pathname.split("/").filter(Boolean);
  const eventCode = path.find((part) => /^ET\d+$/i.test(part))?.toUpperCase() || html.match(/\bET\d{8,}\b/i)?.[0]?.toUpperCase() || "";
  const movieIndex = path.findIndex((part) => part === "movies");
  // Current links use /movies/{place}/{movie}/{code}; older links used /{place}/movies/…
  const modernPattern = movieIndex === 0;
  const placeSlug = modernPattern ? path[movieIndex + 1] : movieIndex > 0 ? path[movieIndex - 1] : "";
  const movieSlug = modernPattern ? path[movieIndex + 2] : movieIndex >= 0 ? path[movieIndex + 1] : "";
  const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "";
  const name = cleanTitle(meta(html, "og:title") || titleTag || movieSlug.replace(/-/g, " "));
  const image = movieArtwork(html);
  const description = meta(html, "og:description") || meta(html, "description");
  const compact = html.replace(/\\u0026/g, "&").replace(/\\u003c/gi, "<").replace(/\\u003e/gi, ">");
  const openSignals = [
    /book\s+(?:movie\s+)?tickets?/i, /book\s*now/i, /buy\s*tickets?/i,
    /"(?:isBookingOpen|bookingOpen|isBookable)"\s*:\s*true/i,
    /"cta"\s*:\s*"book/i
  ];
  const closedSignals = [
    /coming\s+soon/i, /booking(?:s)?\s+(?:is\s+)?not\s+(?:yet\s+)?open/i,
    /notify\s+me/i, /"(?:isBookingOpen|bookingOpen|isBookable)"\s*:\s*false/i
  ];
  const openMatch = openSignals.map((pattern) => compact.match(pattern)?.[0]).find(Boolean);
  const closedMatch = closedSignals.map((pattern) => compact.match(pattern)?.[0]).find(Boolean);
  let status = "unknown", evidence = "No reliable booking control was found on the page.";
  if (openMatch && !closedMatch) { status = "open"; evidence = `Page contains “${openMatch}”.`; }
  else if (closedMatch) { status = "closed"; evidence = `Page contains “${closedMatch}”.`; }
  else if (openMatch) { status = "open"; evidence = `Page contains “${openMatch}”.`; }
  return {
    status, evidence, movie: name || "Untitled event", place: placeSlug.replace(/-/g, " ") || "Unknown place",
    code: eventCode, poster: image, banner: image, description, url: pageUrl.href,
    checkedAt: checkedAt.toISOString()
  };
}

function pageContext(pageUrl, html) {
  const parts = pageUrl.pathname.split("/").filter(Boolean);
  const movieIndex = parts.indexOf("movies");
  const slug = movieIndex === 0 ? parts[1] : movieIndex > 0 ? parts[movieIndex - 1] : "";
  const find = (pattern, fallback = "") => decodeHtml(html.match(pattern)?.[1] || fallback);
  return {
    slug,
    regionCode: find(/"regionCode"\s*:\s*"([^"]+)"/i, slug.toUpperCase().slice(0, 6)),
    latitude: find(/"Lat"\s*:\s*"([^"]+)"/i, "0"),
    longitude: find(/"Long"\s*:\s*"([^"]+)"/i, "0"),
    geohash: find(/"GeoHash"\s*:\s*"([^"]*)"/i),
    bmsId: find(/"bmsId"\s*:\s*"([^"]+)"/i, `${Date.now()}.${Math.random().toString().slice(2)}`)
  };
}

function containsShowtimes(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.type === "venue-card") return Array.isArray(payload.showtimes) ? payload.showtimes.length > 0 : true;
  return Object.values(payload).some((value) => value && typeof value === "object" && containsShowtimes(value));
}

async function inspectShowtimes(pageUrl, html, eventCode, signal) {
  if (!eventCode) return { status: "unknown", evidence: "The URL does not contain a BookMyShow event code." };
  const region = pageContext(pageUrl, html);
  if (!region.slug || !region.regionCode) return { status: "unknown", evidence: "The movie region could not be read from the link." };
  const endpoint = new URL("https://in.bookmyshow.com/api/movies-data/v5/showtimes-by-event/primary-dynamic");
  const refEventCode = pageUrl.searchParams.get("refEventCode") || eventCode;
  const pathDate = pageUrl.pathname.split("/").find((part) => /^20\d{6}$/.test(part)) || "";
  const queryDate = pageUrl.searchParams.get("dateCode") || pageUrl.searchParams.get("date") || "";
  const params = {
    etCodes: eventCode, dateCode: (queryDate || pathDate).replaceAll("-", ""), regionCode: region.regionCode,
    isDesktop: "true", xLocationShared: "false", memberId: "", lsId: "", subCode: "",
    appCode: "WEB", refEventCode
  };
  for (const [key, value] of Object.entries(params)) endpoint.searchParams.set(key, value);
  const response = await browserClient.fetch(endpoint.href, {
    signal,
    headers: {
      accept: "application/json, text/plain, */*", "accept-language": "en-IN,en;q=0.9",
      referer: pageUrl.href, "x-app-code": "WEB", "x-region-code": region.regionCode,
      "x-region-slug": region.slug, "x-latitude": region.latitude, "x-longitude": region.longitude,
      "x-geohash": region.geohash, "x-location-selection": "manual", "x-bms-id": region.bmsId
    }
  });
  if (!response.ok) throw Object.assign(new Error(`BookMyShow showtimes returned HTTP ${response.status}.`), { status: 502 });
  let payload;
  try { payload = await response.json(); }
  catch { throw Object.assign(new Error("BookMyShow returned unreadable showtime data."), { status: 502 }); }
  const open = containsShowtimes(payload);
  const apiTitle = payload?.data?.header?.title?.text;
  return {
    status: open ? "open" : "closed",
    evidence: open ? "BookMyShow returned active cinema sessions." : "BookMyShow returned no cinema sessions for this movie and place.",
    apiTitle: typeof apiTitle === "string" ? apiTitle : ""
  };
}

async function inspect(inputUrl) {
  const requested = allowedUrl(inputUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    // BookMyShow rejects Node's TLS fingerprint with HTTP 403. Impit makes the
    // same read-only request with a real Chrome network fingerprint.
    const headers = {
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "en-US,en;q=0.9"
    };
    let response;
    // test.py tries multiple browser fingerprints. Impit supports Firefox and
    // Chrome; retry Chrome only when Firefox is rejected by the site.
    for (const client of [firefoxClient, browserClient]) {
      response = await client.fetch(requested.href, { redirect: "manual", signal: controller.signal, headers });
      if (response.status === 200 || [301, 302, 303, 307, 308].includes(response.status)) break;
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const destination = allowedUrl(new URL(response.headers.get("location") || "", requested).href);
      return inspect(destination.href);
    }
    if (!response.ok) {
      const message = response.status === 403
        ? "BookMyShow blocked this connection (HTTP 403). Restart the server after running npm install; if it continues, the network IP itself is blocked."
        : `BookMyShow returned HTTP ${response.status}.`;
      throw Object.assign(new Error(message), { status: 502 });
    }
    const html = await response.text();
    if (!html || html.length < 500) throw Object.assign(new Error("BookMyShow returned an incomplete page."), { status: 502 });
    const pageUrl = new URL(response.url || requested);
    const details = extractDetails(pageUrl, html);
    const cta = findBookTickets(html);
    return {
      ...details,
      status: cta.found ? "open" : "closed",
      evidence: cta.found ? "The Book tickets CTA is present in the fetched HTML." : "The Book tickets CTA is not present in the fetched HTML.",
      bookingUrl: cta.bookingUrl ? new URL(cta.bookingUrl, pageUrl).href : ""
    };
  } catch (error) {
    if (error.name === "AbortError") throw Object.assign(new Error("BookMyShow took too long to respond."), { status: 504 });
    throw error;
  } finally { clearTimeout(timeout); }
}

async function api(req, res, url) {
  if (url.pathname === "/api/health" && req.method === "GET") return send(res, 200, { ok: true, heartbeat: Math.floor(100000 + Math.random() * 900000), time: new Date().toISOString() });
  if (url.pathname === "/api/dashboard" && req.method === "GET") {
    const monitors = telegramBot?.store?.data?.monitors || [];
    return send(res, 200, {
      ok: true, heartbeat: Math.floor(100000 + Math.random() * 900000), time: new Date().toISOString(),
      storage: process.env.DATABASE_URL ? "postgres" : "local",
      bot: telegramBot ? "connected" : "not configured",
      summary: { total: monitors.length, active: monitors.filter((m) => m.active).length, open: monitors.filter((m) => m.lastStatus === "open").length },
      monitors: monitors.map((m) => ({ id: m.id, name: m.name, status: m.lastStatus || "unknown", active: m.active, priority: m.priority,
        intervalSeconds: m.intervalSeconds, lastCheckedAt: m.lastCheckedAt || null, nextCheckAt: m.nextCheckAt || null, lastError: m.lastError || "" }))
    });
  }
  if (url.pathname === "/api/inspect" && req.method === "POST") {
    const input = await jsonBody(req);
    return send(res, 200, { result: await inspect(input.url) });
  }
  return send(res, req.method === "POST" ? 404 : 405, { error: req.method === "POST" ? "Not found." : "Method not allowed." });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    let path = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
    path = normalize(path);
    if (path === ".." || path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) return send(res, 403, { error: "Forbidden." });
    let file;
    try { file = await readFile(join(ROOT, path)); }
    catch { return send(res, 404, { error: "Not found." }); }
    return send(res, 200, file, mime[extname(path)] || "application/octet-stream");
  } catch (error) {
    if ((error.status || 500) >= 500) console.error(error);
    return send(res, error.status || 500, { error: error.message || "Server error." });
  }
});

if (process.env.NODE_ENV !== "test") {
  server.listen(PORT, "0.0.0.0", () => console.log(`BookMyShow Telegram monitor listening on port ${PORT}`));
  import("./telegram-bot.mjs")
    .then(({ startTelegramBot }) => startTelegramBot({ inspect }))
    .then((bot) => { telegramBot = bot; })
    .catch((error) => console.error("Telegram bot failed to start:", error));
}

export { allowedUrl, containsShowtimes, extractDetails, findBookTickets, inspect, movieArtwork, pageContext };
