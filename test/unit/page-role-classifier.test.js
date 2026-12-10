/**
 * PageRoleClassifier: page descriptions and role probabilities, with a
 * deterministic stand-in for the sentence model.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  classifyPages,
  describePage,
  ROLE_PROTOTYPES,
  siteFurniture,
} from "../../build/page-role-classifier.js";
import { conceptEmbedder } from "./helpers/concept-embedder.js";

function quiet(fn) {
  const saved = console.error;
  console.error = () => {};
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.error = saved;
    });
}

function page(url, title, elements = []) {
  return { url, title, timestamp: 1, highIntentElements: elements, consoleLogs: [] };
}

const el = (tag, text, extra = {}) => ({
  tag,
  text,
  locator: `#${tag}`,
  intentScore: 70,
  intentReasons: [],
  ...extra,
});

describe("describePage", () => {
  it("combines the title, URL path words and element texts", () => {
    const text = describePage(
      page("https://shop.test/account/sign-in", "Welcome", [el("button", "Continue")])
    );
    assert.equal(text, "Welcome. page: account sign in. Continue");
  });

  it("names an input's type so an unlabelled password field still shows", () => {
    const text = describePage(
      page("https://shop.test/", "", [el("input", "", { attributes: { type: "password" } })])
    );
    assert.match(text, /password field/);
  });

  it("falls back to aria-label, placeholder, then name for an element's words", () => {
    const text = describePage(
      page("https://shop.test/", "T", [
        el("button", "", { ariaLabel: "Open basket" }),
        el("input", "", { attributes: { placeholder: "Search shoes" } }),
        el("input", "", { attributes: { name: "promo" } }),
      ])
    );
    assert.match(text, /Open basket/);
    assert.match(text, /Search shoes/);
    assert.match(text, /promo/);
  });

  it("leads with the highest-intent elements and caps how many it uses", () => {
    const elements = Array.from({ length: 20 }, (_, i) =>
      el("button", `b${i}`, { intentScore: i })
    );
    const text = describePage(page("https://shop.test/", "T", elements));
    assert.match(text, /^T\. b19, b18/);
    assert.doesNotMatch(text, /\bb0\b/);
    assert.equal(text.split(", ").length, 12);
  });

  it("keeps only the first few words of a long element text", () => {
    const blurb = "Shop our full range of winter jackets, waterproof boots and thermal accessories";
    const text = describePage(page("https://shop.test/", "T", [el("a", blurb)]));
    assert.equal(text, "T. Shop our full range of winter jackets, waterproof");
  });

  it("uses each label once, so a grid of identical buttons doesn't fill the description", () => {
    const elements = [el("button", "Add to cart"), el("button", "Add to cart"), el("a", "Next")];
    assert.equal(describePage(page("https://shop.test/", "T", elements)), "T. Add to cart, Next");
  });

  it("leaves out the site's furniture and lets the page's own elements fill the space", () => {
    const furniture = { titleParts: new Set(["demo shop"]), elementLabels: new Set(["Search", "Sign in"]) };
    const elements = [
      el("a", "Search", { intentScore: 90 }),
      el("a", "Sign in", { intentScore: 90 }),
      el("button", "Place order", { intentScore: 50 }),
    ];
    const text = describePage(page("https://shop.test/checkout", "Checkout | Demo Shop", elements), furniture);
    assert.equal(text, "Checkout. page: checkout. Place order");
  });

  it("drops numeric path segments and copes with a bad URL", () => {
    assert.equal(describePage(page("https://shop.test/order/12345", "")), "page: order");
    assert.equal(describePage(page("not a url", "Title")), "Title");
  });

  it("does not throw for a page with no elements list", () => {
    assert.equal(describePage({ url: "https://shop.test/cart", title: "Cart" }), "Cart. page: cart");
  });
});

describe("classifyPages", () => {
  const cart = page("https://shop.test/bag", "Your bag", [el("button", "Proceed")]);
  const login = page("https://shop.test/", "Members", [
    el("input", "", { attributes: { type: "password" } }),
    el("button", "Sign in"),
  ]);
  const thanks = page("https://shop.test/order/9", "Thank you for your order");

  it("gives each page the role whose descriptions it is closest to", async () => {
    const { embed } = conceptEmbedder();
    const scores = await classifyPages([cart, login, thanks], embed);

    assert.deepEqual(
      scores.map((s) => s.role),
      ["cart", "login", "success"]
    );
    assert.deepEqual(
      scores.map((s) => s.url),
      [cart.url, login.url, thanks.url]
    );
  });

  it("returns probabilities over every role that sum to one", async () => {
    const { embed } = conceptEmbedder();
    const [scores] = await classifyPages([cart], embed);

    assert.deepEqual(Object.keys(scores.probabilities).sort(), Object.keys(ROLE_PROTOTYPES).sort());
    const total = Object.values(scores.probabilities).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(total - 1) < 1e-9);
    assert.equal(scores.probability, scores.probabilities[scores.role]);
  });

  it("embeds prototypes and pages in one batch", async () => {
    const { embed, batches } = conceptEmbedder();
    await classifyPages([cart, login], embed);

    const prototypeCount = Object.values(ROLE_PROTOTYPES).flat().length;
    assert.equal(batches.length, 1);
    assert.equal(batches[0].length, prototypeCount + 2);
  });

  it("spreads probability more evenly at a higher temperature", async () => {
    const { embed } = conceptEmbedder();
    const [sharp] = await classifyPages([cart], embed, { temperature: 0.05 });
    const [soft] = await classifyPages([cart], embed, { temperature: 5 });

    assert.ok(sharp.probability > soft.probability);
    assert.equal(soft.role, "cart");
  });

  it("uses the default temperature when given a non-positive one", async () => {
    const { embed } = conceptEmbedder();
    const [byDefault] = await classifyPages([cart], embed);
    const [zero] = await classifyPages([cart], embed, { temperature: 0 });
    assert.equal(zero.probability, byDefault.probability);
  });

  it("returns an empty list for no pages without embedding anything", async () => {
    const { embed, batches } = conceptEmbedder();
    assert.deepEqual(await classifyPages([], embed), []);
    assert.equal(batches.length, 0);
  });

  it("returns null when the embedder has no model", async () => {
    assert.equal(await classifyPages([cart], async () => null), null);
  });

  it("returns null when the embedder returns the wrong number of vectors", async () => {
    assert.equal(await classifyPages([cart], async () => [[1]]), null);
  });

  it("returns null instead of throwing when the embedder fails", async () => {
    await quiet(async () => {
      const result = await classifyPages([cart], async () => {
        throw new Error("boom");
      });
      assert.equal(result, null);
    });
  });
});

describe("siteFurniture", () => {
  const sitePage = (url, title, labels) => page(url, title, labels.map((t) => el("a", t)));

  it("finds the title pieces and element labels on at least half of a site's pages", () => {
    const furniture = siteFurniture([
      sitePage("https://shop.test/a", "Login | Shop", ["Home", "Cart", "Log in"]),
      sitePage("https://shop.test/b", "Cart | Shop", ["Home", "Cart", "Checkout"]),
      sitePage("https://shop.test/c", "Shop. Search", ["Home", "Results"]),
      sitePage("https://shop.test/d", "About | Shop", ["Home", "Team"]),
    ]).get("shop.test");
    assert.deepEqual([...furniture.titleParts], ["shop"]);
    assert.deepEqual([...furniture.elementLabels].sort(), ["Cart", "Home"]);
  });

  it("keeps sites apart and says nothing about a site with too few pages to compare", () => {
    const furniture = siteFurniture([
      sitePage("https://a.test/1", "A", ["Home"]),
      sitePage("https://a.test/2", "A", ["Home"]),
      sitePage("https://b.test/1", "B", ["Home"]),
      sitePage("https://b.test/2", "B", ["Menu"]),
      sitePage("https://b.test/3", "B", ["Menu"]),
    ]);
    assert.equal(furniture.has("a.test"), false);
    assert.deepEqual([...furniture.get("b.test").elementLabels], ["Menu"]);
  });
});
