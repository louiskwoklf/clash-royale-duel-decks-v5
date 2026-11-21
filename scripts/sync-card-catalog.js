#!/usr/bin/env node

"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const readline = require("node:readline/promises");

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(__dirname, "..");
const CATALOG_PATH = path.join(ROOT, "src", "card-catalog.js");
const CARD_IMAGE_DIR = path.join(ROOT, "public", "cards");
const STAGING_DIR = path.join(ROOT, ".cache", "card-catalog-sync");
const CATALOG_PREFIX = "const CARD_CATALOG = Object.freeze(";
const CATALOG_SUFFIX = ".map((card) => Object.freeze(card)));";
const COST_PREFIX = "const ELIXIR_COSTS = Object.freeze(";
const COST_SUFFIX = ");\n\nfunction getCardCatalog";

// Tower Troops appear in RoyaleAPI's shared selector, but they are not part
// of a deck's eight-card list and must not enter overlap calculations.
const EXCLUDED_CARD_KEYS = new Set([
  "tower-princess",
  "cannoneer",
  "dagger-duchess",
  "royal-chef",
]);

function decodeHtmlAttribute(value) {
  const named = { quot: '"', apos: "'", lt: "<", gt: ">", amp: "&" };
  return value.replace(/&(quot|apos|lt|gt|amp|#x[0-9a-f]+|#[0-9]+);/giu, (_, entity) => {
    const key = entity.toLowerCase();
    if (Object.hasOwn(named, key)) return named[key];
    const hex = key.startsWith("#x");
    const code = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD";
  });
}

function htmlAttributes(tag) {
  return Object.fromEntries([...tag.matchAll(/\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)]
    .map(([, name, doubleQuoted, singleQuoted]) => [
      name.toLowerCase(),
      decodeHtmlAttribute(doubleQuoted ?? singleQuoted),
    ]));
}

function cardKind(key, evolutionValue) {
  if (evolutionValue === "2" || key.endsWith("-hero")) return "hero";
  if (evolutionValue === "1" || /-ev\d+$/u.test(key)) return "evolution";
  return "normal";
}

function cardBaseKey(key) {
  return key.replace(/-(?:ev\d+|hero)$/u, "");
}

