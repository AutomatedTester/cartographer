/**
 * ElementDeduplicator: merge a page's high-intent elements that say the same
 * thing, using a sentence-embedding model loaded once in the MCP server.
 *
 * This used to run inside each crawled page. The model then lived in page
 * JavaScript, so every navigation threw it away, and every crawl started a
 * fresh Chrome profile, so it was downloaded again each time. With a 5 s load
 * budget most pages quietly fell back to heuristic scoring. Here the model is
 * loaded once per process, the download is cached on disk by Transformers.js,
 * and embeddings are remembered across pages and crawls.
 *
 * The rules are unchanged from the in-page version: only elements that are
 * not form controls, buttons or links are merged, and only when their
 * descriptions have a cosine similarity above 0.92. When the model is not
 * ready in time, elements are re-scored with the heuristic scorer instead,
 * as before.
 */

import type { HighIntentElement } from "./types.js";
import { HeuristicScorer } from "./heuristic-scorer.js";
import {
  STOCK_MODEL,
  cosineSimilarity,
  loadTransformersEmbedder,
  resolveModelSource,
  type Embedder,
} from "./semantic-matcher.js";
import { envSetting } from "./env.js";

/** The sentence model used to compare elements. */
export const DEDUP_MODEL = STOCK_MODEL;

/** Similarity above which two elements count as the same thing. */
export const DEDUP_SIMILARITY = 0.92;

/**
 * Form controls, buttons and links are never merged: two "Add to cart"
 * buttons for different products, or two text fields, are different tests.
 */
export const NON_DEDUP_TAGS: ReadonlySet<string> = new Set(["input", "button", "a", "textarea", "select"]);

/** Set to "off" (or "0"/"false") to skip the model and always score heuristically. */
export const DEDUP_MODEL_ENV = "CARTOGRAPHER_DEDUP_MODEL";

/** How long a page waits for the model before using heuristics, by default. */
export const DEFAULT_MODEL_LOAD_TIMEOUT_MS = 5000;

/** Texts sent to the model in one call. */
const BATCH_SIZE = 50;

/** After a failed load, wait this long before trying again. */
const RETRY_AFTER_MS = 5 * 60 * 1000;

/** Description → embedding entries kept; navigation repeats on every page. */
const MAX_CACHED_EMBEDDINGS = 5000;

/** What de-duplicating one page produced, and how. */
export interface DedupOutcome {
  elements: HighIntentElement[];
  /** "cpu" when the model was used, "none" when heuristics were. */
  device: "cpu" | "none";
  /** Time this page spent waiting for the model to load, in ms. */
  modelLoadTime: number;
  /** Time spent embedding and merging (or scoring heuristically), in ms. */
  deduplicationTime: number;
}

export interface ElementDeduplicatorOptions {
  /** Builds the embedder. Defaults to loading DEDUP_MODEL. Tests pass their own. */
  loadEmbedder?: () => Promise<Embedder>;
  /** Never load the model; always score heuristically. */
  disabled?: boolean;
  /** Clock, for tests. */
  now?: () => number;
}

/**
 * The text embedded for an element. Kept exactly as the in-page analyzer
 * built it, so the 0.92 threshold means what it meant before.
 */
export function elementDescription(el: HighIntentElement): string {
  const parts: string[] = [el.tag];
  if (el.id) parts.push(`id="${el.id}"`);
  if (el.classes?.length) parts.push(`class="${el.classes.join(" ")}"`);
  if (el.ariaLabel) parts.push(`aria-label="${el.ariaLabel}"`);
  if (el.text) parts.push(`text="${el.text}"`);
  if (el.intentReasons?.length) parts.push(el.intentReasons.join("; "));
  return parts.join(" ");
}

/**
 * Keep the first of each group of near-identical elements. `embeddings[i]`
 * belongs to `elements[i]`; a null embedding is never merged.
 */
export function mergeSimilar(
  elements: HighIntentElement[],
  embeddings: (number[] | null)[],
  threshold: number = DEDUP_SIMILARITY
): HighIntentElement[] {
  const kept: HighIntentElement[] = [];
  const used = new Array(elements.length).fill(false);
  for (let i = 0; i < elements.length; i++) {
    if (used[i]) continue;
    kept.push(elements[i]);
    used[i] = true;
    if (NON_DEDUP_TAGS.has(elements[i].tag)) continue;
    const a = embeddings[i];
    if (!a) continue;
    for (let j = i + 1; j < elements.length; j++) {
      if (used[j] || NON_DEDUP_TAGS.has(elements[j].tag)) continue;
      const b = embeddings[j];
      if (b && cosineSimilarity(a, b) > threshold) used[j] = true;
    }
  }
  return kept;
}

