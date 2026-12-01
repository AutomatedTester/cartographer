import { SiteCrawler } from './crawler.js';
import { SessionManager } from './session-manager.js';
import { LoginHandler } from './login-handler.js';
import { WorkflowDetector } from './workflow-detector.js';
import { JourneyInferenceEngine } from './journey-inference-engine.js';
import type { TextEmbedder } from './page-role-classifier.js';
import {
    MultiPageCrawlConfig,
    MultiPageCrawlResult,
    CrawledPage,
    CrawlError,
} from './types.js';
import { WebDriver, By, WebElement } from 'selenium-webdriver';

/** How long to wait after clicking a button for it to navigate or open a form. */
const CLICK_SETTLE_MS = 5000;

/**
 * Runs in the page after a click. Resolves with "navigated" when the URL
 * changes (including a single-page app's pushState), "login" when a sign-in
 * form appears, or "none" when neither happens in time. Checks every 100 ms
 * inside the page, so the crawler makes one WebDriver call for the whole wait.
 */
const WAIT_AFTER_CLICK_SCRIPT = `
    const done = arguments[arguments.length - 1];
    const before = arguments[0];
    const timeoutMs = arguments[1];
    const started = Date.now();
    const check = () => {
        if (location.href !== before) return done({ kind: 'navigated', url: location.href });
        const password = document.querySelector('input[type="password"]');
        const user = document.querySelector('input[type="email"], input[type="text"][autocomplete*="user"], input[name="username"]');
        if (password && user) return done({ kind: 'login', url: location.href });
        if (Date.now() - started >= timeoutMs) return done({ kind: 'none', url: location.href });
        setTimeout(check, 100);
    };
    check();
`;

/**
 * Words that mark a link or button as an action rather than a page to look at.
 * Exploring a site must not change it: a crawl with credentials must not sign
 * itself out, and no crawl may delete, buy, unsubscribe or submit anything.
 *
 * Matching is case-insensitive and on whole words, after splitting camelCase
 * and treating any punctuation as a space, so "logout", "/log-out",
 * "users/sign_out" and "signOut" all match, while "deleted-scenes" does not
 * match "delete".
 *
 * - `always`: never followed as a link, never clicked as a button. Checked
 *   against a link's URL path and query and against an element's visible text,
 *   aria-label and id.
 * - `clickOnly`: never clicked, but a link to such a page is still followed.
 *   Loading "/checkout" with a GET shows the cart and buys nothing; clicking a
 *   "Checkout" or "Confirm" button is the step that commits to something.
 */
export const CRAWL_DENY_LIST: { readonly always: readonly string[]; readonly clickOnly: readonly string[] } = {
    always: [
        'logout', 'log out', 'logoff', 'log off',
        'signout', 'sign out', 'signoff', 'sign off',
        'delete', 'remove', 'destroy', 'unsubscribe', 'deactivate',
        'cancel account', 'close account', 'delete account', 'cancel subscription',
        'purchase', 'buy now', 'place order', 'pay now', 'submit order', 'complete order',
    ],
    clickOnly: [
        'checkout', 'check out', 'confirm', 'pay', 'buy',
    ],
};

/** Lower-case words separated by single spaces, camelCase split apart. */
function normaliseForDenyList(value: string): string {
    return value
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

/**
 * The deny-list phrase that rules out following (`follow`) or clicking
 * (`click`) something described by `descriptions` (URL path, visible text,
 * aria-label, id), or null when it is safe.
 */
export function deniedReason(
    descriptions: ReadonlyArray<string | undefined | null>,
    mode: 'follow' | 'click'
): string | null {
    const phrases = mode === 'click'
        ? [...CRAWL_DENY_LIST.always, ...CRAWL_DENY_LIST.clickOnly]
        : CRAWL_DENY_LIST.always;
    for (const description of descriptions) {
        if (!description) continue;
        const words = ` ${normaliseForDenyList(description)} `;
        for (const phrase of phrases) {
            if (words.includes(` ${phrase} `)) return phrase;
        }
    }
    return null;
}

/** The path and query of a URL, which is what says what loading it does. */
function pathAndQuery(url: string): string {
    try {
        const parsed = new URL(url);
        return `${parsed.pathname}${parsed.search}`;
    } catch {
        return url;
    }
}

/**
 * A CSS string literal for `value`. Button identifiers come from the page, so
 * a quote or backslash in one must not end the string and change the selector.
 */
export function cssString(value: string): string {
    return `"${value.replace(/[\\"]/g, '\\$&').replace(/[\n\r\f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}"`;
}

/**
 * An XPath 1.0 string literal for `value`. XPath has no escapes, so a value
 * holding both quote kinds is built with concat().
 */
export function xpathString(value: string): string {
    if (!value.includes("'")) return `'${value}'`;
    if (!value.includes('"')) return `"${value}"`;
    return `concat(${value.split("'").map((part) => `'${part}'`).join(`, "'", `)})`;
}

/** A URL's host, lower-cased and without a leading "www.", or null if it is not http(s). */
function siteHost(url: string): string | null {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        return parsed.hostname.toLowerCase().replace(/^www\./, '');
    } catch {
        return null;
    }
}

