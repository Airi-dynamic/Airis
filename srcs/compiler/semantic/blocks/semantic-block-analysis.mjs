import { serialize } from "node:v8";
import { digest } from "../../storage/content-identity.mjs";
import { prepareWebFragment } from "../../article/units/web-fragment.mjs";
import { analyzePageRegion } from "../../article/blocks/block-page-analysis.mjs";
import { prepareUnitDelivery } from "../../article/units/unit-delivery.mjs";
import { detachReadingPresentation } from "../../../render/reader/reading-presentation.mjs";
import { tokenRules } from "../../../render/code/prepare-code-html.mjs";
import {
  encodePreparedWebAnalysis,
  encodePreparedWebMetadata,
  validatePreparedWebAnalysis,
  validatePreparedWebFacts,
  PREPARED_WEB_UNIT_ENCODING,
} from "../../article/regions/prepared-web-unit.mjs";

/** One closed Web unit's exact bytes and addresses. Source acquisition, CAS
 * admission, worker policy and whole-article placement live in its adapters. */
export async function produceSemanticBlockAnalysis(
  raw,
  entries,
  ordinal,
  { publishedBody, metadataEncoding = "json" } = {},
) {
  const encode = metadataEncoding === "v8" ? serialize : encodePreparedWebMetadata;
  const objects = new Map(),
    loose = new Set();
  const put = (bytes) => {
    const buffer = Buffer.from(bytes),
      hash = digest(buffer);
    objects.set(hash, buffer);
    return hash;
  };
  const palette = new Map(entries);
  const html = prepareWebFragment(raw, palette);
  const analysis = analyzePageRegion({ html, ordinal, certifyBoundary: true });
  const { timings: _timings, ordinal: _ordinal, ...value } = analysis;
  validatePreparedWebAnalysis(value, html.length);
  const paletteHtml =
    '<style id="airi-code-palette">' +
    entries.map(([rule, name]) => tokenRules(rule, name)).join("") +
    "</style>";
  const envelope = await prepareUnitDelivery({ html, value, paletteHtml });
  let delivery = null;
  if (envelope) {
    for (const [hash, bytes] of envelope.resourceBytes)
      if (put(bytes) !== hash) throw Error("unit delivery resource identity changed");
      else loose.add(hash);
    const { resourceBytes: _resources, ...metadata } = envelope;
    delivery = put(encode(metadata));
  }
  const presentation = put(encode(detachReadingPresentation(value)));
  const htmlDigest = digest(html);
  const encoded = encode({
    version: PREPARED_WEB_UNIT_ENCODING,
    engine: process.versions.v8,
    htmlDigest,
    presentation,
    delivery,
    value,
  });
  const analysisAddress = put(encodePreparedWebAnalysis(encoded));
  const { shard: _shard, ...factsValue } = value;
  validatePreparedWebFacts(factsValue, html.length);
  const facts = encode({
    version: PREPARED_WEB_UNIT_ENCODING,
    engine: process.versions.v8,
    htmlDigest,
    analysis: analysisAddress,
    delivery,
    value: factsValue,
  });
  const reference = {
    // The fused producer already published these exact normalized bytes. Do
    // not put them again: put.has would otherwise read the fresh file back.
    body: publishedBody && html === raw ? publishedBody : put(html),
    analysis: analysisAddress,
    digest: htmlDigest,
    analysisBytes: encoded.length,
    presentation,
    facts: put(facts),
    factsBytes: facts.length,
    ...(metadataEncoding === "json" ? { metadataEncoding } : {}),
    ...(delivery ? { delivery, htmlUnits: html.length } : {}),
  };
  loose.add(reference.body);
  return { reference, objects, loose };
}
