const CARD_CATALOG = /*__CARD_CATALOG__*/ [];
const CARDS_BY_KEY = new Map(CARD_CATALOG.map((card) => [card.key, card]));
const MAX_REQUEST_BYTES = 512 * 1024;
const MAX_POOL_SIZE = 30;
const ROYALE_API_ORIGIN = "https://royaleapi.com";
const VALID_DAYS = new Set([1, 3, 7]);
const WAR_DECK_SIZE = 4;

class RequestError extends Error {
  constructor(message, statusCode = 400, details = {}) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
}

function withSecurityHeaders(headers = new Headers()) {
  const secured = new Headers(headers);
  secured.set("X-Content-Type-Options", "nosniff");
  secured.set("Referrer-Policy", "no-referrer");
  secured.set(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
      "media-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
  return secured;
}

function jsonHeaders() {
  return withSecurityHeaders({
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  });
}

function jsonResponse(request, value, status = 200) {
  const body = request.method === "HEAD" ? null : `${JSON.stringify(value)}\n`;
  return new Response(body, { status, headers: jsonHeaders() });
}

function parseDeckStatsHref(href) {
  if (typeof href !== "string") throw new Error("Missing deck stats URL.");
  const url = new URL(href, ROYALE_API_ORIGIN);
  const prefix = "/decks/stats/";
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !["royaleapi.com", "www.royaleapi.com"].includes(url.hostname) ||
    url.username || url.password || url.port ||
    !url.pathname.startsWith(prefix)
  ) {
    throw new Error(`Not a RoyaleAPI deck stats URL: ${href}`);
  }

  const cards = decodeURIComponent(url.pathname.slice(prefix.length))
    .split(",")
    .map((card) => card.trim());
  if (cards.length !== 8 || new Set(cards).size !== 8) {
    throw new Error(`Expected 8 unique cards in deck stats URL: ${href}`);
  }

  const baseCards = cards.map((key) => {
    const card = CARDS_BY_KEY.get(key);
    if (!card) throw new Error(`Unknown card ${key}.`);
    return card.baseKey;
  });
  if (new Set(baseCards).size !== 8) {
    throw new Error(`Deck contains overlapping base cards after variant normalization: ${href}`);
  }
  url.protocol = "https:";
  return { cards, baseCards, statsUrl: url.toString() };
}

function validateCardKeys(keys, label) {
  keys.forEach((key) => {
    if (typeof key !== "string") throw new RequestError(`Card keys in ${label} must be strings.`);
    if (!CARDS_BY_KEY.has(key)) throw new RequestError(`Unknown card key in ${label}: ${key}`);
  });
}

function normalizeSearch(days, include = [], exclude = []) {
  if (!VALID_DAYS.has(days)) throw new RequestError("time must be 1, 3, or 7");
  if (!Array.isArray(include) || !Array.isArray(exclude)) {
    throw new RequestError("Search include and exclude filters must be arrays");
  }

  const normalizedInclude = [...new Set(include.filter((key) => key !== ""))];
  const normalizedExclude = [...new Set(exclude.filter((key) => key !== ""))];
  validateCardKeys(normalizedInclude, "include cards");
  validateCardKeys(normalizedExclude, "exclude cards");
  normalizedInclude.sort();
  normalizedExclude.sort();

  const overlap = normalizedInclude.find((card) => normalizedExclude.includes(card));
  if (overlap) throw new RequestError(`A search cannot include and exclude ${overlap}`);
  if (normalizedInclude.length > 8) {
    throw new RequestError("A deck search cannot include more than 8 cards");
  }

  const search = { days, include: normalizedInclude, exclude: normalizedExclude };
  search.id = searchId(search);
  return search;
}

function searchId(search) {
  const params = new URLSearchParams({ time: `${search.days}d` });
  search.include.forEach((card) => params.append("inc", card));
  search.exclude.forEach((card) => params.append("exc", card));
  return params.toString();
}

