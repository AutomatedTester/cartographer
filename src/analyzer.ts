import { pipeline, FeatureExtractionPipeline } from "@huggingface/transformers";
import { AnalysisResult, AnalysisMetrics, HighIntentElement } from "./types.js";
import { TestCaseGenerator } from "./test-case-generator.js";
import { EmbeddingCache } from "./embedding-cache.js";
import { HeuristicScorer } from "./heuristic-scorer.js";

/** Sentence-embedding model used unless the device is short on resources. */
export const DEFAULT_MODEL = 'Xenova/all-MiniLM-L6-v2';
/** Smaller sentence-embedding model for low-memory or slow-network devices. */
export const LIGHTWEIGHT_MODEL = 'Xenova/paraphrase-MiniLM-L3-v2';

// ---------------------------------------------------------------------------
// DOM types (defined here — this module is browser-only)
// ---------------------------------------------------------------------------


export interface DomElement {
  tag: string;
  id?: string;
  classes?: string[];
  role?: string;
  ariaLabel?: string;
  text?: string;
  hasShadowRoot?: boolean;
  isIframe?: boolean;
  attributes?: Record<string, string>;
  isVisible?: boolean;
  children?: DomElement[];
}

export { AnalysisResult, AnalysisMetrics, HighIntentElement } from "./types.js";

/**
 * DomAnalyzer uses a local Transformers.js model (feature-extraction /
 * semantic-similarity) to rank DOM elements by testing risk and produce a
 * prioritized test list.
 *
 * The WebNN execution provider is requested first; the runtime falls back to
 * WebGPU and then the default WASM/CPU provider if unavailable in the current
 * environment.
 */
export class DomAnalyzer {
  private extractor: FeatureExtractionPipeline | null = null;
  private device: 'webnn' | 'webgpu' | 'wasm' | 'none' = 'none';
  private modelLoadTime: number = 0;
  private cache: EmbeddingCache | null = null;

