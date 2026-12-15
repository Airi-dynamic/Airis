import { paletteOf, prepareWebFragment, articlePaletteHtml } from "./units/web-fragment.mjs";
import { reserveCodePaletteRule } from "../../render/code/code-palette.mjs";
import { prepareBlockArticle } from "./blocks/block-page.mjs";
import { composeUnitArticle } from "./units/unit-article.mjs";
import { preparedArticleRoot, preparedArticleUnits } from "../semantic/article/semantic-page-state.mjs";
import { orderedWebUnitLength } from "./units/web-article-unit.mjs";
import { prepareLiteralWebUnit } from "./units/literal-web-unit.mjs";
export { prepareLiteralWebUnit } from "./units/literal-web-unit.mjs";

const articleOpen = '<article class="content">';
const articleClose = "</article>";

/** The producer's schedule never chooses a different Web assembly algorithm.
 * Palette summaries may arrive ahead of their bodies, but each occurrence is
 * appended once, in document order, with its own decoded analysis. */
export class OrderedWebArticle {
  #palette = new Map();
  #html = [];
  #units = [];
  #preparedUnits = [];
  #offset = 0;
  #ordinal = 0;
  #closed = false;
  #partCount;
  #options;
  #proseReader;
  #preparedPlan;
  #preparedCandidate;

  constructor({ partCount, proseReader, ...options } = {}) {
    if (!Number.isSafeInteger(partCount) || partCount < 0)
      throw Error("invalid ordered Web article part count");
    this.#partCount = partCount;
    this.#options = options;
    this.#proseReader = proseReader;
  }
  #open() {
    if (this.#closed) throw Error("ordered Web article is already finalized");
  }
  reservePalette(part) {
    this.#open();
    if (!part || !["literal", "block"].includes(part.kind)) throw Error("invalid ordered Web article part");
    const rules = part.kind === "literal" ? paletteOf(part.text) : part.palette;
    if (!Array.isArray(rules) || rules.some((rule) => typeof rule !== "string"))
      throw Error("invalid ordered Web article palette");
    this.reservePaletteRules(rules);
  }
  reservePaletteRules(rules) {
    this.#open();
    for (const rule of rules) reserveCodePaletteRule(this.#palette, rule);
  }
  paletteEntries() {
    return [...this.#palette];
  }
  prepareLiteral(text) {
    this.#open();
    return { html: prepareWebFragment(text, this.#palette) };
  }
  prepareLiteralPart(part) {
    return prepareLiteralWebUnit(part, this.#palette);
  }
  acceptPrepared(candidate) {
    this.#open();
    const root = preparedArticleRoot(candidate);
    if (
      root === undefined ||
      this.#ordinal !== 0 ||
      this.#preparedPlan !== undefined ||
      (root?.count ?? 0) !== this.#partCount
    )
      throw Error("invalid prepared article handoff");
    this.#preparedPlan = root;
    this.#preparedCandidate = candidate;
    this.#ordinal = this.#partCount;
    this.#options.onWork?.({
      semanticAssemblyUnitsForwarded: this.#partCount,
      semanticAssemblyUnitAppends: 0,
    });
  }
  append(ordinal, unit) {
    this.#open();
    if (ordinal !== this.#ordinal || ordinal >= this.#partCount)
      throw Error("ordered Web article lost its stable order");
    const length = orderedWebUnitLength(unit);
    if (unit?.delivery) {
      this.#units.push(unit);
      this.#offset += length;
      this.#ordinal++;
      return;
    }
    this.#units.push(unit);
    const end = this.#offset + length;
    if (!Number.isSafeInteger(end)) throw Error("ordered Web article exceeds coordinate range");
    this.#html.push(unit.html);
    if (unit.value) this.#preparedUnits.push({ from: this.#offset, to: end, value: unit.value });
    for (const region of unit.regions ?? [])
      this.#preparedUnits.push({ ...region, from: this.#offset + region.from, to: this.#offset + region.to });
    this.#offset = end;
    this.#ordinal++;
  }
  async finish() {
    this.#open();
    if (this.#ordinal !== this.#partCount) throw Error("ordered Web article is incomplete");
    // Reference placement is attempted before joining or reading body strings.
    const plan = this.#preparedPlan;
    const referenced =
      plan !== undefined ? Boolean(plan?.hasDelivery) : this.#units.some((unit) => unit.delivery);
    const units = () => (plan !== undefined ? preparedArticleUnits(plan) : this.#units.values());
    const sheet = articlePaletteHtml(this.#palette);
    if (plan !== undefined || referenced) {
      const direct = composeUnitArticle(
        this.#preparedCandidate ?? {
          length: this.#partCount,
          *entries() {
            let ordinal = 0;
            for (const unit of units()) yield [ordinal++, unit.delivery ? { unit } : { html: unit.html }];
          },
        },
        {
          paletteHtml: sheet,
          onWork: this.#options.onWork,
          assemblyState: this.#options.articleState,
          purpose: this.#options.purpose,
          selectedUnits: this.#options.selectedUnits,
        },
      );
      if (direct) {
        this.#closed = true;
        this.#units = [];
        this.#html = [];
        this.#preparedUnits = [];
        this.#preparedPlan = undefined;
        this.#preparedCandidate = undefined;
        return direct;
      }
      this.#options.onWork?.({ unitDeliveryCompatibilityFallback: 1 });
    }
    if (this.#options.purpose === "units" || this.#options.purpose === "plan")
      throw Object.assign(Error("unit demand crosses an uncertified HTML5 boundary"), {
        code: "UNIT_DELIVERY_BOUNDARY_REQUIRED",
      });
    if (plan !== undefined || referenced) {
      const sourceUnits = plan !== undefined ? preparedArticleUnits(plan) : this.#units.values();
      this.#units = [];
      this.#preparedPlan = undefined;
      this.#preparedCandidate = undefined;
      this.#html = [];
      this.#preparedUnits = [];
      this.#offset = 0;
      this.#ordinal = 0;
      for (const unit of sourceUnits) {
        this.#options.signal?.throwIfAborted();
        if (unit.prosePart) {
          if (!this.#proseReader) throw Error("prepared prose requires an authenticated reader");
          // Only the complete HTML adapter uses relocated prose analyses. Keep
          // their authenticated reads and owned clones on this fallback path.
          const { prosePart, ...literal } = unit;
          const regions = await this.#proseReader.read(prosePart, literal.html);
          this.append(this.#ordinal, { ...literal, regions });
        } else {
          this.append(
            this.#ordinal,
            unit.delivery ? await unit.materialize({ signal: this.#options.signal }) : unit,
          );
        }
      }
    }
    this.#closed = true;
    const body = this.#html.join("");
    this.#units = [];
    const preparedUnits = this.#preparedUnits;
    this.#html = [];
    this.#preparedUnits = [];
    if (this.#proseReader) this.#options.onWork?.(this.#proseReader.work);
    return prepareBlockArticle(body, {
      ...this.#options,
      requireIndependentPreparedUnits: true,
      preparedUnits,
      preparedPage: "<head>" + sheet + "</head>" + articleOpen + body + articleClose,
    });
  }
}
