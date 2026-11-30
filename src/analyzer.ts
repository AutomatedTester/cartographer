import { AnalysisResult, AnalysisMetrics, HighIntentElement } from "./types.js";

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
 * DomAnalyzer runs inside the crawled page. It reads the DOM, scores each
 * element by how much it matters to test, and collects the page's navigation
 * links. It loads no model: merging near-identical elements, the heuristic
 * fallback and test-case generation happen in the MCP server (see
 * element-deduplicator.ts), where the model is loaded once per process.
 */
export class DomAnalyzer {
  /**
   * Candidate elements in document order, before merging. The server merges
   * near-identical ones, sorts them and generates test cases.
   */
  async analyzeCurrentPage(intentThreshold: number = 25): Promise<AnalysisResult> {
    const domStartTime = performance.now();
    const dom = extractDom(10);
    const highIntentElements: HighIntentElement[] = [];
    this.collectHighIntentElements(dom, "", highIntentElements, intentThreshold);
    const analysisTime = performance.now() - domStartTime;
    const elementsAnalyzed = dom.length;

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

    // The server fills in the model fields once it has merged the elements.
    const metrics: AnalysisMetrics = {
      device: 'none',
      modelLoadTime: 0,
      analysisTime,
      deduplicationTime: 0,
      elementsAnalyzed,
      elementsClustered: highIntentElements.length,
      tokensUsed: 0,
    };

    return {
      url: window.location.href,
      title: document.title,
      highIntentElements,
      generatedTestCases: [],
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


