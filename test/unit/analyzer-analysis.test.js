/**
 * Behavioural coverage for DomAnalyzer.analyzeCurrentPage, which runs in the
 * crawled page. It loads no model: it returns every candidate element, and
 * the server merges and sorts them (see element-deduplicator.test.js).
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  installBrowserGlobals,
  loadAnalyzerModule,
  node,
  setPageBody,
} from "../helpers/analyzer-harness.js";

let restoreGlobals = () => {};

function muteConsole() {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  return () => Object.assign(console, saved);
}

afterEach(() => {
  restoreGlobals();
  restoreGlobals = () => {};
});

/** Build a page of N interactive buttons plus a heading. */
function buildPage(buttonCount) {
  const nodes = [node("h1", { text: "Checkout" })];
  for (let i = 0; i < buttonCount; i += 1) {
    nodes.push(
      node("button", {
        id: `action-${i}`,
        text: `Action ${i}`,
        attrs: { type: "button" },
      })
    );
  }
  return nodes;
}

async function analyze({ globals = {}, body, ...args } = {}) {
  restoreGlobals = installBrowserGlobals(globals);
  const unmute = muteConsole();
  try {
    const { DomAnalyzer } = await loadAnalyzerModule();
    const analyzer = new DomAnalyzer();
    setPageBody(body ?? buildPage(3));
    const result = await analyzer.analyzeCurrentPage(args.intentThreshold ?? 25);
    return { analyzer, result };
  } finally {
    unmute();
  }
}

describe("analyzeCurrentPage result shape", () => {
  it("reports the page url and title", async () => {
    const { result } = await analyze();

    assert.equal(result.url, "https://example.test/page");
    assert.equal(result.title, "Test Page");
    assert.ok(Array.isArray(result.highIntentElements));
    assert.ok(Array.isArray(result.consoleLogs));
  });

  it("surfaces interactive elements as high intent", async () => {
    const { result } = await analyze({ body: buildPage(3) });

    const locators = result.highIntentElements.map((el) => el.locator);
    assert.ok(
      locators.some((l) => l.includes("action-0")),
      `expected a button locator, got ${JSON.stringify(locators)}`
    );
  });

  it("ignores non-interactive content below the intent threshold", async () => {
    const { result } = await analyze({
      body: [node("p", { text: "Just some prose" }), node("span", { text: "more" })],
      intentThreshold: 25,
    });

    assert.deepEqual(result.highIntentElements, []);
  });

  it("leaves the model fields of the metrics for the server to fill in", async () => {
    const { result } = await analyze();

    assert.ok(result.metrics, "metrics should be present");
    assert.equal(result.metrics.device, "none");
    assert.equal(result.metrics.modelLoadTime, 0);
    assert.equal(result.metrics.deduplicationTime, 0);
    assert.equal(typeof result.metrics.analysisTime, "number");
    assert.ok(result.metrics.elementsAnalyzed >= 1);
    assert.equal(result.metrics.elementsClustered, result.highIntentElements.length);
  });

  it("reports zero LLM tokens", async () => {
    const { result } = await analyze();
    assert.equal(result.metrics.tokensUsed, 0);
  });

  it("leaves test-case generation to the server", async () => {
    const { result } = await analyze();
    assert.deepEqual(result.generatedTestCases, []);
  });
});

describe("analyzeCurrentPage candidates", () => {
  const roleButton = (id, text) =>
    node("div", { id, text, attrs: { role: "button", tabindex: "0" } });

  it("returns near-identical elements unmerged, in document order", async () => {
    const { result } = await analyze({
      body: [roleButton("cart-1", "Add to cart"), roleButton("cart-2", "Add to cart"), roleButton("wish", "Wishlist")],
    });

    assert.deepEqual(result.highIntentElements.map((e) => e.id), ["cart-1", "cart-2", "wish"]);
  });

  it("keeps every element of a large page", async () => {
    const { result } = await analyze({ body: buildPage(120) });

    assert.ok(result.metrics.elementsAnalyzed >= 120);
    assert.equal(result.highIntentElements.filter((e) => e.tag === "button").length, 120);
  });

  it("ships a bundle small enough to inject into every page", async () => {
    // Merging moved to the server. The bundle with Transformers.js in it was
    // about 2 MB, and every page paid to parse it; this fails if the model
    // library is pulled back into the page.
    const { stat } = await import("node:fs/promises");
    const { size } = await stat(new URL("../../build/analyzer.browser.js", import.meta.url));
    assert.ok(size < 100_000, `analyzer.browser.js is ${size} bytes`);
  });
});
