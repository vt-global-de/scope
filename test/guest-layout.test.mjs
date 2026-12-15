import assert from "node:assert/strict";
import test from "node:test";
import { applyGuestLayout, createGuestLayoutReader, validateGuestLayout } from "../src/guest-layout.mjs";

const services = [
  { id: "one", name: "One", status: "up" },
  { id: "two", name: "Two", status: "down", url: "https://two.example.test/" }
];

test("applies guest order and size only to currently shared cards", () => {
  const layout = [{ id: "hidden", size: "wide" }, { id: "two", size: "wide" }, { id: "two", size: "standard" }];
  assert.deepEqual(applyGuestLayout(services, layout), [
    { name: "Two", size: "medium", url: "https://two.example.test/" },
    { name: "One" }
  ]);
  assert.deepEqual(applyGuestLayout(services, layout, { includeIds: true }),
    [{ id: "two", name: "Two", url: "https://two.example.test/", size: "medium" },
      { id: "one", name: "One", size: "small" }]);
  assert.deepEqual(applyGuestLayout(services.slice(0, 1), layout), [{ name: "One" }]);
  assert.deepEqual(applyGuestLayout(services, []).map(({ name }) => name), ["One", "Two"]);
});

test("rejects unpublished, repeated or malformed cards and never accepts a URL or access override", () => {
  const card = { id: "one", size: "small" };
  assert.deepEqual(validateGuestLayout({ cards: [card] }, services), [card]);
  assert.deepEqual(validateGuestLayout({ cards: [] }, services), []);
  for (const cards of [
    [{ id: "hidden", size: "wide" }], [card, card], [{ ...card, url: "https://example.test/" }],
    [{ ...card, size: "wide" }], [{ ...card, guest: true }]
  ]) assert.throws(() => validateGuestLayout({ cards }, services), /ungültige/);
});

test("shares a cached layout read and does not let an in-flight read override a save", async () => {
  let time = 0;
  let reads = 0;
  let resolveFirst;
  const previous = new Promise((resolve) => { resolveFirst = resolve; });
  const reader = createGuestLayoutReader(() => ++reads === 1 ? previous : Promise.reject(new Error("db offline")), {
    now: () => time, ttlMs: 100
  });
  const first = reader.read();
  const second = reader.read();
  await Promise.resolve();
  assert.equal(reads, 1);
  const saved = [{ id: "two", size: "wide" }];
  reader.publish(saved);
  resolveFirst([]);
  assert.deepEqual(await Promise.all([first, second, reader.read()]), [saved, saved, saved]);
  time += 101;
  assert.deepEqual(await reader.read(), saved);
  assert.equal(reads, 2);
});