/**
 * Whether `url` is on the site a crawl started from: the start URL's host or
 * one of its subdomains, or one of `allowedHosts` or their subdomains. "www."
 * is ignored, so example.com and www.example.com are the same site.
 *
 * A crawl must stay on the site it was pointed at. Following links off it
 * would load sites nobody authorised, and with credentials it would type them
 * into whatever login form those sites show, such as a "Sign in with ..."
 * page or a look-alike planted by a hostile link.
 */
export function isOnSite(url: string, startUrl: string, allowedHosts: readonly string[] = []): boolean {
    const host = siteHost(url);
    if (!host) return false;
    // An allowed host may be given bare ("auth.example.com") or as a URL.
    const sites = [startUrl, ...allowedHosts.map((h) => (h.includes('://') ? h : `https://${h.trim()}`))]
        .map(siteHost)
        .filter((s): s is string => !!s);
    return sites.some((site) => host === site || host.endsWith(`.${site}`));
}

/**
 * MultiPageCrawler extends SiteCrawler to handle multi-page crawling,
 * state management, and workflow detection.
 */
export class MultiPageCrawler {
    private baseCrawler: SiteCrawler;
    private sessionManager: SessionManager;
    private config: MultiPageCrawlConfig;
    private crawlErrors: CrawlError[] = [];
    /** Pending button-click targets keyed by page URL, kept off the CrawledPage data type. */
    private pendingButtonClicks = new Map<string, string[]>();

    /** Embeds page text for ML-based workflow detection, if a model is available. */
    private readonly embed?: TextEmbedder;

    constructor(config: MultiPageCrawlConfig, options: { embed?: TextEmbedder } = {}) {
        this.embed = options.embed;
        // Normalize URL by adding https:// if no protocol provided
        const normalizedStartUrl = this.normalizeUrl(config.startUrl);

        this.config = {
            maxPages: 10,
            maxDepth: 3,
            pageLoadTimeout: 30000,
            intentThreshold: 25,
            detectWorkflows: true,
            workflowStrategy: 'both',
            ...config,
            startUrl: normalizedStartUrl,
        };
        this.baseCrawler = new SiteCrawler();
        this.sessionManager = new SessionManager(normalizedStartUrl, this.config);

        // Initialize session state with credentials if provided
        if (this.config.credentials?.username && this.config.credentials?.password) {
            this.sessionManager.updateState('username', this.config.credentials.username);
            this.sessionManager.updateState('password', this.config.credentials.password);
            console.error('[multi-page-crawler] Credentials loaded into session state');
        }
    }

    /**
     * Normalize URLs by adding https:// if missing protocol
     */
    private normalizeUrl(url: string): string {
        if (!url) return url;
        if (url.startsWith('http://') || url.startsWith('https://')) {
            return url;
        }
        // Add https:// for URLs without protocol
        return `https://${url}`;
    }

