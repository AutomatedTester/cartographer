# Fine-tuning the locator model

`get_element_locator` ranks elements by how close their meaning is to your
description, using a small sentence-embedding model
(`Xenova/all-MiniLM-L6-v2`). This folder retrains that model on examples of
descriptions and the elements they mean, exports it in the format the server
loads, and measures whether it helped.

Training can run anywhere with Python (a laptop CPU takes about a minute for
the bundled data; a GPU is used if present). The result is a 23 MB folder you
store wherever suits you and point the server at.

## What it changes, measured

On the held-out set (20 descriptions of BenchmarkShop controls, none of them in
the training data), three training runs with different seeds:

| Matcher | Descriptive ids | Neutral ids (`el0`, `el1`, …) | Unrelated descriptions answered |
|---|---|---|---|
| Keyword only | 8/20 | 3/20 | 0/5 |
| Stock model | 14/20 | 12/20 | 0/5 |
| Fine-tuned | 17–18/20 | 14–15/20 | 0/5 |

It fixed "basket" vs "cart" style misses. It still confuses "sign up" with a
"Sign In" button and "complete purchase" with "Continue to Payment".

Those numbers predate the harvested pages now in `data/`. The held-out set
has since grown to 55 descriptions (35 of them on pages from
the-internet.herokuapp.com and quotes.toscrape.com) plus 20 unrelated ones,
and the training set to 308 descriptions on 25 pages. On that data, at the
threshold `evaluate.mjs` recommends for each model (so no unrelated
description gets a model answer), three seeds each:

| Matcher | Descriptive ids | Neutral ids |
|---|---|---|
| Keyword only | 22/55 | 16/55 |
| Stock model | 34/55 | 28/55 |
| Fine-tuned | 40/55 | 32–34/55 |

The fine-tuned model also scores unrelated descriptions lower than the stock
model does, so its threshold sits a little lower (0.45–0.46 against 0.50).