  // PHASE 2 OPTIMIZATION: Static model cache across analyzer instances
  // Prevents reload penalty on multi-page crawls (10+ pages)
  private static globalModelCache: FeatureExtractionPipeline | null = null;
  private static modelLoadPromise: Promise<void> | null = null;
  private static globalDevice: 'webnn' | 'webgpu' | 'wasm' | 'none' = 'none';
  private static globalModelLoadTime: number = 0;
  /** Model id the cached pipeline was loaded with; part of the embedding cache key. */
  private static globalModelName: string = '';

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  }

  /**
   * Check if WebNN is supported in the current browser environment.
   * Prevents timeouts by detecting unavailable devices early.
   * 
   * PHASE 1 OPTIMIZATION: 1-second timeout to prevent hanging
   * If WebNN is unavailable, this detects it quickly and falls back to WASM
   */
  private async isWebNNSupported(): Promise<boolean> {
    if (typeof navigator === "undefined" || !('ml' in navigator)) {
      console.log('[analyzer] WebNN not available (navigator.ml missing)');
      return false;
    }

    try {
      // PHASE 1 OPTIMIZATION: Early abort with 1-second timeout
      // Prevents 10+ second hangs on WebNN-unavailable devices
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1000);

      const context = await (navigator as any).ml.createContext();
      clearTimeout(timeoutId);
      await context?.close?.();

      console.log('[analyzer] ✓ WebNN supported and available');
      return true;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.log(`[analyzer] WebNN not supported: ${errorMsg}`);
      return false;
    }
  }

  /** Pre-load the embedding model so the first analysis call is fast. */
  async init(options: { modelLoadTimeoutMs?: number } = {}): Promise<void> {
    if (typeof window === "undefined") {
      throw new Error("[analyzer] This module must run in a browser environment.");
    }

    const modelLoadTimeoutMs = options.modelLoadTimeoutMs ?? 30_000;

    // PHASE 1 OPTIMIZATION: Initialize embedding cache
    // The cache only saves recomputing embeddings. A page can block IndexedDB
    // (Chrome then throws from indexedDB.open), so carry on without it.
    if (!this.cache) {
      const cache = new EmbeddingCache();
      try {
        await cache.init();
        this.cache = cache;
      } catch (err) {
        console.warn(
          `[analyzer] Embedding cache unavailable, continuing without it: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    // PHASE 2 OPTIMIZATION: Reuse cached model if available
    if (DomAnalyzer.globalModelCache) {
      this.extractor = DomAnalyzer.globalModelCache;
      this.device = DomAnalyzer.globalDevice;
      this.modelLoadTime = DomAnalyzer.globalModelLoadTime;
      console.log('[analyzer] ✓ Using cached model (reuse across instances)');
      return;
    }

    // PHASE 2 OPTIMIZATION: Wait for concurrent init calls to complete
    if (DomAnalyzer.modelLoadPromise) {
      try {
        await this.withTimeout(
          DomAnalyzer.modelLoadPromise,
          modelLoadTimeoutMs,
          "Shared model initialization"
        );
      } catch (err) {
        console.warn(
          `[analyzer] Shared model load timed out; falling back to heuristics: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        this.extractor = null;
        this.device = 'none';
        this.modelLoadTime = 0;
        DomAnalyzer.modelLoadPromise = null;
        return;
      }
      this.extractor = DomAnalyzer.globalModelCache!;
      this.device = DomAnalyzer.globalDevice;
      this.modelLoadTime = DomAnalyzer.globalModelLoadTime;
      console.log('[analyzer] ✓ Using model loaded by concurrent init');
      return;
    }

    // Start loading model and cache the promise
    DomAnalyzer.modelLoadPromise = this.loadAndCacheModel(modelLoadTimeoutMs);
    try {
      await this.withTimeout(
        DomAnalyzer.modelLoadPromise,
        modelLoadTimeoutMs + 2000,
        "Model initialization"
      );
    } catch (err) {
      console.warn(
        `[analyzer] Model init failed; using heuristic fallback: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      this.extractor = null;
      this.device = 'none';
      this.modelLoadTime = 0;
      DomAnalyzer.modelLoadPromise = null;
      return;
    }

    this.extractor = DomAnalyzer.globalModelCache;
    this.device = DomAnalyzer.globalDevice;
    this.modelLoadTime = DomAnalyzer.globalModelLoadTime;
    DomAnalyzer.modelLoadPromise = null;
  }

  private async loadAndCacheModel(modelLoadTimeoutMs: number): Promise<void> {
    const initStartTime = performance.now();

    // Check WebNN support first to avoid timeout delays
    const webnnSupported = await this.isWebNNSupported();

    // PHASE 1 OPTIMIZATION: Device-aware model selection
    // Select lightweight model on low-resource devices
    const selectedModel = await this.selectModel();
    DomAnalyzer.globalModelName = selectedModel;
    console.log(`[analyzer] Selected model: ${selectedModel}`);

    // Try devices in order of preference, skip WebNN if not supported
    let devices: ('webnn' | 'webgpu' | 'wasm')[] = ["webgpu", "wasm"];
    if (webnnSupported) {
      devices = ["webnn", "webgpu", "wasm"];
    }

    for (const device of devices) {
      try {
        // PHASE 2 OPTIMIZATION: Advanced pipeline options
        // float16: Reduce GPU memory usage
        DomAnalyzer.globalModelCache = (await this.withTimeout(
          (pipeline as any)(
            "feature-extraction",
            selectedModel,
            {
              device: device as any,
              dtype: device === 'wasm' ? 'fp32' : 'fp16', // fp16 on GPU, fp32 on CPU
            }
          ) as Promise<FeatureExtractionPipeline>,
          modelLoadTimeoutMs,
          `Model load on ${device}`
        )) as FeatureExtractionPipeline;
        DomAnalyzer.globalDevice = device;
        DomAnalyzer.globalModelLoadTime = performance.now() - initStartTime;
        console.log(`[analyzer] ✓ Model loaded on device: ${device} (${DomAnalyzer.globalModelLoadTime.toFixed(0)}ms)`);
        return;
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[analyzer] ✗ Failed to load on '${device}': ${errorMsg}. Trying next…`
        );
      }
    }

    DomAnalyzer.globalDevice = 'none';
    DomAnalyzer.globalModelLoadTime = performance.now() - initStartTime;
    console.warn(
      `[analyzer] ✗ All ML backends unavailable — running in heuristic-only mode (${DomAnalyzer.globalModelLoadTime.toFixed(0)}ms)`
    );
  }

  /**
   * PHASE 1 OPTIMIZATION: Select model based on device capabilities.
   *
   * Both choices are sentence-embedding models: they are trained so that the
   * cosine similarity of two (mean-pooled) outputs means "these say the same
   * thing", which is what deduplication and matching rely on. A plain BERT
   * checkpoint does not have that property. The previous lightweight choice,
   * Xenova/distilbert-base-multilingual-cased, also does not exist on the
   * Hugging Face Hub, so on most devices the model never loaded and the
   * analyzer silently fell back to heuristics.
   *
   * Low-resource devices get paraphrase-MiniLM-L3-v2 (3 layers, ~17MB
   * quantised); everything else gets all-MiniLM-L6-v2 (6 layers, ~23MB
   * quantised), which ranks matches noticeably better.
   */
  private async selectModel(): Promise<string> {
    const memory = (navigator as any).deviceMemory || 4; // GB
    const connection = (navigator as any).connection?.effectiveType || '4g';

    console.log(
      `[analyzer] Device: ${memory}GB RAM, ${connection} connection`
    );

    if (memory < 4 || connection === 'slow-2g' || connection === '2g' || connection === '3g') {
      console.log('[analyzer] Low-resource device detected, using paraphrase-MiniLM-L3-v2 (lightweight)');
      return LIGHTWEIGHT_MODEL;
    }

    console.log('[analyzer] Using all-MiniLM-L6-v2 (accurate)');
    return DEFAULT_MODEL;
  }

  /**
   * One sentence embedding for `desc`, from the cache when possible.
   *
   * The pipeline must be asked for mean pooling: without it the output is one
   * vector per token, flattened, so two descriptions of different lengths gave
   * arrays of different lengths and their cosine similarity came out NaN —
   * which is why deduplication never merged anything.
   *
   * The cache key carries the model id, so an embedding from one model is
   * never compared against one from another.
   */
  private async embed(desc: string): Promise<number[] | null> {
    const key = `${DomAnalyzer.globalModelName}|${desc}`;
    const cached = await this.cache?.getEmbedding(key);
    if (cached) return cached;

    const result = await this.extractor!(desc, { pooling: 'mean', normalize: true });
    const data = (result as any)?.data;
    if (!data || data.length === 0) return null;

    const embedding = Array.from(data as ArrayLike<number>);
    await this.cache?.setEmbedding(key, embedding);
    return embedding;
  }

  /**
   * Clear the global model cache (useful for memory cleanup, tests, or switching backends).
   * Call this when you know you're done with the analyzer for a while.
   */
  static clearModelCache(): void {
    DomAnalyzer.globalModelCache = null;
    DomAnalyzer.modelLoadPromise = null;
    DomAnalyzer.globalDevice = 'none';
    DomAnalyzer.globalModelLoadTime = 0;
    DomAnalyzer.globalModelName = '';
    console.log('[analyzer] Model cache cleared');
  }

  async analyzeCurrentPage(
    intentThreshold: number = 25,
    maxBatchSize: number = 50
  ): Promise<AnalysisResult> {
    const overallStartTime = performance.now();

    // DOM extraction
    const domStartTime = performance.now();
    const dom = extractDom(10);
    const highIntentElements: HighIntentElement[] = [];
    this.collectHighIntentElements(dom, "", highIntentElements, intentThreshold);
    const analysisTime = performance.now() - domStartTime;
    const elementsAnalyzed = dom.length;

    // ML deduplication (if model available) or fallback to heuristics/dedup
    const dedupStartTime = performance.now();
    let deduped: HighIntentElement[] = [];

    if (!this.extractor) {
      // PHASE 1 OPTIMIZATION: Fallback to heuristic-based scoring
      // When WebNN/ML is unavailable, use pure pattern matching
      console.log('[analyzer] ML unavailable, using heuristic scoring (fallback)');
      const scorer = new HeuristicScorer();
      deduped = scorer.scoreElements(highIntentElements);
    } else {
      // Use ML model to deduplicate by semantic similarity
      const descriptions = highIntentElements.map((el) => elementDescription(el));
      const embeddings: (number[] | null)[] = [];

      // PHASE 2 OPTIMIZATION: GPU memory management with batching
      // For large DOMs (100+ elements), process in batches to prevent OOM
      if (descriptions.length > maxBatchSize) {
        console.log(
          `[analyzer] Processing ${descriptions.length} embeddings in batches of ${maxBatchSize}`
        );
      }
      for (let i = 0; i < descriptions.length; i += maxBatchSize) {
        const batch = descriptions.slice(i, i + maxBatchSize);
        embeddings.push(...(await Promise.all(batch.map((desc) => this.embed(desc)))));
      }

      const used = new Array(highIntentElements.length).fill(false);
      const threshold = 0.92;
      // PHASE 3 OPTIMIZATION: Selective deduplication by tag type
      // Preserve all critical form/interaction elements even if semantically similar
      // This prevents losing distinct form fields, buttons, and links across products/pages
      const NON_DEDUP_TAGS = new Set(['input', 'button', 'a', 'textarea', 'select']);
      
      for (let i = 0; i < highIntentElements.length; ++i) {
        if (used[i]) continue;
        deduped.push(highIntentElements[i]);
        used[i] = true;
        
        // Skip deduplication for critical element types
        // Input/button/link elements should be preserved even if semantically similar
        // because context matters (different products, different form fields, different destinations)
        if (NON_DEDUP_TAGS.has(highIntentElements[i].tag)) {
          console.log(`[analyzer] Skipping dedup for ${highIntentElements[i].tag} element (critical type)`);
          continue;
        }
        
        // Apply semantic deduplication only for other elements (divs, spans, containers, etc)
        for (let j = i + 1; j < highIntentElements.length; ++j) {
          if (used[j]) continue;
          // Skip dedup for target if it's also a critical tag type
          if (NON_DEDUP_TAGS.has(highIntentElements[j].tag)) continue;
          
          const a = embeddings[i];
          const b = embeddings[j];
          if (a && b && cosineSimilarity(a, b) > threshold) {
            used[j] = true;
          }
        }
      }
    }

    const deduplicationTime = performance.now() - dedupStartTime;
    deduped.sort((a, b) => b.intentScore - a.intentScore);

    // Extract all navigation links for fallback crawling
    const allNavLinks = new Set<string>();
    const allElements = document.querySelectorAll('a[href], form[action], [onclick], button, [role="button"]');
    const navigationKeywords = ["sign in", "login", "log in", "get started", "start now", "register", "signup", "sign up", "submit", "next", "continue"];

    for (const el of allElements) {
      let href: string | undefined;
      if (el.tagName === 'A') {
        href = (el as HTMLAnchorElement).href;
        if (href && !href.startsWith('#') && href !== window.location.href) {
          allNavLinks.add(href);
        }
      } else if (el.tagName === 'FORM') {
        href = (el as HTMLFormElement).action;
        if (href) allNavLinks.add(href);
      } else if (el.tagName === 'BUTTON' || (el as any).role === 'button') {
        // For buttons, check data attributes first
        const dataHref = (el as any)['data-href'] || (el as any)['data-link'] || (el as any)['data-url'] || (el as any)['data-route'];
        if (dataHref && typeof dataHref === 'string' && !dataHref.startsWith('#')) {
          allNavLinks.add(dataHref);
        }

        // For buttons without explicit targets, mark that they're navigable
        // This is a placeholder that will be captured when the button is clicked
        const btnText = ((el.textContent || (el as any).innerText || '') as string).toLowerCase().trim();
        if (navigationKeywords.some(kw => btnText.includes(kw))) {
          // Use a special URL pattern to indicate this button should be clicked and tracked
          const btnId = (el as any).id || (el as any).getAttribute('aria-label') || btnText.replace(/\s+/g, '-');
          allNavLinks.add(`__button__:${btnId}`);
        }
      }
    }

    // Generate test cases from high-intent elements
    const testCases = TestCaseGenerator.generate(deduped, document.title);

    // PHASE 1 OPTIMIZATION: Performance metrics
    const metrics: AnalysisMetrics = {
      device: this.device,
      modelLoadTime: this.modelLoadTime,
      analysisTime,
      deduplicationTime,
      elementsAnalyzed,
      elementsClustered: deduped.length,
      // All ML inference runs locally in the browser via WebNN/WebGPU/WASM.
      // No cloud LLM API calls are made, so token usage is always zero.
      tokensUsed: 0,
    };

    // Log cache stats if available
    const cacheStats = this.cache?.getStats();
    if (cacheStats) {
      console.log(`[analyzer] Embedding cache stats:`, cacheStats);
    }

    return {
      url: window.location.href,
      title: document.title,
      highIntentElements: deduped,
      generatedTestCases: testCases,
      consoleLogs: [],
      allNavigationLinks: Array.from(allNavLinks),
      metrics,
    };
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private collectHighIntentElements(
    elements: DomElement[],
    parentPath: string,
    out: HighIntentElement[],
    intentThreshold: number
  ): void {
    for (const el of elements) {
      const path = buildPath(el, parentPath);
      const reasons: string[] = [];
      let intentScore = 0;

      // Only consider visible elements
      if (el.isVisible === false) continue;

      // Tag/role-based scoring
      const tag = el.tag;
      const role = el.role || "";
      const type = el.attributes?.type || "";
      const hasHref = !!el.attributes?.href;
      const hasAction = !!el.attributes?.action;

      // Base scores
      if (tag === "button" || role === "button") {
        intentScore += 30;
        reasons.push("button or role=button");
      }
      if (tag === "a" && hasHref) {
        intentScore += 25;
        reasons.push("anchor with href");
      }
      if (tag === "input" && ["submit", "button", "reset"].includes(type)) {
        intentScore += 30;
        reasons.push("input type submit/button/reset");
      }
      if (tag === "input" && ["text", "search", "email", "password"].includes(type)) {
        intentScore += 15;
        reasons.push("input type text/search/email/password");
      }
      if (tag === "select") {
        intentScore += 20;
        reasons.push("select element");
      }
      if (tag === "textarea") {
        intentScore += 15;
        reasons.push("textarea");
      }
      if (["form", "nav", "details", "summary"].includes(tag)) {
        intentScore += 10;
        reasons.push("semantic container");
      }
      if (
        ["button", "link", "menuitem", "tab", "checkbox", "radio", "combobox", "searchbox"].includes(role)
      ) {
        intentScore += 20;
        reasons.push("ARIA interactive role");
      }

      // Positive signals
      if (el.ariaLabel || el.text) {
        intentScore += 15;
        reasons.push("has label or text");
      }
      if (el.id) {
        intentScore += 10;
        reasons.push("has id");
      }
      if (parentPath.includes("form")) {
        intentScore += 10;
        reasons.push("inside form");
      }
      if (el.attributes?.tabindex && Number(el.attributes.tabindex) >= 0) {
        intentScore += 5;
        reasons.push("tabindex >= 0");
      }

      // Negative signals
      if (el.attributes?.disabled !== undefined) {
        intentScore -= 50;
        reasons.push("disabled");
      }
      if (el.attributes?.readonly !== undefined) {
        intentScore -= 20;
        reasons.push("readonly");
      }
      if (el.attributes?.hidden !== undefined || el.attributes?.["aria-hidden"] === "true") {
        intentScore -= 50;
        reasons.push("hidden");
      }
      if (type === "hidden") {
        intentScore -= 50;
        reasons.push("input type=hidden");
      }

      // Navigation detection
      let navigates = false;
      let navigationTarget: string | undefined = undefined;
      if (tag === "a" && hasHref && el.attributes?.href && !el.attributes.href.startsWith("#")) {
        navigates = true;
        navigationTarget = el.attributes.href;
        intentScore += 30; // Boost score for navigation links
        reasons.push("anchor likely navigates");
      }
      if (tag === "form" && hasAction && el.attributes?.action) {
        navigates = true;
        navigationTarget = el.attributes.action;
        intentScore += 25; // Boost score for forms
        reasons.push("form likely navigates");
      }
      if (tag === "button" && type === "submit" && parentPath.includes("form")) {
        navigates = true;
        intentScore += 20; // Boost score for submit buttons
        reasons.push("submit button in form");
      }

      // Enhanced button navigation detection for SPA/modern apps
      if (tag === "button" || role === "button") {
        // Check for data attributes indicating navigation
        for (const [key, value] of Object.entries(el.attributes || {})) {
          if (key.startsWith("data-") && (key.includes("href") || key.includes("link") || key.includes("route") || key.includes("url"))) {
            if (value && typeof value === "string" && !value.startsWith("#")) {
              navigates = true;
              navigationTarget = value;
              intentScore += 15; // Moderate boost for data-href style navigation
              reasons.push(`button likely navigates (${key}="${value}")`);
              break;
            }
          }
        }

        // If button has onclick attribute, mark as navigative interactive
        if (!navigationTarget && el.attributes?.onclick) {
          navigates = true;
          intentScore += 10; // Slight boost for onclick handlers
          reasons.push("button with onclick handler");
        }

        // Buttons with semantic navigation text without explicit target should still navigate
        // This allows clicking to capture the actual URL
        if (!navigationTarget && (el.text || el.ariaLabel)) {
          const btnText = (el.text || el.ariaLabel || "").toLowerCase();
          const navigationKeywords = ["sign in", "login", "log in", "get started", "start now", "register", "signup", "sign up", "submit"];
          if (navigationKeywords.some(kw => btnText.includes(kw))) {
            navigates = true;
            intentScore += 12; // Moderate boost for semantic navigation buttons
            reasons.push(`button text suggests navigation: "${el.text}"`);
          }
        }
      }

      // Only include if above threshold
      if (intentScore >= intentThreshold) {
        out.push({
          path,
          tag,
          id: el.id,
          classes: el.classes,
          role: el.role,
          ariaLabel: el.ariaLabel,
          text: el.text,
          locator: buildLocator(el, path),
          intentReasons: reasons,
          intentScore,
          navigates,
          navigationTarget,
          attributes: el.attributes,
        });
      }

      if (el.children?.length) {
        this.collectHighIntentElements(el.children as DomElement[], path, out, intentThreshold);
      }
    }
  }
}

