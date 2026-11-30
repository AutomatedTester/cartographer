/**
 * ElementDeduplicator: merging a page's near-identical elements in the server.
 *
 * The model is injected, so nothing is downloaded. Embeddings are keyed by
 * which label an element's description mentions, which makes "similar" a
 * property the test states rather than one a real model happens to have.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  DEDUP_MODEL,
  DEDUP_SIMILARITY,
  DEDUP_MODEL_ENV,
  ElementDeduplicator,
  elementDescription,
  mergeSimilar,
  sharedDeduplicator,
} from "../../build/element-deduplicator.js";
import { element } from "../fixtures/sessions.js";

let realError = null;
beforeEach(() => {
  realError = console.error;
  console.error = () => {};
});
afterEach(() => {
  console.error = realError;
});

/** A role=button div: the kind of element that may be merged. */
const div = (id, text, score = 60) =>
  element({ tag: "div", id, text, locator: `#${id}`, intentScore: score, intentReasons: ["role=button"] });

/** Unit vectors keyed by the label a description mentions. */
function byLabel(text) {
  if (text.includes("Add to cart")) return [1, 0, 0];
  if (text.includes("Add to bag")) return [0.99, 0.14, 0]; // cosine ~0.99
  if (text.includes("Wishlist")) return [0, 1, 0];
  return [0, 0, 1];
}

/** An embedder that records each call's texts. */
function recordingEmbedder(vectorFor = byLabel) {
  const calls = [];
  const embed = async (texts) => {
    calls.push(texts);
    return texts.map(vectorFor);
  };
  return { embed, calls };
}

function withEmbedder(embed, options = {}) {
  return new ElementDeduplicator({ loadEmbedder: async () => embed, ...options });
}

describe("elementDescription", () => {
  it("describes an element the way the in-page analyzer did", () => {
    const text = elementDescription(
      element({ tag: "div", id: "cart", classes: ["btn", "primary"], ariaLabel: "Add", text: "Add to cart", intentReasons: ["a", "b"] })
    );
    assert.equal(text, 'div id="cart" class="btn primary" aria-label="Add" text="Add to cart" a; b');
  });

  it("leaves out fields the element does not have", () => {
    assert.equal(elementDescription({ tag: "span", intentReasons: [] }), "span");
  });
});

describe("mergeSimilar", () => {
  it("keeps the first of two near-identical non-form elements", () => {
    const els = [div("cart-1", "Add to cart"), div("cart-2", "Add to bag"), div("wish", "Wishlist")];
    const kept = mergeSimilar(els, els.map((e) => byLabel(e.text)));
    assert.deepEqual(kept.map((e) => e.id), ["cart-1", "wish"]);
  });

  it("keeps elements whose embeddings differ", () => {
    const els = [div("cart", "Add to cart"), div("wish", "Wishlist")];
    assert.equal(mergeSimilar(els, els.map((e) => byLabel(e.text))).length, 2);
  });

  for (const tag of ["input", "button", "a", "textarea", "select"]) {
    it(`never merges a ${tag}, however similar`, () => {
      const els = [element({ tag, id: "x" }), element({ tag, id: "y" })];
      assert.equal(mergeSimilar(els, [[1, 0], [1, 0]]).length, 2);
    });
  }

  it("does not merge a div into a button that precedes it", () => {
    const els = [element({ tag: "button", id: "b" }), div("d", "Add to cart")];
    assert.equal(mergeSimilar(els, [[1, 0], [1, 0]]).length, 2);
  });

  it("keeps elements with no embedding", () => {
    const els = [div("a", "Add to cart"), div("b", "Add to cart")];
    assert.equal(mergeSimilar(els, [null, null]).length, 2);
    assert.equal(mergeSimilar(els, [[1, 0], null]).length, 2);
  });

  it("merges only above the threshold", () => {
    const els = [div("a", "x"), div("b", "y")];
    const justBelow = Math.cos(Math.acos(DEDUP_SIMILARITY) + 0.01);
    const b = [justBelow, Math.sqrt(1 - justBelow ** 2)];
    assert.equal(mergeSimilar(els, [[1, 0], b]).length, 2);
    assert.equal(DEDUP_SIMILARITY, 0.92);
  });
});

