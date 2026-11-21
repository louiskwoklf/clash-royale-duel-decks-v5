#!/usr/bin/env node

"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const { getCardCatalog } = require("./card-catalog");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const CATALOG_MARKER = "/*__CARD_CATALOG__*/ []";

async function buildSite() {
  const workerTemplate = await fs.readFile(path.join(__dirname, "site-worker.js"), "utf8");
  if (!workerTemplate.includes(CATALOG_MARKER)) {
    throw new Error("The site worker is missing its card-catalog marker.");
  }

  const worker = workerTemplate.replace(CATALOG_MARKER, () => JSON.stringify(getCardCatalog()));
  const cache = path.join(ROOT, ".cache");
  await fs.mkdir(cache, { recursive: true });
  const staging = await fs.mkdtemp(path.join(cache, "site-build-"));
  const next = path.join(staging, "next");
  const previous = path.join(staging, "previous");
  let backedUp = false;
  try {
    await fs.mkdir(path.join(next, "server"), { recursive: true });
    await fs.cp(path.join(ROOT, "public"), path.join(next, "client"), { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(next, "server", "index.js"), worker, "utf8"),
      fs.writeFile(path.join(next, "package.json"), '{"type":"module"}\n', "utf8"),
    ]);
    try {
      await fs.rename(DIST, previous);
      backedUp = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await fs.rename(next, DIST);
    backedUp = false;
  } catch (error) {
    if (backedUp) {
      try {
        await fs.rename(previous, DIST);
        backedUp = false;
      } catch (restoreError) {
        throw new Error(`${error.message}. The previous build is available at ${previous} (${restoreError.message}).`, { cause: error });
      }
    }
    throw error;
  } finally {
    if (!backedUp) await fs.rm(staging, { recursive: true, force: true });
  }

  process.stdout.write("Built the Sites worker and static assets.\n");
}

if (require.main === module) {
  buildSite().catch((error) => {
    process.stderr.write(`Site build failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { buildSite };