Treat these numbers as a smoke test, not a benchmark: both sets are small and
were written by the same person, so they share a style. Real descriptions from
your users, added to `data/`, are what make the model, and the score, worth
trusting. See [Growing the data](#growing-the-data).

## Pipeline

```
data/train.jsonl ──prepare.mjs──▶ out/queries.jsonl ──train.py──▶ out/model ──export.py──▶ out/locator-model
data/eval.jsonl  ─────────────────────────────────────────────────────────────── evaluate.mjs ◀──┘
```

| Step | What it does |
|---|---|
| `harvest.mjs` | Optional. Crawls real sites and drafts pages for the datasets: the elements the locator would rank there, with queries left for you to write. |
| `prepare.mjs` | Checks both datasets (unknown keys, look-alike elements, evaluation descriptions or sites leaking into training) and writes training rows. Element text comes from the server's own `describeElement`, so the model trains on exactly the strings it compares at run time. |
| `train.py` | Fine-tunes `sentence-transformers/all-MiniLM-L6-v2`. First the base model picks, for each description, the wrong elements on its page that it finds closest (the hard cases). Training then makes each description score its element above those, and above the rest of the batch. Each description counts once, however many elements its page has. |
| `export.py` | Writes ONNX in the layout Transformers.js loads, with an 8-bit copy. Fails if the export doesn't reproduce the PyTorch output, or if the 8-bit copy drifts from full precision. |
| `evaluate.mjs` | Compares keyword matching, the stock model and any models you name on the held-out set, through the same code the server uses, and recommends a similarity threshold. |

## Running it

```bash
# Once: Python dependencies (CPU-only PyTorch shown; drop --index-url for CUDA)
python -m venv .venv && . .venv/bin/activate
pip install torch --index-url https://download.pytorch.org/whl/cpu
pip install -r training/requirements.txt

npm run train:prepare                 # check data, write out/queries.jsonl
python training/train.py              # → training/out/model
python training/export.py             # → training/out/locator-model
npm run train:evaluate -- --model Xenova/all-MiniLM-L6-v2 --model training/out/locator-model
```

`train.py` takes `--epochs`, `--batch-size`, `--lr`, `--seed` and `--negatives`
(hard wrong elements kept per description, default 5). Outputs go to
`training/out/`, which git ignores.

If a Hugging Face download hangs behind a proxy, set `HF_HUB_DISABLE_XET=1`.
On Node's side, `NODE_USE_ENV_PROXY=1` makes it honour `HTTPS_PROXY`.

## Using the model

Cartographer's default locator model is one trained here:
[`TheAutomatedTester/locator-model`](https://huggingface.co/TheAutomatedTester/locator-model),
loaded at the revision `MATCHER_MODEL_REVISION` pins in
`src/semantic-matcher.ts`, with the threshold in
`MATCHER_MODEL_MIN_SIMILARITY`. To make a newly trained model the default:

1. Train, export and run `evaluate.mjs` as above.
2. Write a model card (`README.md` in the export folder) recording the data
   commit, settings and evaluation output, then upload the folder to the
   repository (`hf upload TheAutomatedTester/locator-model training/out/locator-model .`).
3. Set `MATCHER_MODEL_REVISION` to the commit the upload made, and
   `MATCHER_MODEL_MIN_SIMILARITY` to the threshold `evaluate.mjs` printed.
4. Run `npm run train:evaluate` with no `--model`: it scores the stock model
   and the pinned default, as the server loads it.

To use some other model instead, two settings on the MCP server:

| Variable | Value |
|---|---|
| `CARTOGRAPHER_LOCATOR_MODEL` | A local folder (the `export.py` output) or a Hugging Face model id |
| `CARTOGRAPHER_LOCATOR_MIN_SIMILARITY` | The threshold `evaluate.mjs` prints for that model |

The threshold matters because a fine-tuned model scores on its own scale. Below
it, a description that matches nothing on the page gets a confident answer
anyway. `evaluate.mjs` picks the lowest value that rejects every unrelated
description in the evaluation set, plus a margin.

For example, in a Claude Desktop config:

```json
{
  "mcpServers": {
    "cartographer": {
      "command": "node",
      "args": ["/path/to/build/index.js"],
      "env": {
        "CARTOGRAPHER_LOCATOR_MODEL": "/models/locator-model",
        "CARTOGRAPHER_LOCATOR_MIN_SIMILARITY": "0.16"
      }
    }
  }
}
```

A local folder is loaded only from disk; it never falls back to a Hub
repository of the same name.

## Storing the model

The model is a build output (23 MB for the 8-bit file the server loads,
90 MB with the full-precision copy), so keep it out of git. Options:

- **Hugging Face Hub (private repository)**: easiest to share. Upload the
  folder, then set `CARTOGRAPHER_LOCATOR_MODEL` to the repository id. For a private
  repository, also set `HF_TOKEN` on the server.

  ```bash
  hf upload your-org/cartographer-locator training/out/locator-model . --private
  # older huggingface_hub releases: huggingface-cli upload … (same arguments)
  ```

- **GitHub release asset or shared storage**: archive the folder, attach it to
  a release (or put it on a shared drive or bucket), and have machines unpack
  it to a local path that `CARTOGRAPHER_LOCATOR_MODEL` points at.

Record which data and seed produced each upload. The evaluation output is a
good thing to paste into the release notes.

## Growing the data

Both files are JSON Lines, one page per line:

```json
{"page": "auth-login",
 "elements": [{"key": "go", "tag": "button", "text": "Log in"},
              {"key": "join", "tag": "a", "text": "Sign up for free"}],
 "queries": [["sign in button", "go"], ["create new account", "join"]]}
```

- **Elements** use the fields the crawler records: `tag`, `text`, `ariaLabel`,
  `role`, `id`, and `attributes` (`type`, `placeholder`, `name`, `title`,
  `alt`). `key` only names the element for `queries`.
- **Queries** pair a description someone might give with the key of the element
  it means. Several phrasings per element help most: the words people really use.
- **Other elements on the page** are what the model learns to rank below the
  right one, so include the near misses that matter ("Log in" next to
  "Sign up"), not just the target.
- `eval.jsonl` pages can add `"unrelated": [...]`: descriptions that match
  nothing, used to set the threshold.

`prepare.mjs` refuses data that would mislead: two elements that look identical
to the model, a query pointing at an unknown key, a training description
that is also in the evaluation set, or a `site` that appears in both files. The unit tests run the same checks on the
bundled files.

The most valuable additions are real `get_element_locator` calls that went
wrong, with the element that was meant. Add them to `train.jsonl`, and keep a
separate set from other sites in `eval.jsonl` so the score stays honest.

### Harvesting pages from real sites

Writing elements by hand is the slow part, and hand-written pages are tidier
than real ones. `harvest.mjs` crawls a site with the server's own crawler and
writes what it finds in the dataset format:

```bash
npm run train:harvest -- --url https://the-internet.herokuapp.com/ --max-pages 10 --save-raw
# → training/out/harvest/the-internet.herokuapp.com.jsonl  (one draft page per line)
#   training/out/harvest/the-internet.herokuapp.com.crawl.json  (with --save-raw)

npm run train:harvest -- --from training/out/harvest/the-internet.herokuapp.com.crawl.json
# rebuild drafts from a saved crawl without crawling again
```

Each draft page keeps the crawl's high-intent elements (the same set
`get_element_locator` ranks), trimmed to the fields the model reads, with
repeats (the same link in header and footer) and label-less elements dropped.
It also carries `site` and `url`. Its `queries` are empty, and `prepare.mjs`
rejects a page with no queries, so an unfinished draft can't slip in.

Then:

1. **Write queries** for the elements worth asking about: several phrasings
   each, in the words a tester would use. An LLM can draft them, but read
   every one; a wrong label teaches the wrong thing. Leave the other elements
   in as wrong answers.
2. **Delete pages** that add nothing (a site's tenth near-identical article page).
3. **Pick a side per site.** Append the whole file to `train.jsonl` *or*
   `eval.jsonl`. Put two or three sites in evaluation only, so the score
   measures how the model does on sites it has never seen. `prepare.mjs`
   checks the `site` field to enforce this.

Crawl sites built for test practice, or your own, rather than production
sites you don't run. The harvester never fills in login forms; it records
only what a logged-out visitor sees.

## Page-role accuracy

Workflow detection uses the same model to say what each crawled page is for
(`src/page-role-classifier.ts`: login, signup, cart, checkout, …).
`data/page-roles.jsonl` is a labelled set for measuring that: 75 crawled pages
from 8 sites, each with the role a tester would give it and, where a page
fairly plays two parts, the others in `also` (a home page that lists
products is `content`, also `product_list`).

```bash
npm run train:evaluate-roles                     # stock model and the pinned default
npm run train:evaluate-roles -- --model training/out/locator-model --temperature 0.05
```

It reports top-1 accuracy, lenient accuracy (counting `also`), how often the
right role reaches the 0.4 probability workflow detection needs, how often a
wrong role does, recall per role, and every miss.

Where the pages come from:

| Site | Pages | How |
|---|---|---|
| BenchmarkShop (`benchmark/app`) | 21 | Crawled, plus pages only reachable mid-flow (register steps, order and contact confirmations, the dashboard) captured by walking those flows with the seeded `demo` account. URLs are rewritten to `benchmark-shop.test`. |
| automationexercise.com, demowebshop.tricentis.com, parabank.parasoft.com, the-internet.herokuapp.com, quotes.toscrape.com, books.toscrape.com, practicesoftwaretesting.com | 54 | `harvest.mjs --save-raw`, then `crawlToRolePages` (in `lib.mjs`) on the saved crawl, with near-identical pages (the fifth brand or category page) left out. |

Elements are stored as the crawler scored them, top 20 by intent score, so
`describePage` sees what it would at run time and its cap can be changed and
re-measured. Roles are uneven: `content` 24, `product_list` 13, `login` 8,
`form` 7, `signup` 6, `product_detail` 6, `success` 3, `cart` 3,
`search_results` 2, `checkout` 2, `account` 1. The rare roles need more pages
before their recall means much.

### Results so far

Top-1, out of 75 (in brackets: the right role reaching 0.4 probability):

| `describePage` | Stock model | Locator model |
|---|---|---|
| Before capping labels at 8 words | 32 (26) | 29 (26) |
| Labels capped at 8 words | 34 (25) | 32 (23) |
| Title and URL only, no elements | 40 (37) | 39 (36) |
| Site furniture left out (current) | 38 (34) | 44 (38) |

The highest-intent elements on most pages were the site's own header (a
search box, "Signup / Login", newsletter sign-up), the same on every page, so
each site's pages got pulled towards one role: every BenchmarkShop page read
as `search_results`, every automationexercise.com page as `signup`. Titles did
the same with the site's name. `siteFurniture` now finds the title pieces and
element labels that appear on at least half of a site's crawled pages
(`SHARED_ELEMENT_SHARE`, for sites with three or more pages) and
`describePage` leaves them out, along with repeats of a label already used.

Cut-offs of 0.25 and 0.34 scored within a few pages of 0.5 either way, which
is noise at this size, so the plain majority rule stays. What still goes
wrong: `content` pages (9/24), which the prototypes describe too narrowly,
and product listings read as product detail and the reverse.

As with the locator set, treat it as a smoke test: one person labelled it, and
a few sites contribute most pages.

## Scope

This retrains the server-side model used by `get_element_locator`. The
in-page analyzer (`src/analyzer.ts`) runs its own copy of the stock models in
the browser to merge duplicate elements; it doesn't read these settings.