function searchFromSourceUrl(sourceUrl) {
  let url;
  try {
    url = new URL(sourceUrl);
  } catch {
    throw new RequestError("Imported data must include its RoyaleAPI source URL.");
  }
  if (
    url.protocol !== "https:" ||
    !["royaleapi.com", "www.royaleapi.com"].includes(url.hostname) ||
    url.username || url.password || url.port ||
    url.pathname !== "/decks/popular"
  ) {
    throw new RequestError("Imported data must come from RoyaleAPI's popular-decks page.");
  }

  const timeRange = url.searchParams.get("time");
  const days = Number.parseInt(String(timeRange).replace(/d$/u, ""), 10);
  if (!VALID_DAYS.has(days) || timeRange !== `${days}d`) {
    throw new RequestError("The RoyaleAPI search must use a 1d, 3d, or 7d meta window.");
  }

  return normalizeSearch(days, url.searchParams.getAll("inc"), url.searchParams.getAll("exc"));
}

function deckMatchesSearch(deck, search) {
  return (
    search.include.every((card) => deck.cards.includes(card)) &&
    search.exclude.every((card) => !deck.cards.includes(card))
  );
}

function normalizeImportPayload(payload) {
  if (!payload || typeof payload !== "object") {
    throw new RequestError("Imported deck data must be a JSON object.");
  }

  const search = searchFromSourceUrl(payload.sourceUrl);
  if (payload.timeRange !== `${search.days}d`) {
    throw new RequestError("The imported meta window does not match its RoyaleAPI page.");
  }
  if (!Array.isArray(payload.decks) || payload.decks.length > MAX_POOL_SIZE) {
    throw new RequestError(`Imported data must contain no more than ${MAX_POOL_SIZE} decks.`);
  }

  const seenDecks = new Set();
  const decks = [];
  payload.decks.forEach((deck, index) => {
    if (!deck || typeof deck !== "object") {
      throw new RequestError(`Imported deck ${index + 1} is invalid.`);
    }
    let parsed;
    try {
      parsed = parseDeckStatsHref(deck.statsUrl);
    } catch (error) {
      throw new RequestError(`Imported deck ${index + 1} is invalid: ${error.message}`);
    }
    if (!deckMatchesSearch(parsed, search)) {
      throw new RequestError(`Imported deck ${index + 1} does not match the RoyaleAPI search.`);
    }

    if (
      !Array.isArray(deck.cards) ||
      deck.cards.length !== 8 ||
      new Set(deck.cards).size !== 8 ||
      deck.cards.some((card) => typeof card !== "string" || !parsed.cards.includes(card))
    ) {
      throw new RequestError(`Imported deck ${index + 1} has an invalid card order.`);
    }

    const name = typeof deck.name === "string" ? deck.name.trim().slice(0, 120) : "";
    const rating = deck.rating;
    if (typeof rating !== "number" || !Number.isFinite(rating) || rating < 0 || rating > 100) {
      throw new RequestError(`Imported deck ${index + 1} has an invalid rating.`);
    }
    const winRate = typeof deck.winRate === "string" && deck.winRate.trim()
      ? Number(deck.winRate)
      : deck.winRate ?? null;
    if (winRate !== null && (!Number.isFinite(winRate) || winRate < 0 || winRate > 100)) {
      throw new RequestError(`Imported deck ${index + 1} has an invalid win rate.`);
    }

    const deckKey = [...parsed.cards].sort().join(",");
    if (seenDecks.has(deckKey)) return;
    seenDecks.add(deckKey);
    decks.push({
      rank: index + 1,
      name: name || `Deck ${index + 1}`,
      cardNames: [],
      rating,
      winRate,
      ...parsed,
      cards: [...deck.cards],
    });
  });

  return { search, decks };
}

// Four candidate indexes fit in four bytes (four pools of at most 30 decks).
function packBundle(indexes) {
  return indexes.reduce((packed, index) => (packed << 8) | index, 0);
}