export class ElementDeduplicator {
  private readonly loadEmbedder: () => Promise<Embedder>;
  private readonly disabled: boolean;
  private readonly now: () => number;

  private embedder: Embedder | null = null;
  private loading: Promise<Embedder | null> | null = null;
  private failedAt: number | null = null;
  private readonly cache = new Map<string, number[]>();

  constructor(options: ElementDeduplicatorOptions = {}) {
    this.loadEmbedder =
      options.loadEmbedder ?? (() => loadTransformersEmbedder(resolveModelSource(DEDUP_MODEL)));
    this.disabled = options.disabled ?? false;
    this.now = options.now ?? Date.now;
  }

  /** Whether the environment turns the model off. */
  static disabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
    const value = (envSetting(DEDUP_MODEL_ENV, env) ?? "").trim().toLowerCase();
    return value === "off" || value === "0" || value === "false";
  }

  /** Start loading the model without waiting, so it overlaps Chrome starting up. */
  warmUp(): void {
    if (!this.disabled) void this.getEmbedder();
  }

  /**
   * Merge near-identical elements on one page. Waits up to
   * `modelLoadTimeoutMs` for the model; if it is not ready, the page is scored
   * heuristically and the load carries on for later pages.
   */
  async dedupe(
    elements: HighIntentElement[],
    modelLoadTimeoutMs: number = DEFAULT_MODEL_LOAD_TIMEOUT_MS
  ): Promise<DedupOutcome> {
    const waitStart = this.now();
    const embed = this.disabled ? null : await this.waitForEmbedder(modelLoadTimeoutMs);
    const modelLoadTime = this.now() - waitStart;

    const start = this.now();
    if (embed) {
      try {
        const embeddings = await this.embedAll(embed, elements.map(elementDescription));
        return {
          elements: mergeSimilar(elements, embeddings),
          device: "cpu",
          modelLoadTime,
          deduplicationTime: this.now() - start,
        };
      } catch (err) {
        console.error(`[dedup] Embedding failed; using heuristic scoring: ${errorMessage(err)}`);
      }
    }
    return {
      elements: new HeuristicScorer().scoreElements(elements),
      device: "none",
      modelLoadTime,
      deduplicationTime: this.now() - start,
    };
  }

  private async embedAll(embed: Embedder, texts: string[]): Promise<(number[] | null)[]> {
    const missing = [...new Set(texts.filter((t) => !this.cache.has(t)))];
    for (let i = 0; i < missing.length; i += BATCH_SIZE) {
      const batch = missing.slice(i, i + BATCH_SIZE);
      const vectors = await embed(batch);
      batch.forEach((text, k) => this.remember(text, vectors[k]));
    }
    return texts.map((t) => {
      const v = this.cache.get(t);
      return v && v.length > 0 ? v : null;
    });
  }

  private remember(text: string, vector: number[] | undefined): void {
    if (this.cache.size >= MAX_CACHED_EMBEDDINGS) {
      this.cache.delete(this.cache.keys().next().value as string);
    }
    this.cache.set(text, vector ?? []);
  }

  private async waitForEmbedder(timeoutMs: number): Promise<Embedder | null> {
    if (this.embedder) return this.embedder;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    try {
      const embed = await Promise.race([this.getEmbedder(), timeout]);
      if (!embed && this.loading) {
        console.error(`[dedup] Model not ready after ${timeoutMs}ms; using heuristic scoring for this page`);
      }
      return embed;
    } finally {
      clearTimeout(timer);
    }
  }

  private getEmbedder(): Promise<Embedder | null> {
    if (this.embedder) return Promise.resolve(this.embedder);
    if (this.loading) return this.loading;
    if (this.failedAt !== null && this.now() - this.failedAt < RETRY_AFTER_MS) {
      return Promise.resolve(null);
    }
    const started = this.now();
    this.loading = this.loadEmbedder().then(
      (embed) => {
        console.error(`[dedup] Model loaded in ${this.now() - started}ms`);
        this.embedder = embed;
        this.failedAt = null;
        this.loading = null;
        return embed;
      },
      (err) => {
        console.error(`[dedup] Model unavailable; using heuristic scoring: ${errorMessage(err)}`);
        this.failedAt = this.now();
        this.loading = null;
        return null;
      }
    );
    return this.loading;
  }
}

let shared: ElementDeduplicator | null = null;

/** The process-wide deduplicator, so every crawl shares one loaded model. */
export function sharedDeduplicator(): ElementDeduplicator {
  shared ??= new ElementDeduplicator({ disabled: ElementDeduplicator.disabledByEnv() });
  return shared;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