    /**
     * Execute multi-page crawl
     */
    async crawl(): Promise<MultiPageCrawlResult> {
        try {
            this.crawlErrors = [];
            console.error('[multi-page-crawler] Initializing browser...');
            await this.baseCrawler.init();
            console.error('[multi-page-crawler] Browser initialized, starting crawl...');
            const startTime = Date.now();
            let cacheHits = 0;
            let cacheMisses = 0;

            // BFS: queue of { url, depth }
            const queue: Array<{ url: string; depth: number }> = [
                { url: this.config.startUrl!, depth: 0 },
            ];
            // Every URL ever queued. A link that appears on every page (a
            // footer link, say) is queued once, not once per page.
            const queued = new Set<string>([this.config.startUrl!]);
            console.error(`[multi-page-crawler] Starting with URL: ${this.config.startUrl}`);

            // Stored for the performance summary; actual crawling is serialised
            // because a single WebDriver session can only load one page at a time.
            const concurrencyLimit = this.config.concurrencyLimit ?? 3;
            while (queue.length > 0) {
                console.error(`[multi-page-crawler] Queue length: ${queue.length}`);
                // Check page limit
                if (this.sessionManager.getSession().pages.length >= this.config.maxPages!) {
                    console.error(`[multi-page-crawler] Reached max pages limit (${this.config.maxPages!})`);
                    break;
                }

                // Dequeue one item at a time — a single WebDriver session can
                // only be on one page at a time, so concurrent driver.get() calls
                // on the shared baseCrawler would clobber each other.
                // concurrencyLimit is respected for future pool-based expansion.
                const { url, depth } = queue.shift()!;
                console.error(`[multi-page-crawler] Crawling ${url} at depth ${depth}`);

                const result = await this.crawlSinglePage(url, depth).catch((error) => {
                    console.error(`[multi-page-crawler] Error crawling ${url}:`, error);
                    return null;
                });

                if (result) {
                    const { url: crawledUrl, nextUrls } = result;
                    this.sessionManager.recordNavigation(crawledUrl, nextUrls);

                    for (const nextUrl of nextUrls) {
                        if (!queued.has(nextUrl) && !this.sessionManager.isVisited(nextUrl) && depth + 1 <= this.config.maxDepth!) {
                            queued.add(nextUrl);
                            queue.push({ url: nextUrl, depth: depth + 1 });
                        }
                    }
                }
            }

            const session = await this.sessionManager.finalize({ embed: this.embed });
            session.metadata.failedPages = this.crawlErrors.length;

            // The credentials were only needed to sign in during the crawl. The
            // session is returned to MCP clients and kept for later lookups, so
            // the password must not travel with it.
            delete session.sessionState.username;
            delete session.sessionState.password;
            const totalTime = Date.now() - startTime;

            // Infer user journeys from heuristic analysis
            const inferredJourneys = JourneyInferenceEngine.inferJourneys(session);
            session.inferredJourneys = inferredJourneys;

            // Calculate estimated user journeys (formal detected + high-confidence inferred)
            const detectedJourneyCount = session.workflows.filter((w) => w.confidence > 0.75).length;
            const inferredJourneyCount = inferredJourneys.filter((j) => j.confidence > 0.7).length;

            return {
                session,
                detectedWorkflows: session.workflows,
                inferredJourneys,
                crawlErrors: [...this.crawlErrors],
                summary: {
                    pagesVisited: session.pages.length,
                    failedPages: this.crawlErrors.length,
                    totalElements: session.pages.reduce((acc, p) => acc + (p && p.highIntentElements ? p.highIntentElements.length : 0), 0),
                    highIntentElements: session.metadata.totalHighIntentElements,
                    workflowsDetected: session.workflows.length,
                    estimatedUserJourneys: detectedJourneyCount + inferredJourneyCount,
                },
                performance: {
                    totalTime,
                    concurrency: concurrencyLimit,
                    cacheHits,
                    cacheMisses,
                    avgTimePerPage: session.pages.length > 0 ? Math.round(totalTime / session.pages.length) : 0,
                },
            };
        } finally {
            await this.baseCrawler.close();
        }
    }