function unpackBundle(bundle) {
  return [bundle >>> 24, (bundle >>> 16) & 255, (bundle >>> 8) & 255, bundle & 255];
}

function findValidWarDecksFromPools(candidateDecks, candidatePools) {
  const capacity = candidatePools.reduce((count, pool) => count * pool.length, 1);
  const bundles = new Uint32Array(capacity);
  const scores = new Float64Array(capacity);
  const order = [];
  if (capacity === 0) return { bundles, scores, order };

  const overlaps = candidateDecks.map((deck) =>
    candidateDecks.map((other) => deck.baseCards.some((card) => other.baseCards.includes(card))),
  );
  const deckIds = new Map();
  const identities = candidateDecks.map((deck) => {
    const key = [...deck.cards].sort().join(",");
    if (!deckIds.has(key)) deckIds.set(key, deckIds.size);
    return deckIds.get(key);
  });
  const seenBundles = deckIds.size < candidateDecks.length ? new Set() : null;
  const indexes = [];

  function visit(poolIndex, ratingSum, lowestRating) {
    if (poolIndex === candidatePools.length) {
      if (seenBundles) {
        const key = packBundle(indexes.map((index) => identities[index]).sort((a, b) => a - b));
        if (seenBundles.has(key)) return;
        seenBundles.add(key);
      }
      const position = order.length;
      bundles[position] = packBundle(indexes);
      scores[position] = (ratingSum / WAR_DECK_SIZE) * 0.75 + lowestRating * 0.25;
      order.push(position);
      return;
    }

    for (const candidateIndex of candidatePools[poolIndex]) {
      if (indexes.some((index) => overlaps[candidateIndex][index])) continue;
      const rating = candidateDecks[candidateIndex].rating;
      indexes.push(candidateIndex);
      visit(poolIndex + 1, ratingSum + rating, Math.min(lowestRating, rating));
      indexes.pop();
    }
  }

  visit(0, 0, Infinity);
  order.sort((a, b) => scores[b] - scores[a]);
  return { bundles, scores, order };
}

function warDeckResponse(options, compact) {
  const candidateDecks = [];
  const candidatePools = options.imports.map((record) => {
    const indexes = record.decks.map((deck) => {
      candidateDecks.push(deck);
      return candidateDecks.length - 1;
    });
    return indexes;
  });

  const metadata = {
    timeRange: `${options.days}d`,
    poolCount: candidatePools.length,
    candidateDecks,
  };
  const { bundles, scores, order } = findValidWarDecksFromPools(candidateDecks, candidatePools);
  // Stream results in either format without materializing the entire JSON response.
  const encoder = new TextEncoder();
  let offset = 0;
  const resultsKey = compact ? "bundleIndexes" : "warDecks";
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`${JSON.stringify(metadata).slice(0, -1)},"${resultsKey}":[`));
    },
    pull(controller) {
      const batch = order.slice(offset, offset + 256).map((position) => {
        if (compact) return bundles[position];
        const candidateIndexes = unpackBundle(bundles[position]);
        return JSON.stringify({
          id: candidateIndexes.join("-"),
          bundleScore: scores[position],
          candidateIndexes,
          deckRanks: candidateIndexes.map((index) => candidateDecks[index].rank),
          deckNames: candidateIndexes.map((index) => candidateDecks[index].name),
        });
      });
      if (batch.length > 0) {
        controller.enqueue(encoder.encode(`${offset > 0 ? "," : ""}${batch.join(",")}`));
        offset += batch.length;
      }
      if (offset === order.length) {
        controller.enqueue(encoder.encode("]}\n"));
        controller.close();
      }
    },
  });
  return new Response(body, { headers: jsonHeaders() });
}

