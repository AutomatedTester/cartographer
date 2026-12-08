/**
 * PageRoleClassifier: say what each crawled page is for (a login page, a
 * cart, an order confirmation...) by comparing a sentence embedding of the
 * page with embeddings of short descriptions of each role.
 *
 * URL and keyword rules miss pages that use other words: a "/bag" page is a
 * cart and "Your order is on its way" is a confirmation, though neither
 * says so. Comparing meanings rather than words catches those.
 *
 * Everything runs locally with the same embedding model as the locator
 * lookup; nothing is sent to an LLM. The embedder is injected, so callers
 * decide which model to use and tests can pass a fake.
 */

import type { CrawledPage, HighIntentElement } from './types.js';
import { cosineSimilarity } from './semantic-matcher.js';

/**
 * Turns texts into one embedding each, or null when no model is available.
 * SemanticMatcher.embed fits this.
 */
export type TextEmbedder = (texts: string[]) => Promise<number[][] | null>;

/** What a page is for. */
export type PageRole =
    | 'login'
    | 'signup'
    | 'account'
    | 'form'
    | 'success'
    | 'product_list'
    | 'product_detail'
    | 'search_results'
    | 'cart'
    | 'checkout'
    | 'content';

/**
 * A few descriptions of each role. A page is compared with every one and a
 * role scores its best match, so several phrasings widen what a role covers
 * without one bad phrasing dragging the others down.
 */
export const ROLE_PROTOTYPES: Record<PageRole, string[]> = {
    login: [
        'log in page with email and password fields and a sign in button',
        'sign in to your account',
        'login form: username, password, forgot password',
    ],
    signup: [
        'create an account: register with email, password and confirm password',
        'sign up page for new users',
        'registration form to join',
    ],
    account: [
        'account dashboard after signing in',
        'my profile, settings and order history',
        'welcome back, you are logged in',
    ],
    form: [
        'contact form with name, email and message fields and a send button',
        'fill in your details and submit the form',
        'request a quote or book an appointment form',
    ],
    success: [
        'thank you, your submission was received',
        'order confirmed: confirmation number and receipt',
        'success, your request is complete',
    ],
    product_list: [
        'product category listing with many items, prices and filters',
        'shop all products, sort by price',
        'collection of items for sale',
    ],
    product_detail: [
        'product details page with price, size, colour and add to cart button',
        'item description, reviews and buy now',
        'single product page',
    ],
    search_results: [
        'search results for your query',
        'showing results, refine your search with filters',
        'search page with a query box and matching items',
    ],
    cart: [
        'shopping cart with items, quantities, subtotal and proceed to checkout',
        'your bag or basket',
        'review the items in your cart',
    ],
    checkout: [
        'checkout: shipping address, delivery options and payment details',
        'enter card number and place your order',
        'billing information and order summary',
    ],
    content: [
        'article or blog post with headings and paragraphs',
        'about us, company information and news',
        'help, FAQ and documentation page',
    ],
};

/** How sure the classifier is that one page plays each role. */
export interface PageRoleScores {
    url: string;
    /** Probability of each role; they sum to 1. */
    probabilities: Record<PageRole, number>;
    /** The most likely role. */
    role: PageRole;
    /** Probability of `role`. */
    probability: number;
}

export interface ClassifyOptions {
    /**
     * Softmax temperature over cosine similarities. Similarities from a
     * sentence model sit in a narrow band, so a low temperature is needed to
     * separate roles; higher values spread probability more evenly.
     */
    temperature?: number;
}

const ROLES = Object.keys(ROLE_PROTOTYPES) as PageRole[];

/** Most element texts used to describe one page. */
const MAX_ELEMENT_TEXTS = 12;

/**
 * Most words kept from one element's text. Product tiles and cards can carry
 * a sentence each; uncapped, twelve of them overrun the model's 256-token
 * input and blur the description across many topics. A short label is enough
 * to say what a control is for.
 */
const MAX_LABEL_WORDS = 8;

/**
 * An element whose label appears on at least this share of a site's crawled
 * pages is the site's own furniture (header search, "Sign in", newsletter
 * box), not what the page is for, and is left out of its description.
 */
export const SHARED_ELEMENT_SHARE = 0.5;

/** Fewest pages from one site before its shared elements can be told apart. */
const MIN_PAGES_FOR_SHARED = 3;

export const DEFAULT_TEMPERATURE = 0.05;

/**
 * Classify every page, in order, or return null when the embedder is
 * unavailable or fails, so the caller can carry on without these scores.
 */