    /**
     * Crawl a single page and extract navigation targets
     */
    private async crawlSinglePage(
        url: string,
        depth: number
    ): Promise<{ url: string; nextUrls: string[] } | null> {
        // Check depth limit
        if (depth > this.config.maxDepth!) {
            console.error(
                `[multi-page-crawler] Skipping ${url} (depth ${depth} > max ${this.config.maxDepth!})`
            );
            return null;
        }

        // Already visited check
        if (this.sessionManager.isVisited(url)) {
            console.error(`[multi-page-crawler] Already visited ${url}`);
            return null;
        }

        // Deny-list: never load a URL that acts (log out, delete, buy), and
        // never leave the site. The start URL is exempt: the caller asked for
        // it by name.
        if (depth > 0) {
            if (!this.onSite(url)) {
                console.error(`[multi-page-crawler] Skipping ${url} (not on the start URL's site)`);
                return null;
            }
            const reason = deniedReason([pathAndQuery(url)], 'follow');
            if (reason) {
                console.error(`[multi-page-crawler] Skipping ${url} (deny-list: "${reason}")`);
                return null;
            }
        }

        // URL pattern matching
        if (!this.matchesUrlPatterns(url)) {
            console.error(`[multi-page-crawler] Skipping ${url} (does not match URL patterns)`);
            return null;
        }

        // Mark the URL as tried before loading it, so a page that fails (a
        // timeout, an analysis error) is not retried from every page that
        // links to it.
        this.sessionManager.markAsVisited(url);

        try {
            console.error(`[multi-page-crawler] Crawling ${url} (depth ${depth})`);

            // Crawl the page
            const result = await this.baseCrawler.crawlAndAnalyze(
                url,
                this.config.intentThreshold,
                {
                    scriptTimeoutMs: this.config.scriptTimeoutMs,
                    pageLoadTimeoutMs: this.config.pageLoadTimeout,
                    analyzerTimeoutMs: this.config.analysisTimeoutMs,
                    analyzerInitTimeoutMs: this.config.modelLoadTimeoutMs,
                }
            );

            if (result.error) {
                throw new Error(`analysis_error: ${result.error}`);
            }

            console.error(`[multi-page-crawler] Page analyzed, got ${result?.highIntentElements?.length || 0} high-intent elements`);

            const page: CrawledPage = {
                url,
                title: result?.title || 'Untitled',
                timestamp: Date.now(),
                highIntentElements: result?.highIntentElements || [],
                generatedTestCases: result?.generatedTestCases || [],
                consoleLogs: result?.consoleLogs || [],
            };

            this.sessionManager.addPage(page);
            console.error(`[multi-page-crawler] Added page to session, total pages: ${this.sessionManager.getSession().pages.length}`);

            // Handle login form if auto-login is enabled and credentials are available
            const enableAutoLogin = this.config.enableAutoLogin !== false; // default true
            if (enableAutoLogin) {
                await this.handleLoginFormIfPresent(page);
            }

            // Extract navigation targets
            const nextUrls = this.extractNavigationTargets(page, url);
            console.error(
                `[multi-page-crawler] Navigation targets extracted from ${url}: ${nextUrls.length} URLs found`
            );
            if (nextUrls.length > 0) {
                console.error(
                    `[multi-page-crawler] Navigation URLs:`,
                    nextUrls.slice(0, 5).map((u) => u.substring(0, 80))
                );
            }

            // Handle button clicks to discover additional navigation targets
            const buttonClickedUrls = await this.handlePendingButtonClicks(page, url);
            if (buttonClickedUrls.length > 0) {
                console.error(
                    `[multi-page-crawler] Discovered ${buttonClickedUrls.length} URLs from button clicks`
                );
                nextUrls.push(...buttonClickedUrls);
            }

            return { url, nextUrls };
        } catch (error) {
            console.error(`[multi-page-crawler] Error crawling ${url}:`, error);
            if (error instanceof Error) {
                console.error(`[multi-page-crawler] Error stack:`, error.stack);
            }
            this.crawlErrors.push({
                url,
                depth,
                phase: this.inferFailurePhase(error),
                message: error instanceof Error ? error.message : String(error),
                timestamp: Date.now(),
            });
            return null;
        }
    }

    private inferFailurePhase(error: unknown): CrawlError['phase'] {
        const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
        // SiteCrawler's load-failure message, whatever net error it names.
        if (msg.startsWith('chrome could not load')) {
            return 'navigate';
        }
        if (msg.includes('timeout') || msg.includes('script')) {
            return 'analyze';
        }
        if (msg.includes('navigate') || msg.includes('page load')) {
            return 'navigate';
        }
        if (msg.includes('extract')) {
            return 'extract';
        }
        return 'unknown';
    }