async function readRequestText(request) {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_REQUEST_BYTES) {
        await reader.cancel().catch(() => {});
        throw new RequestError("Candidate data is too large.", 413);
      }
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function parseWarDeckRequest(request) {
  const contentLength = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
  if (contentLength > MAX_REQUEST_BYTES) {
    throw new RequestError("Candidate data is too large.", 413);
  }

  let payload;
  try {
    payload = JSON.parse(await readRequestText(request));
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError("Candidate data is not valid JSON.");
  }

  const days = typeof payload?.days === "string" ? Number(payload.days) : payload?.days;
  if (!VALID_DAYS.has(days)) throw new RequestError("days must be 1, 3, or 7");
  if (!Array.isArray(payload.deckFilters) || payload.deckFilters.length !== WAR_DECK_SIZE) {
    throw new RequestError("Exactly four deck filters are required.");
  }
  if (!Array.isArray(payload.imports) || payload.imports.length !== WAR_DECK_SIZE) {
    throw new RequestError("Exactly four candidate pools are required.");
  }

  const missingDecks = payload.imports
    .map((value, index) => (value ? null : index + 1))
    .filter(Boolean);
  if (missingDecks.length > 0) {
    throw new RequestError(
      `Import candidate data for ${missingDecks.length === 1 ? "Deck" : "Decks"} ${missingDecks.join(" & ")} first.`,
      400,
      { missingDecks },
    );
  }

  const deckFilters = payload.deckFilters.map((filter, index) => {
    try {
      return normalizeSearch(days, filter?.include, filter?.exclude);
    } catch (error) {
      if (error instanceof RequestError) {
        throw new RequestError(error.message.replace(/^A search/u, `Deck ${index + 1}`));
      }
      throw error;
    }
  });
  const imports = payload.imports.map((value, index) => {
    const record = normalizeImportPayload(value);
    if (record.search.id !== deckFilters[index].id) {
      throw new RequestError(`Deck ${index + 1} candidate data does not match its current filters.`);
    }
    return record;
  });

  return { days, imports };
}

async function serveIndex(request, env, url) {
  const assetUrl = new URL("/index.html", url);
  const asset = await env.ASSETS.fetch(new Request(assetUrl, { method: request.method }));
  if (!asset.ok) return asset;
  const socialMetadata = [
    `<meta property="og:url" content="${url.origin}/" />`,
    `<meta property="og:image" content="${url.origin}/og.png" />`,
    `<meta name="twitter:image" content="${url.origin}/og.png" />`,
  ].join("\n    ");
  const headers = withSecurityHeaders(asset.headers);
  for (const header of ["Content-Length", "Content-Encoding", "ETag", "Last-Modified", "Accept-Ranges"]) {
    headers.delete(header);
  }
  headers.set("Cache-Control", "public, max-age=60");
  headers.set("Content-Type", "text/html; charset=utf-8");
  const html = request.method === "HEAD"
    ? null
    : (await asset.text()).replace("<!--__SOCIAL_IMAGE_METADATA__-->", () => socialMetadata);
  return new Response(html, { status: 200, headers });
}

async function serveAsset(request, env) {
  const asset = await env.ASSETS.fetch(request);
  return new Response(request.method === "HEAD" ? null : asset.body, {
    status: asset.status,
    statusText: asset.statusText,
    headers: withSecurityHeaders(asset.headers),
  });
}

const worker = {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/war-decks" && request.method === "POST") {
        return warDeckResponse(await parseWarDeckRequest(request), url.searchParams.get("format") === "compact");
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonResponse(request, { error: "Invalid request", message: "Method not allowed" }, 405);
      }
      if (url.pathname === "/api/health") {
        return jsonResponse(request, { status: "ok", service: "war-deck-finder" });
      }
      if (url.pathname === "/api/cards") {
        return jsonResponse(request, { cards: CARD_CATALOG });
      }
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return await serveIndex(request, env, url);
      }
      return await serveAsset(request, env);
    } catch (error) {
      const status = error.statusCode ?? 502;
      return jsonResponse(
        request,
        {
          error: status >= 500 ? "Unable to build war decks" : "Invalid request",
          message: error.message,
          ...(error.details ?? {}),
        },
        status,
      );
    }
  },
};

export default worker;
