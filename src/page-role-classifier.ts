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

import type { CrawledPage } from './types.js';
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
    const pageTexts = pages.map(describePage);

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
 * so a password field is visible even without a label).
 */
export function describePage(page: CrawledPage): string {
    const parts: string[] = [];
    if (page.title?.trim()) parts.push(page.title.trim());

    const pathWords = urlPathWords(page.url);
    if (pathWords) parts.push(`page: ${pathWords}`);

    const elements = [...(page.highIntentElements ?? [])]
        .sort((a, b) => (b.intentScore ?? 0) - (a.intentScore ?? 0))
        .slice(0, MAX_ELEMENT_TEXTS);
    const elementTexts = elements
        .map((el) => {
            const label = (el.text || el.ariaLabel || el.attributes?.placeholder || el.attributes?.name || '')
                .trim()
                .split(/\s+/)
                .slice(0, MAX_LABEL_WORDS)
                .join(' ');
            const type = el.tag === 'input' && el.attributes?.type ? `${el.attributes.type} field` : '';
            return [type, label].filter(Boolean).join(' ');
        })
        .filter(Boolean);
    if (elementTexts.length > 0) parts.push(elementTexts.join(', '));

    return parts.join('. ');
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