    /**
     * Handle login form if present on the current page
     */
    private async handleLoginFormIfPresent(page: CrawledPage): Promise<void> {
        // Safety check
        if (!page || !page.url) {
            console.error('[multi-page-crawler] Page object is invalid, skipping login handling');
            return;
        }

        // Check if credentials are available
        const sessionState = this.sessionManager.getState();
        const username = sessionState.username;
        const password = sessionState.password;

        // If no credentials, skip login handling
        if (!username || !password) {
            return;
        }

        // Check if this is a login form page (via HighIntentElements)
        const loginCheck = WorkflowDetector.isLoginFormPage(page);

        // Also check for login form inputs in the DOM (for modals/overlays)
        const driver = this.baseCrawler.getDriver();
        let hasLoginFormInDOM = false;

        if (driver) {
            try {
                const passwordInputs = await driver.findElements(By.css('input[type="password"]'));
                const usernameInputs = await driver.findElements(By.css('input[type="email"], input[type="text"][autocomplete*="user"], input[name="username"], input[aria-label*="username" i]'));

                const passwordCount = passwordInputs ? (Array.isArray(passwordInputs) ? passwordInputs.length : 0) : 0;
                const usernameCount = usernameInputs ? (Array.isArray(usernameInputs) ? usernameInputs.length : 0) : 0;

                if (passwordCount > 0 && usernameCount > 0) {
                    hasLoginFormInDOM = true;
                }
            } catch (e) {
                // Continue if error
            }
        }

        // Determine if we should handle login
        const shouldHandleLogin = loginCheck.isLoginPage || hasLoginFormInDOM;

        if (!shouldHandleLogin) {
            return;
        }

        // Only ever type the credentials into a form on the crawled site. The
        // page may have redirected elsewhere, so ask where the browser is.
        if (!driver || !(await this.browserIsOnSite(driver, page.url))) {
            return;
        }

        try {
            // Get WebDriver instance from crawler
            const driver = this.baseCrawler.getDriver();
            if (!driver) {
                return;
            }

            // Create LoginHandler and perform login
            const loginHandler = new LoginHandler(driver);
            const result = await loginHandler.performLogin(username, password, page.url, {
                maxWaitTime: this.config.pageLoadTimeout || 30000,
                verbose: false,
            });

            if (result.success) {
                // Update session state to mark login as successful
                this.sessionManager.updateState('lastLoginSuccess', Date.now());
            } else {
                // Update session state to mark login as failed
                this.sessionManager.updateState('lastLoginFailure', {
                    timestamp: Date.now(),
                    reason: result.reason,
                    url: result.currentUrl,
                });
            }
        } catch (error) {
            console.error('[multi-page-crawler] Error during login handling:', error);
            this.sessionManager.updateState('lastLoginError', {
                timestamp: Date.now(),
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    /**
     * Extract navigation targets from page elements
     */
    private extractNavigationTargets(page: CrawledPage, pageUrl: string): string[] {
        const targets = new Set<string>();
        const buttonUrls: string[] = [];

        // Primary: Extract from high-intent navigating elements
        console.error(`[multi-page-crawler] Checking ${page.highIntentElements.length} high-intent elements for navigation`);
        for (const el of page.highIntentElements) {
            if (el.navigates && el.navigationTarget) {
                const target = this.resolveUrl(el.navigationTarget, pageUrl);
                if (!this.onSite(target)) {
                    console.error(`[multi-page-crawler]     Skipping link to ${target} (not on the start URL's site)`);
                    continue;
                }
                const reason = deniedReason([pathAndQuery(target), el.text, el.ariaLabel, el.id], 'follow');
                if (reason) {
                    console.error(`[multi-page-crawler]     Skipping link to ${target} (deny-list: "${reason}")`);
                    continue;
                }
                targets.add(target);
            } else if (el.navigates && !el.navigationTarget && el.tag === 'button') {
                const reason = deniedReason([el.text, el.ariaLabel, el.id], 'click');
                if (reason) {
                    console.error(`[multi-page-crawler]     Not clicking button "${el.text || el.ariaLabel || el.id}" (deny-list: "${reason}")`);
                    continue;
                }
                // Button marked as navigating but no explicit target - will be handled via allNavigationLinks
                const btnIdentifier = el.id || el.ariaLabel || el.text || `${el.tag}-${el.classes?.join('-')}`;
                buttonUrls.push(`__button__:${btnIdentifier}`);
                console.error(`[multi-page-crawler]   ? Button needs click handling: "${el.text}"`);
            }
        }

        // Fallback: If no navigation targets found in analyzed elements,
        // use pre-extracted allNavigationLinks from analyzer
        if (targets.size === 0) {
            // Note: allNavigationLinks are already absolute URLs from the browser
            if (Array.isArray((page as any).allNavigationLinks)) {
                console.error(`[multi-page-crawler] No navigating elements found, checking allNavigationLinks: ${(page as any).allNavigationLinks.length} links`);
                for (const link of (page as any).allNavigationLinks) {
                    if (link && typeof link === 'string') {
                        // Handle button click URLs separately
                        if (link.startsWith('__button__:')) {
                            buttonUrls.push(link);
                        } else if (!link.startsWith('#')) {
                            if (!this.onSite(link)) continue;
                            const reason = deniedReason([pathAndQuery(link)], 'follow');
                            if (reason) {
                                console.error(`[multi-page-crawler]     Skipping link to ${link} (deny-list: "${reason}")`);
                                continue;
                            }
                            targets.add(link);
                        }
                    }
                }
            } else {
                console.error(`[multi-page-crawler] No allNavigationLinks available`);
            }
        }

        // Convert to array for return
        const result = Array.from(targets);

        if (buttonUrls.length > 0) {
            this.pendingButtonClicks.set(page.url, buttonUrls);
            console.error(`[multi-page-crawler] Found ${buttonUrls.length} buttons to click for navigation`);
        }

        return result;
    }

    /**
     * Handle button clicks to discover navigation targets
     * For buttons that don't have explicit href/action targets,
     * click them and capture where they navigate
     */
    private async handlePendingButtonClicks(page: CrawledPage, pageUrl: string): Promise<string[]> {
        const discoveredUrls: string[] = [];
        const pendingClicks = this.pendingButtonClicks.get(page.url);

        if (!pendingClicks || pendingClicks.length === 0) {
            return discoveredUrls;
        }

        const driver = this.baseCrawler.getDriver();
        if (!driver) {
            console.error('[multi-page-crawler] WebDriver not available for button clicks');
            return discoveredUrls;
        }

        for (let i = 0; i < pendingClicks.length; i++) {
            const buttonUrl = pendingClicks[i];
            try {
                const buttonId = buttonUrl.replace('__button__:', '');
                const idReason = deniedReason([buttonId], 'click');
                if (idReason) {
                    console.error(`[multi-page-crawler] Not clicking button "${buttonId}" (deny-list: "${idReason}")`);
                    continue;
                }
                console.error(`[multi-page-crawler] Attempting to click button: "${buttonId}"`);

                // Read the URL before clicking, so a navigation that lands
                // quickly is still seen as a change.
                const beforeUrl = await driver.getCurrentUrl().catch(() => page.url);

                let clicked = false;

                // Try to find the button using multiple strategies
                try {
                    // Strategy 1: By ID
                    const element = await driver.findElement(By.id(buttonId)).catch(() => null) as any;
                    if (element && !(await this.isDeniedElement(element))) {
                        console.error(`[multi-page-crawler]   Found button by ID: ${buttonId}`);
                        await driver.actions({ async: true }).move({ origin: element }).perform();
                        await element.click();
                        clicked = true;
                    }
                } catch (e) {
                    // Continue to next strategy
                }

                if (!clicked) {
                    try {
                        // Strategy 2: By aria-label
                        const element = await driver.findElement(By.css(`[aria-label=${cssString(buttonId)}]`)).catch(() => null) as any;
                        if (element && !(await this.isDeniedElement(element))) {
                            console.error(`[multi-page-crawler]   Found button by aria-label`);
                            await driver.actions({ async: true }).move({ origin: element }).perform();
                            await element.click();
                            clicked = true;
                        }
                    } catch (e) {
                        // Continue to next strategy
                    }
                }

                if (!clicked) {
                    try {
                        // Strategy 3: Find by text content using XPath
                        const element = await driver.findElement(
                            By.xpath(`//button[contains(translate(., 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), ${xpathString(buttonId.toLowerCase())})] | //*[@role="button"][contains(translate(., 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), ${xpathString(buttonId.toLowerCase())})]`)
                        ).catch(() => null) as any;
                        if (element && !(await this.isDeniedElement(element))) {
                            console.error(`[multi-page-crawler]   Found button by text`);
                            await driver.actions({ async: true }).move({ origin: element }).perform();
                            await element.click();
                            clicked = true;
                        }
                    } catch (e) {
                        // Continue to fallback
                    }
                }

                if (!clicked) {
                    // Fallback: locate the button via JavaScript then click it
                    // using the WebDriver actions API so that a genuine pointer
                    // event is produced instead of a synthetic JS click().
                    try {
                        const searchTerm = buttonId.toLowerCase();
                        const element = await driver.executeScript<WebElement | null>(`
                            const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));
                            const searchTerm = arguments[0];
                            const denied = arguments[1];
                            const words = (v) => ' ' + String(v || '')
                                .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
                                .toLowerCase()
                                .replace(/[^a-z0-9]+/g, ' ')
                                .trim() + ' ';
                            const isDenied = (b) => [b.textContent, b.getAttribute('aria-label'), b.id]
                                .some((v) => denied.some((p) => words(v).includes(' ' + p + ' ')));
                            const btn = buttons.find(b =>
                                !isDenied(b) && (
                                b.textContent?.toLowerCase().includes(searchTerm) ||
                                b.getAttribute('aria-label')?.toLowerCase().includes(searchTerm) ||
                                b.id?.toLowerCase().includes(searchTerm))
                            );
                            if (btn) {
                                btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
                            }
                            return btn || null;
                        `, searchTerm, [...CRAWL_DENY_LIST.always, ...CRAWL_DENY_LIST.clickOnly]);
                        if (element) {
                            await driver.actions({ async: true }).click(element as WebElement).perform();
                            clicked = true;
                            console.error(`[multi-page-crawler]   Clicked button via WebDriver actions`);
                        }
                    } catch (e) {
                        console.error(`[multi-page-crawler]   ✗ Could not find or click button`);
                    }
                }

                if (clicked) {
                    console.error(`[multi-page-crawler]   ✅ Button clicked, waiting for navigation or modal...`);
                    const outcome = await this.waitAfterClick(driver, beforeUrl);

                    if (outcome.kind === 'login') {
                        console.error(`[multi-page-crawler]   🔐 Login form detected after button click!`);
                        const authenticatedUrl = await this.loginAfterClick(driver, outcome.url);
                        if (authenticatedUrl && authenticatedUrl !== beforeUrl) {
                            console.error(`[multi-page-crawler]   ➕ Adding authenticated page to crawl queue: ${authenticatedUrl}`);
                            discoveredUrls.push(authenticatedUrl);
                        }
                    } else if (outcome.kind === 'navigated') {
                        console.error(`[multi-page-crawler]   ✅ Navigation detected: ${outcome.url}`);
                        discoveredUrls.push(outcome.url);
                    } else {
                        console.error(`[multi-page-crawler]   ? No navigation detected after click`);
                    }

                    // The next button is on this page, not on wherever the
                    // click led. Go back before trying it.
                    if (outcome.kind !== 'none' && i < pendingClicks.length - 1) {
                        await this.returnTo(driver, beforeUrl);
                    }
                }
            } catch (error) {
                console.error(`[multi-page-crawler] Error clicking button "${buttonUrl}":`, error instanceof Error ? error.message : error);
            }
        }

        return discoveredUrls;
    }

    /**
     * Wait for a click to lead somewhere: a new URL, or a sign-in form that
     * opened in place. The wait runs inside the page, so it costs one
     * WebDriver round trip rather than one per poll. A full navigation unloads
     * the page and ends the script with an error; the URL is then read from
     * the driver instead.
     */
    private async waitAfterClick(
        driver: WebDriver,
        beforeUrl: string,
        timeoutMs: number = CLICK_SETTLE_MS
    ): Promise<{ kind: 'navigated' | 'login' | 'none'; url: string }> {
        try {
            const outcome = await driver.executeAsyncScript<{ kind: 'navigated' | 'login' | 'none'; url: string }>(
                WAIT_AFTER_CLICK_SCRIPT,
                beforeUrl,
                timeoutMs
            );
            if (outcome && typeof outcome.kind === 'string' && typeof outcome.url === 'string') {
                return outcome;
            }
        } catch {
            // The page unloaded (a navigation) or the script could not run.
        }
        // Give a navigation in flight a moment to commit before deciding.
        for (let attempt = 0; attempt < 10; attempt++) {
            const url = await driver.getCurrentUrl().catch(() => beforeUrl);
            if (url !== beforeUrl) return { kind: 'navigated', url };
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return { kind: 'none', url: beforeUrl };
    }

    /**
     * Sign in with the session's credentials on a form a click opened.
     * Returns the URL the sign-in landed on, or null if it did not succeed.
     */
    private async loginAfterClick(driver: WebDriver, url: string): Promise<string | null> {
        const { username, password } = this.sessionManager.getState();
        if (!username || !password) return null;
        if (!(await this.browserIsOnSite(driver, url))) return null;
        try {
            const result = await new LoginHandler(driver).performLogin(username, password, url);
            console.error(`[multi-page-crawler]   🔐 Login result: success=${result.success}, reason=${result.reason}`);
            if (!result.success) {
                console.error(`[multi-page-crawler] ❌ Login failed: ${result.reason}`);
                return null;
            }
            this.sessionManager.updateState('lastLoginSuccess', Date.now());
            console.error(`[multi-page-crawler] ✅ Login successful!`);
            return result.currentUrl || null;
        } catch (loginError) {
            console.error(`[multi-page-crawler] ❌ Error during login:`, loginError instanceof Error ? loginError.message : loginError);
            return null;
        }
    }

    /** Load `url` again if the browser has left it. Failures are logged, not thrown. */
    private async returnTo(driver: WebDriver, url: string): Promise<void> {
        try {
            if ((await driver.getCurrentUrl()) === url) return;
            await driver.get(url);
        } catch (error) {
            console.error(`[multi-page-crawler]   Could not return to ${url}:`, error instanceof Error ? error.message : error);
        }
    }

    /**
     * Whether a located element turns out to be on the deny-list. The click
     * strategies match loosely (an id, or text that merely contains the
     * identifier), so "Account" could land on "Delete account". An element
     * whose description cannot be read is judged by the identifier, which has
     * already been checked.
     */
    private async isDeniedElement(element: any): Promise<boolean> {
        const descriptions: string[] = [];
        try {
            if (typeof element.getText === 'function') descriptions.push(await element.getText());
            if (typeof element.getAttribute === 'function') {
                descriptions.push(await element.getAttribute('aria-label'));
                descriptions.push(await element.getAttribute('id'));
                descriptions.push(await element.getAttribute('value'));
            }
        } catch {
            // Unreadable: fall back to the identifier check already made.
        }
        const reason = deniedReason(descriptions, 'click');
        if (reason) {
            console.error(`[multi-page-crawler]   Not clicking located element (deny-list: "${reason}")`);
            return true;
        }
        return false;
    }

    /** Whether a URL is on the site this crawl started from (see {@link isOnSite}). */
    private onSite(url: string): boolean {
        return isOnSite(url, this.config.startUrl!, this.config.allowedHosts);
    }

    /**
     * Whether the browser is on the crawled site right now, before credentials
     * are typed. A URL that cannot be read counts as off the site.
     */
    private async browserIsOnSite(driver: WebDriver, fallbackUrl: string): Promise<boolean> {
        let current: string;
        try {
            current = (await driver.getCurrentUrl()) || fallbackUrl;
        } catch {
            current = '';
        }
        if (this.onSite(current)) return true;
        console.error(
            `[multi-page-crawler] Not signing in at ${current || 'an unknown URL'}: it is not on the start URL's site. ` +
            `Add its host to allowedHosts if it is the site's own sign-in page.`
        );
        return false;
    }

    /**
     * Resolve relative URLs to absolute
     */
    private resolveUrl(target: string, baseUrl: string): string {
        try {
            // If already absolute, return as-is
            if (target.startsWith('http://') || target.startsWith('https://')) {
                return target;
            }

            // Parse base URL
            const base = new URL(baseUrl);

            // Handle root-relative URLs
            if (target.startsWith('/')) {
                return `${base.protocol}//${base.host}${target}`;
            }

            // Handle relative URLs the way a browser does: against the page's
            // own URL, so "b.html" on /demo/index.html is /demo/b.html.
            const resolved = new URL(target, baseUrl).href;

            // Remove fragments and normalize
            return resolved.split('#')[0];
        } catch (error) {
            console.error(`[multi-page-crawler] Error resolving URL: ${target}`, error);
            return target;
        }
    }

    /**
     * Check if URL matches include/exclude patterns
     */
    private matchesUrlPatterns(url: string): boolean {
        const patterns = this.config.urlPatterns;
        if (!patterns) return true;

        // Check exclude patterns
        if (patterns.exclude) {
            for (const pattern of patterns.exclude) {
                try {
                    if (new RegExp(pattern).test(url)) {
                        return false; // URL matches exclude pattern
                    }
                } catch (e) {
                    console.warn(`[multi-page-crawler] Invalid exclude pattern: ${pattern}`);
                }
            }
        }

        // Check include patterns
        if (patterns.include && patterns.include.length > 0) {
            for (const pattern of patterns.include) {
                try {
                    if (new RegExp(pattern).test(url)) {
                        return true; // URL matches include pattern
                    }
                } catch (e) {
                    console.warn(`[multi-page-crawler] Invalid include pattern: ${pattern}`);
                }
            }
            return false; // URL doesn't match any include pattern
        }

        return true; // No include patterns, so accept
    }
}
