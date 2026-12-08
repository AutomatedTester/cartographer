#!/usr/bin/env node
/**
 * How often the page-role classifier names the role a tester would give a
 * crawled page, on the labelled set in data/page-roles.jsonl.
 *
 *   npm run build
 *   node training/evaluate-page-roles.mjs [--model ID_OR_PATH ...] [--data FILE]
 *                                         [--temperature T] [--json]
 *
 * --model may be repeated; it defaults to the stock model and the server's
 * default locator model (the one workflow detection uses), loaded as the
 * server loads them.
 *
 * Per model it reports:
 *   - top-1: the most likely role is the labelled one
 *   - lenient: the most likely role is the labelled one or one in `also`
 *   - confident: the labelled role reaches the probability workflow detection
 *     needs to use it (ML_MIN_ROLE_PROBABILITY, 0.4)
 *   - confidently wrong: some other role, not in `also`, reaches it instead
 * then recall per role and every miss.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { classifyPages, ROLE_PROTOTYPES } from "../build/page-role-classifier.js";
import { STOCK_MODEL, SemanticMatcher } from "../build/semantic-matcher.js";
import { loadPages, toCrawledPage, validateRolePages } from "./lib.mjs";

/** Mirrors WorkflowDetector.ML_MIN_ROLE_PROBABILITY. */
const MIN_ROLE_PROBABILITY = 0.4;

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({
  options: {
    model: { type: "string", multiple: true },
    data: { type: "string", default: path.join(here, "data", "page-roles.jsonl") },
    temperature: { type: "string" },
    json: { type: "boolean", default: false },
  },
});

const roles = Object.keys(ROLE_PROTOTYPES);
const rows = loadPages(args.data);
const problems = validateRolePages(rows, roles);
if (problems.length) {
  console.error(`Dataset problems:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}

const temperature = args.temperature === undefined ? undefined : Number(args.temperature);
const models = args.model?.length ? args.model : [STOCK_MODEL, undefined];
const results = [];

for (const model of models) {
  const matcher = new SemanticMatcher({ model, loadTimeoutMs: 10 * 60 * 1000 });
  const scores = await classifyPages(rows.map(toCrawledPage), (texts) => matcher.embed(texts), { temperature });
  if (!scores) {
    console.error(`${matcher.modelName}: the model did not load; skipped`);
    continue;
  }

  const result = { model: matcher.modelName, total: rows.length, top1: 0, lenient: 0, confident: 0, confidentlyWrong: 0, perRole: {}, misses: [] };
  for (const role of roles) result.perRole[role] = { hits: 0, total: 0 };

  rows.forEach((row, i) => {
    const s = scores[i];
    const fair = new Set([row.role, ...(row.also ?? [])]);
    const wrongConfident = roles.filter((r) => !fair.has(r) && s.probabilities[r] >= MIN_ROLE_PROBABILITY);
    result.perRole[row.role].total += 1;
    if (s.role === row.role) {
      result.top1 += 1;
      result.perRole[row.role].hits += 1;
    }
    if (fair.has(s.role)) result.lenient += 1;
    if (s.probabilities[row.role] >= MIN_ROLE_PROBABILITY) result.confident += 1;
    if (wrongConfident.length) result.confidentlyWrong += 1;
    if (!fair.has(s.role)) {
      result.misses.push({
        url: row.url,
        want: row.role,
        wantProbability: s.probabilities[row.role],
        got: s.role,
        gotProbability: s.probability,
      });
    }
  });
  results.push(result);
}

if (args.json) {
  console.log(JSON.stringify(results, null, 2));
} else {
  const frac = (n, total) => `${n}/${total}`.padEnd(9);
  console.log(`\n${rows.length} pages from ${new Set(rows.map((r) => r.site)).size} sites`);
  console.log(`\n${"model".padEnd(52)} ${"top-1".padEnd(9)} ${"lenient".padEnd(9)} ${"confident".padEnd(9)} confidently wrong`);
  for (const r of results) {
    console.log(`${r.model.padEnd(52)} ${frac(r.top1, r.total)} ${frac(r.lenient, r.total)} ${frac(r.confident, r.total)} ${r.confidentlyWrong}`);
  }
  for (const r of results) {
    console.log(`\n${r.model}`);
    const recall = roles
      .filter((role) => r.perRole[role].total)
      .map((role) => `${role} ${r.perRole[role].hits}/${r.perRole[role].total}`);
    console.log(`  by role: ${recall.join(", ")}`);
    for (const m of r.misses) {
      console.log(
        `  miss: ${m.url} → ${m.got} (${m.gotProbability.toFixed(2)}), wanted ${m.want} (${m.wantProbability.toFixed(2)})`
      );
    }
  }
}
