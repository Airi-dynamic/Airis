/** One catalog's finite page domain, including its terminal empty page. The
 * catalog/search refs commit both positive and negative name lookups. */
import { keyOf } from "../../storage/content-identity.mjs";
export async function auditReaderCatalog(capability, readPage, { maxPages = 200000 } = {}) {
  if (
    !["result", "queried-empty"].includes(capability?.status) ||
    !Number.isSafeInteger(maxPages) ||
    maxPages < 1
  )
    throw Error("invalid static symbol catalog proof inputs");
  const records = [],
    cursors = new Set();
  let after = "",
    pages = 0;
  do {
    if (++pages > maxPages) throw Error("static symbol catalog proof budget exhausted");
    const page = await readPage(after);
    if (
      !Array.isArray(page.items) ||
      !["result", "queried-empty", "not-covered"].includes(page.status) ||
      (page.status === "not-covered" &&
        (page.items.length || page.after !== null || capability.complete === true))
    )
      throw Error("invalid static symbol catalog domain");
    records.push(...page.items);
    after = page.after;
    if (after != null) {
      if (cursors.has(after)) throw Error("cyclic symbol catalog pagination");
      cursors.add(after);
    }
  } while (after != null);
  return {
    schema: "ReaderCatalogDomain/1",
    pages,
    domain: {
      status: capability.status,
      count: records.length,
      records: keyOf(records),
      complete: capability.complete === true,
      coverage: capability.coverage ?? "language-service-symbol-catalog",
    },
  };
}