export async function classifyPages(
    pages: CrawledPage[],
    embed: TextEmbedder,
    options: ClassifyOptions = {}
): Promise<PageRoleScores[] | null> {
    if (pages.length === 0) return [];

    const temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    const prototypes = ROLES.flatMap((role) => ROLE_PROTOTYPES[role].map((text) => ({ role, text })));
    const furniture = siteFurniture(pages);
    const pageTexts = pages.map((page) => describePage(page, furniture.get(siteOf(page.url))));

    let vectors: number[][] | null;
    try {
        vectors = await embed([...prototypes.map((p) => p.text), ...pageTexts]);
    } catch (err) {
        console.error(
            `[page-role-classifier] Embedding failed; skipping ML workflow detection: ${err instanceof Error ? err.message : err}`
        );
        return null;
    }
    if (!vectors || vectors.length !== prototypes.length + pageTexts.length) return null;

    const prototypeVectors = vectors.slice(0, prototypes.length);
    const pageVectors = vectors.slice(prototypes.length);

    return pages.map((page, i) => {
        const best = Object.fromEntries(ROLES.map((role) => [role, -1])) as Record<PageRole, number>;
        prototypes.forEach((proto, j) => {
            const sim = cosineSimilarity(pageVectors[i], prototypeVectors[j]);
            if (sim > best[proto.role]) best[proto.role] = sim;
        });

        const probabilities = softmax(best, temperature);
        const role = ROLES.reduce((a, b) => (probabilities[b] > probabilities[a] ? b : a));
        return { url: page.url, probabilities, role, probability: probabilities[role] };
    });
}

/**
 * A short description of a page for the model: its title, the words in its
 * URL path, and the text of its highest-intent elements (with input types,
 * so a password field is visible even without a label). What `furniture`
 * names as the site's own (its name in every title, its header and footer
 * links) is skipped, as are repeats of a label already used.
 */
export function describePage(page: CrawledPage, furniture: SiteFurniture = NO_FURNITURE): string {
    const parts: string[] = [];
    const title = titleParts(page.title)
        .filter((part) => !furniture.titleParts.has(part.toLowerCase()))
        .join(' - ');
    if (title) parts.push(title);

    const pathWords = urlPathWords(page.url);
    if (pathWords) parts.push(`page: ${pathWords}`);

    const elementTexts = [
        ...new Set(
            [...(page.highIntentElements ?? [])]
                .sort((a, b) => (b.intentScore ?? 0) - (a.intentScore ?? 0))
                .map(elementLabel)
                .filter((text) => text && !furniture.elementLabels.has(text))
        ),
    ].slice(0, MAX_ELEMENT_TEXTS);
    if (elementTexts.length > 0) parts.push(elementTexts.join(', '));

    return parts.join('. ');
}

/** What a site repeats on most of its pages, so it says nothing about any one. */
export interface SiteFurniture {
    /** Lower-cased pieces of the page title, split at separators like " | ". */
    titleParts: ReadonlySet<string>;
    /** Element labels, as describePage writes them. */
    elementLabels: ReadonlySet<string>;
}

const NO_FURNITURE: SiteFurniture = { titleParts: new Set(), elementLabels: new Set() };

/**
 * For each site (host) with enough pages, the title pieces and element labels
 * found on at least SHARED_ELEMENT_SHARE of its pages.
 */
export function siteFurniture(pages: CrawledPage[]): Map<string, SiteFurniture> {
    const bySite = new Map<string, CrawledPage[]>();
    for (const page of pages) {
        const site = siteOf(page.url);
        bySite.set(site, [...(bySite.get(site) ?? []), page]);
    }

    const furniture = new Map<string, SiteFurniture>();
    for (const [site, sitePages] of bySite) {
        if (sitePages.length < MIN_PAGES_FOR_SHARED) continue;
        const min = sitePages.length * SHARED_ELEMENT_SHARE;
        furniture.set(site, {
            titleParts: common(sitePages.map((p) => titleParts(p.title).map((t) => t.toLowerCase())), min),
            elementLabels: common(sitePages.map((p) => (p.highIntentElements ?? []).map(elementLabel)), min),
        });
    }
    return furniture;
}

/** Values found in at least `min` of the lists. */
function common(lists: string[][], min: number): Set<string> {
    const counts = new Map<string, number>();
    for (const list of lists) {
        for (const value of new Set(list)) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return new Set([...counts].filter(([, n]) => n >= min).map(([value]) => value));
}

/** "Login | Demo Web Shop" → ["Login", "Demo Web Shop"]. */
function titleParts(title: string | undefined): string[] {
    return (title ?? '')
        .split(/\s+[|\-–—:·]\s+|\.\s+/)
        .map((part) => part.trim())
        .filter(Boolean);
}

function elementLabel(el: HighIntentElement): string {
    const label = (el.text || el.ariaLabel || el.attributes?.placeholder || el.attributes?.name || '')
        .trim()
        .split(/\s+/)
        .slice(0, MAX_LABEL_WORDS)
        .join(' ');
    const type = el.tag === 'input' && el.attributes?.type ? `${el.attributes.type} field` : '';
    return [type, label].filter(Boolean).join(' ');
}

function siteOf(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return '';
    }
}

function urlPathWords(url: string): string {
    try {
        return new URL(url).pathname
            .split(/[/\-_.]+/)
            .filter((w) => w && !/^\d+$/.test(w))
            .join(' ')
            .toLowerCase();
    } catch {
        return '';
    }
}

function softmax(scores: Record<PageRole, number>, temperature: number): Record<PageRole, number> {
    const t = temperature > 0 ? temperature : DEFAULT_TEMPERATURE;
    const max = Math.max(...ROLES.map((r) => scores[r]));
    const exps = ROLES.map((r) => Math.exp((scores[r] - max) / t));
    const total = exps.reduce((a, b) => a + b, 0);
    return Object.fromEntries(ROLES.map((r, i) => [r, exps[i] / total])) as Record<PageRole, number>;
}