function parseCardSelector(html) {
  const cards = [];
  let foundSelector = false;
  let depth = 0;
  let card = null;
  const tags = /<!--[\s\S]*?-->|<(\/?div|img)\b(?:[^<>"']|"[^"]*"|'[^']*')*>/giu;

  for (const [tag, name] of String(html).matchAll(tags)) {
    if (!name) continue;
    const type = name.toLowerCase();
    if (type === "div") {
      const attributes = htmlAttributes(tag);
      if (!foundSelector) {
        if (attributes.id !== "cardSelectorContent") continue;
        foundSelector = true;
      }
      depth += 1;
      if (attributes.class?.split(/\s+/u).includes("crcard")) {
        if (card) throw new Error("The selector contains nested card elements.");
        card = { depth, attributes, imageUrl: null };
      }
    } else if (type === "img" && card && !card.imageUrl) {
      card.imageUrl = htmlAttributes(tag).src;
    } else if (type === "/div" && foundSelector) {
      if (card?.depth === depth) {
        cards.push(parseSelectorCard(card));
        card = null;
      }
      depth -= 1;
      if (depth === 0) break;
    }
  }

  if (!foundSelector) {
    throw new Error('Copy the outer HTML for <div id="cardSelectorContent"> and try again.');
  }
  if (depth !== 0) {
    throw new Error("The selector is missing its closing tag. Copy the complete selector block.");
  }
  if (cards.length < 100) {
    throw new Error(`Only ${cards.length} cards were found. Copy the complete selector block.`);
  }

  const seen = new Set();
  const duplicates = new Set();
  for (const { key } of cards) {
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  if (duplicates.size > 0) {
    throw new Error(`The selector contains duplicate cards: ${[...duplicates].join(", ")}.`);
  }

  return cards;
}

function parseSelectorCard({ attributes, imageUrl }) {
  const { "data-key": key, "data-title": name, "data-rarity": rarity, "data-evolution": evolution } = attributes;
  if (!key || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(key)) {
    throw new Error(`RoyaleAPI supplied an invalid card identifier: ${JSON.stringify(key)}.`);
  }
  if (!name || !rarity || !imageUrl) {
    throw new Error(`Card ${key} is missing its title, rarity, or image URL.`);
  }
  return { key, name, rarity, kind: cardKind(key, evolution), baseKey: cardBaseKey(key), imageUrl };
}

function readManagedJson(source, prefix, suffix, label) {
  const start = source.indexOf(prefix);
  const end = source.indexOf(suffix, start + prefix.length);
  if (start < 0 || end < 0) {
    throw new Error(`Could not find the managed ${label} section in src/card-catalog.js.`);
  }
  const jsonStart = start + prefix.length;
  const managedJson = source.slice(jsonStart, end)
    .replace(/("(?:[^"\\]|\\.)*")|,\s*(?=[}\]])/gu, (_, quoted) => quoted ?? "");
  return {
    value: JSON.parse(managedJson),
    start: jsonStart,
    end,
  };
}

function readCatalogSource(source) {
  const catalog = readManagedJson(source, CATALOG_PREFIX, CATALOG_SUFFIX, "catalog");
  const costs = readManagedJson(source, COST_PREFIX, COST_SUFFIX, "elixir costs");
  return { catalog, costs };
}

function catalogEntries(cards) {
  return cards
    .filter((card) => !EXCLUDED_CARD_KEYS.has(card.key))
    .map(({ imageUrl: _imageUrl, ...card }) => card);
}

function replaceManagedJson(source, section, value) {
  return `${source.slice(0, section.start)}${JSON.stringify(value, null, 2)}${source.slice(section.end)}`;
}

function imageDownloadUrl(rawUrl, key) {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || !/(?:^|\.)royaleapi\.com$/u.test(url.hostname)) {
    throw new Error(`Card ${key} has an unexpected image host: ${url.hostname}.`);
  }
  if (!url.pathname.endsWith(`/${key}.png`)) {
    throw new Error(`Card ${key} has a mismatched image URL.`);
  }
  url.pathname = url.pathname.replace(
    /\/cdn-cgi\/image\/[^/]+\//u,
    "/cdn-cgi/image/q=85,w=150,h=180,format=png/",
  );
  return url.toString();
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function readHtmlInput(fileArgument) {
  if (fileArgument && fileArgument !== "-") {
    return fs.readFile(path.resolve(fileArgument), "utf8");
  }
  if (fileArgument === "-" || !process.stdin.isTTY) return readStdin();
  if (process.platform === "darwin") {
    const { stdout } = await execFileAsync("pbpaste", { maxBuffer: 2 * 1024 * 1024 });
    return stdout;
  }
  throw new Error("Pass the saved HTML file path, or pipe the selector HTML into this command.");
}

async function promptForMissingCosts(cards, costs) {
  const missing = [...new Set(cards.map((card) => card.baseKey))].filter((key) => costs[key] == null);
  if (missing.length === 0) return costs;
  if (!process.stdin.isTTY) {
    throw new Error(
      `These new base cards need an elixir cost: ${missing.join(", ")}. ` +
        "Copy the HTML to the clipboard and run npm run sync-cards so the tool can ask for it.",
    );
  }

  const cardByBaseKey = new Map(cards.map((card) => [card.baseKey, card]));
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const key of missing) {
      const card = cardByBaseKey.get(key);
      let value;
      while (!Number.isInteger(value) || value < 1 || value > 10) {
        value = Number(await prompt.question(`Elixir cost for ${card.name} (${key}): `));
      }
      costs[key] = value;
    }
  } finally {
    prompt.close();
  }
  return costs;
}

async function downloadImage(card) {
  const url = imageDownloadUrl(card.imageUrl, card.key);
  const response = await fetch(url, {
    headers: {
      Accept: "image/png,image/*;q=0.8",
      "User-Agent": "War-Deck-Finder card catalog sync",
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Could not download ${card.name}: HTTP ${response.status}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
    throw new Error(`RoyaleAPI did not return a PNG image for ${card.name}.`);
  }
  return bytes;
}

async function downloadMissingImages(cards) {
  const missing = [];
  for (const card of cards) {
    try {
      await fs.access(path.join(CARD_IMAGE_DIR, `${card.key}.png`));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      missing.push(card);
    }
  }

  const downloaded = [];
  for (let index = 0; index < missing.length; index += 6) {
    const batch = missing.slice(index, index + 6);
    const images = await Promise.all(batch.map(async (card) => ({ card, bytes: await downloadImage(card) })));
    downloaded.push(...images);
  }
  return downloaded;
}

async function runTests() {
  await new Promise((resolve, reject) => {
    const child = spawn("npm", ["test"], { cwd: ROOT, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Tests failed (${signal ?? `exit code ${code}`}).`));
    });
  });
}

async function updateCatalogFiles(source, nextSource, downloads) {
  await fs.mkdir(path.dirname(STAGING_DIR), { recursive: true });
  try {
    await fs.mkdir(STAGING_DIR);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Another sync is staging changes in ${STAGING_DIR}. If it was interrupted, remove that directory before retrying.`);
  }

  const createdImages = [];
  const stagedCatalog = path.join(STAGING_DIR, "card-catalog.js");
  let replacedCatalog = false;
  try {
    if (await fs.readFile(CATALOG_PATH, "utf8") !== source) {
      throw new Error("The catalog changed during this sync. Run the command again.");
    }
    await fs.mkdir(CARD_IMAGE_DIR, { recursive: true });
    for (const { card, bytes } of downloads) {
      const name = `${card.key}.png`;
      const stagedImage = path.join(STAGING_DIR, name);
      const destination = path.join(CARD_IMAGE_DIR, name);
      await fs.writeFile(stagedImage, bytes);
      try {
        await fs.link(stagedImage, destination);
        createdImages.push(destination);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    if (nextSource !== source) {
      await fs.writeFile(stagedCatalog, nextSource, "utf8");
      await fs.rename(stagedCatalog, CATALOG_PATH);
      replacedCatalog = true;
    }
    process.stdout.write("\nChecking the updated catalog…\n");
    await runTests();
    return createdImages.length;
  } catch (error) {
    if (replacedCatalog) {
      if (await fs.readFile(CATALOG_PATH, "utf8") !== nextSource) {
        throw new Error(`${error.message} The catalog was edited during validation. Review those edits before retrying.`, { cause: error });
      }
      await fs.writeFile(stagedCatalog, source, "utf8");
      await fs.rename(stagedCatalog, CATALOG_PATH);
    }
    await Promise.all(createdImages.map((filename) => fs.rm(filename, { force: true })));
    if (replacedCatalog || createdImages.length > 0) {
      try {
        const { buildSite } = require("../src/build-site");
        await buildSite();
      } catch (buildError) {
        throw new Error(`${error.message} The restored catalog could not be rebuilt (${buildError.message}).`, { cause: error });
      }
    }
    throw error;
  } finally {
    await fs.rm(STAGING_DIR, { recursive: true, force: true });
  }
}

async function syncCardCatalog(html) {
  const selectorCards = parseCardSelector(html);
  const nextCatalog = catalogEntries(selectorCards);
  const source = await fs.readFile(CATALOG_PATH, "utf8");
  const { catalog: catalogSection, costs: costSection } = readCatalogSource(source);
  const oldCatalog = catalogSection.value;
  const oldKeys = new Set(oldCatalog.map((card) => card.key));
  const newKeys = new Set(nextCatalog.map((card) => card.key));
  const missingFromPaste = oldCatalog.filter((card) => !newKeys.has(card.key));
  if (missingFromPaste.length > 0) {
    throw new Error(
      `The pasted block is incomplete; it is missing existing cards: ` +
        `${missingFromPaste.map((card) => card.key).join(", ")}.`,
    );
  }
  const missingBase = nextCatalog.find((card) => !newKeys.has(card.baseKey));
  if (missingBase) {
    throw new Error(`Card ${missingBase.key} is missing its base card ${missingBase.baseKey}.`);
  }

  const costs = await promptForMissingCosts(nextCatalog, costSection.value);
  const downloads = await downloadMissingImages(selectorCards.filter((card) => newKeys.has(card.key)));
  const sortedCosts = Object.fromEntries(Object.entries(costs).sort(([a], [b]) => a.localeCompare(b)));

  let nextSource = replaceManagedJson(source, catalogSection, nextCatalog);
  const nextSections = readCatalogSource(nextSource);
  nextSource = replaceManagedJson(nextSource, nextSections.costs, sortedCosts);

  const downloaded = await updateCatalogFiles(source, nextSource, downloads);
  return {
    catalogCount: nextCatalog.length,
    added: nextCatalog.filter((card) => !oldKeys.has(card.key)),
    downloaded,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      "Copy cardSelectorContent outerHTML, then run: npm run sync-cards\n" +
        "Optional file input: npm run sync-cards -- path/to/card-selector.html\n",
    );
    process.exitCode = args.length > 1 ? 1 : 0;
    return;
  }

  const html = await readHtmlInput(args[0]);
  const result = await syncCardCatalog(html);
  process.stdout.write(`\nSynced ${result.catalogCount} playable cards in RoyaleAPI order.\n`);
  if (result.added.length > 0) {
    process.stdout.write(`Added: ${result.added.map((card) => card.name).join(", ")}\n`);
  }
  process.stdout.write(`Downloaded ${result.downloaded} missing image${result.downloaded === 1 ? "" : "s"}.\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`Card sync failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  catalogEntries,
  imageDownloadUrl,
  parseCardSelector,
  readCatalogSource,
};
