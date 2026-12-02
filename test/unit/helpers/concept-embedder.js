/**
 * A stand-in for the sentence model in tests: embeds a text by which groups
 * of related words it mentions, one dimension per group. Texts about the same
 * kind of page land close together, as they would with the real model, but
 * the result is deterministic and needs no download.
 */
export const CONCEPTS = [
  ["password", "log in", "login", "sign in"],
  ["register", "sign up", "create an account", "join"],
  ["dashboard", "my profile", "logged in", "welcome back", "order history"],
  ["contact", "message", "submit the form", "quote", "appointment"],
  ["thank", "confirm", "success", "receipt", "complete"],
  ["category", "listing", "shop all", "collection", "sort by"],
  ["add to cart", "product details", "single product", "buy now", "reviews"],
  ["search", "results", "query"],
  ["cart", "basket", "bag", "subtotal"],
  ["checkout", "shipping", "payment", "card number", "billing", "place your order"],
  ["article", "blog", "about us", "faq", "help"],
];

export function conceptVector(text) {
  const t = text.toLowerCase();
  return CONCEPTS.map((words) => words.filter((w) => t.includes(w)).length);
}

/** A TextEmbedder over conceptVector that records each batch it is given. */
export function conceptEmbedder() {
  const batches = [];
  const embed = async (texts) => {
    batches.push(texts);
    return texts.map(conceptVector);
  };
  return { embed, batches };
}