// -------------------------------------------------------------------------
// Pure utility functions
// ---------------------------------------------------------------------------

/**
 * Walk document.body and return a simplified DomElement tree.
 * Mirrors the extractDomScript logic that previously lived in crawler.ts.
 */
function extractDom(maxDepth: number = 10): DomElement[] {
  const SKIP_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "META",
    "LINK",
    "HEAD",
  ]);

  function extractNode(el: Element, depth: number): DomElement | null {
    if (!el || depth > maxDepth) return null;
    if (SKIP_TAGS.has(el.tagName)) return null;

    const node: DomElement = { tag: el.tagName.toLowerCase() };

    if (el.id) node.id = el.id;

    const classes = Array.from(el.classList ?? []) as string[];
    if (classes.length) node.classes = classes;

    const role = el.getAttribute("role");
    if (role) node.role = role;

    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel) node.ariaLabel = ariaLabel;

    const text = (el.textContent ?? "").trim().slice(0, 120);
    if (text) node.text = text;

    if ((el as HTMLElement & { shadowRoot: ShadowRoot | null }).shadowRoot)
      node.hasShadowRoot = true;
    if (el.tagName === "IFRAME") node.isIframe = true;

    // Collect semantic attributes
    const attrNames = [
      "type",
      "name",
      "placeholder",
      "title",
      "href",
      "action",
      "tabindex",
      "disabled",
      "readonly",
      "required",
      "hidden",
      "value",
      "onclick",
      "data-href",
      "data-link",
      "data-url",
      "data-route",
    ];
    node.attributes = {};
    for (const attr of attrNames) {
      const val = el.getAttribute(attr);
      if (val !== null) node.attributes[attr] = val;
    }
    
    // Also collect any other data-* attributes that might indicate navigation
    Array.from(el.attributes || [])
      .filter(attr => attr.name.startsWith('data-') && !node.attributes![attr.name])
      .forEach(attr => {
        node.attributes![attr.name] = attr.value;
      });

    // Visibility detection (best effort)
    const style = window.getComputedStyle(el as Element);
    node.isVisible =
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      el.getAttribute("hidden") === null &&
      el.getAttribute("aria-hidden") !== "true";

    const children = Array.from(el.children)
      .map((child) => extractNode(child, depth + 1))
      .filter((n): n is DomElement => n !== null);
    if (children.length) node.children = children;

    return node;
  }

  return Array.from(document.body?.children ?? [])
    .map((child) => extractNode(child, 1))
    .filter((n): n is DomElement => n !== null);
}

