"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { getCardCatalog } = require("../src/card-catalog");

test("loads the RoyaleAPI card selector catalog", () => {
  const cards = getCardCatalog();

  assert.ok(cards.length >= 177);
  assert.equal(new Set(cards.map((card) => card.key)).size, cards.length);
  assert.ok(cards.some((card) => card.key === "balloon-hero"));
  assert.equal(cards.find((card) => card.key === "goblins").baseKey, "goblins");
  assert.equal(cards.find((card) => card.key === "valkyrie-ev1").baseKey, "valkyrie");
});

test("every catalog card has matching artwork and a base card with an elixir cost", () => {
  const cards = getCardCatalog();
  const byKey = new Map(cards.map((card) => [card.key, card]));
  const images = fs.readdirSync(path.join(__dirname, "..", "public", "cards"));
  assert.deepEqual(
    images.filter((name) => name.endsWith(".png")).sort(),
    cards.map(({ key }) => `${key}.png`).sort(),
  );
  for (const card of cards) {
    assert.ok(Number.isInteger(card.elixir), card.key);
    assert.equal(byKey.get(card.baseKey)?.elixir, card.elixir, card.key);
  }
});