describe("ElementDeduplicator with the model", () => {
  it("merges near-identical elements and reports the cpu device", async () => {
    const { embed } = recordingEmbedder();
    const outcome = await withEmbedder(embed).dedupe([
      div("cart-1", "Add to cart"),
      div("cart-2", "Add to bag"),
      div("wish", "Wishlist"),
    ]);
    assert.equal(outcome.device, "cpu");
    assert.deepEqual(outcome.elements.map((e) => e.id), ["cart-1", "wish"]);
    assert.equal(typeof outcome.modelLoadTime, "number");
    assert.equal(typeof outcome.deduplicationTime, "number");
  });

  it("keeps the elements' own scores", async () => {
    const { embed } = recordingEmbedder();
    const outcome = await withEmbedder(embed).dedupe([div("wish", "Wishlist", 61)]);
    assert.equal(outcome.elements[0].intentScore, 61);
  });

  it("embeds in batches of at most 50 texts", async () => {
    const { embed, calls } = recordingEmbedder(() => [0, 0, 1]);
    const els = Array.from({ length: 120 }, (_, i) => element({ tag: "button", id: `b${i}`, text: `Action ${i}` }));
    const outcome = await withEmbedder(embed).dedupe(els);
    assert.deepEqual(calls.map((c) => c.length), [50, 50, 20]);
    assert.equal(outcome.elements.length, 120);
  });

  it("embeds each distinct description once", async () => {
    const { embed, calls } = recordingEmbedder();
    await withEmbedder(embed).dedupe([div("a", "Add to cart"), div("a", "Add to cart")]);
    assert.equal(calls.flat().length, 1);
  });

  it("remembers embeddings across pages", async () => {
    const { embed, calls } = recordingEmbedder();
    const dedup = withEmbedder(embed);
    await dedup.dedupe([div("nav", "Wishlist"), div("cart", "Add to cart")]);
    await dedup.dedupe([div("nav", "Wishlist"), div("other", "Something else")]);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].length, 1, "only the new element is embedded on the second page");
  });

  it("loads the model once for many pages", async () => {
    let loads = 0;
    const { embed } = recordingEmbedder();
    const dedup = new ElementDeduplicator({
      loadEmbedder: async () => {
        loads += 1;
        return embed;
      },
    });
    await Promise.all([dedup.dedupe([div("a", "x")]), dedup.dedupe([div("b", "y")])]);
    await dedup.dedupe([div("c", "z")]);
    assert.equal(loads, 1);
  });

  it("starts loading on warmUp", async () => {
    let loads = 0;
    const dedup = new ElementDeduplicator({
      loadEmbedder: async () => {
        loads += 1;
        return recordingEmbedder().embed;
      },
    });
    dedup.warmUp();
    dedup.warmUp();
    assert.equal(loads, 1);
  });

  it("uses DEDUP_MODEL, the stock sentence model", () => {
    assert.equal(DEDUP_MODEL, "Xenova/all-MiniLM-L6-v2");
  });
});

describe("ElementDeduplicator heuristic fallback", () => {
  const candidates = () => [
    element({ tag: "button", id: "signin", text: "Sign in", intentScore: 30 }),
    div("cart-1", "Add to cart"),
    div("cart-2", "Add to bag"),
  ];

  it("re-scores heuristically when turned off, and never loads the model", async () => {
    let loads = 0;
    const dedup = new ElementDeduplicator({
      disabled: true,
      loadEmbedder: async () => {
        loads += 1;
        return recordingEmbedder().embed;
      },
    });
    dedup.warmUp();
    const outcome = await dedup.dedupe(candidates());
    assert.equal(loads, 0);
    assert.equal(outcome.device, "none");
    assert.ok(outcome.elements.some((e) => e.id === "signin"));
    assert.ok(outcome.elements.every((e) => e.intentScore >= 25));
  });

  it("falls back when the model fails to load, and does not retry at once", async () => {
    let loads = 0;
    let clock = 0;
    const dedup = new ElementDeduplicator({
      now: () => clock,
      loadEmbedder: async () => {
        loads += 1;
        throw new Error("offline");
      },
    });
    assert.equal((await dedup.dedupe(candidates())).device, "none");
    clock = 60_000;
    assert.equal((await dedup.dedupe(candidates())).device, "none");
    assert.equal(loads, 1, "a failed load is not retried within five minutes");
    clock = 6 * 60_000;
    await dedup.dedupe(candidates());
    assert.equal(loads, 2);
  });

  it("scores a page heuristically while the model is still loading, then uses it", async () => {
    let release;
    const ready = new Promise((resolve) => (release = resolve));
    const { embed } = recordingEmbedder();
    const dedup = new ElementDeduplicator({ loadEmbedder: () => ready.then(() => embed) });

    const early = await dedup.dedupe(candidates(), 10);
    assert.equal(early.device, "none");

    release();
    const later = await dedup.dedupe(candidates(), 1000);
    assert.equal(later.device, "cpu");
  });

  it("falls back when embedding throws", async () => {
    const dedup = withEmbedder(async () => {
      throw new Error("bad input");
    });
    assert.equal((await dedup.dedupe(candidates())).device, "none");
  });
});

describe("ElementDeduplicator.disabledByEnv", () => {
  for (const value of ["off", "OFF", "0", "false", " off "]) {
    it(`is off for ${JSON.stringify(value)}`, () => {
      assert.equal(ElementDeduplicator.disabledByEnv({ [DEDUP_MODEL_ENV]: value }), true);
    });
  }
  for (const value of [undefined, "", "on", "1"]) {
    it(`is on for ${JSON.stringify(value)}`, () => {
      const env = value === undefined ? {} : { [DEDUP_MODEL_ENV]: value };
      assert.equal(ElementDeduplicator.disabledByEnv(env), false);
    });
  }
});

describe("sharedDeduplicator", () => {
  it("is one instance per process", () => {
    assert.equal(sharedDeduplicator(), sharedDeduplicator());
  });
});