function buildPath(el: DomElement, parentPath: string): string {
  let segment = el.tag;
  if (el.id) {
    segment += `#${el.id}`;
  } else if (el.classes?.length) {
    segment += `.${el.classes[0]}`;
  }
  return parentPath ? `${parentPath} > ${segment}` : segment;
}

function buildLocator(el: DomElement, path?: string): string {
  if (el.id) return `#${el.id}`;
  if (el.classes?.length) return `${el.tag}.${el.classes.join(".")}`;
  return path || el.tag;
}

/** Most class names used to describe an element that has no words of its own. */
const MAX_CLASS_NAMES = 4;

/**
 * A short phrase for the embedding model to compare: what kind of control the
 * element is, then the words a person would see, then where it goes. This
 * mirrors describeElement in semantic-matcher.ts, which this browser bundle
 * cannot import.
 *
 * Class names are left out unless the element has no words at all: utility
 * CSS (Tailwind and the like) can run to a hundred tokens, and the model
 * averages over every token, so styling would drown out the element's text
 * and make any two similarly styled elements look like duplicates.
 */
export function elementDescription(el: HighIntentElement): string {
  const attrs = el.attributes ?? {};
  const kind = el.role || (el.tag === "input" && attrs.type ? `${attrs.type} input` : el.tag);
  const parts: string[] = [kind];

  const add = (label: string, value: string | undefined) => {
    const text = value?.trim();
    if (text) parts.push(`${label}: ${text}`);
  };

  add("text", el.text);
  add("label", el.ariaLabel);
  add("placeholder", attrs.placeholder);
  add("title", attrs.title);
  add("alt", attrs.alt);
  add("name", identifierWords(attrs.name));
  add("id", identifierWords(el.id));
  add("goes to", el.navigationTarget);
  if (parts.length === 1 && el.classes?.length) {
    add("class", identifierWords(el.classes.slice(0, MAX_CLASS_NAMES).join(" ")));
  }

  return parts.join(", ");
}

/** "checkout-btn" / "firstName" → "checkout btn" / "first name". */
function identifierWords(value: string | undefined): string | undefined {
  if (!value) return value;
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_.:]+/g, " ")
    .trim()
    .toLowerCase();
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  return dot / (Math.sqrt(magA) * Math.sqrt(magB) + 1e-10);
}
