import { gaugeViewOutput } from "./gauge-view.mjs";
import { htmlOutput, hastOutput } from "../../domain/web-output.mjs";
import { createDocumentWebIdentities } from "../../dsl/syntax/dsl-sequences.mjs";
import { createLocalWebIdentities } from "../../../compiler/kernel/web-identity.ts";

export function renderGaugeModel(model) {
  return gaugeViewOutput(model, htmlOutput, createDocumentWebIdentities());
}
export function lowerGaugeWeb(model) {
  return gaugeViewOutput(model, hastOutput, createLocalWebIdentities());
}
