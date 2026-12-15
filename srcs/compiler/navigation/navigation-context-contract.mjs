/** Independent contexts retain their original collection requests. The wrapper
 * binds those immutable children; it never rewrites their diagnostic evidence. */
import { canonical } from "../../src/shared/canonical.mjs";
import { hash, record } from "../symbols/symbols-contract.mjs";

export const INDEPENDENT_CONTEXT_CONTRACT = "independent-provider-contexts/1";

export function independentContextRequests(index) {
  if (index.contextContract === undefined && index.contextRequests === undefined) return null;
  if (index.abi !== "airi-navigation/5" || index.contextContract !== INDEPENDENT_CONTEXT_CONTRACT)
    throw Error("invalid independent navigation context contract");
  const variants = record(index.variants, "independent navigation variants");
  const requests = record(index.contextRequests, "independent navigation requests");
  const names = Object.keys(variants).sort();
  if (
    names.length < 2 ||
    !names.includes("base") ||
    canonical(Object.keys(requests).sort()) !== canonical(names)
  )
    throw Error("independent navigation context requests do not match children");
  for (const name of names) hash(requests[name], "independent child request");
  return requests;
}

export function independentContextValidation(index) {
  const requests = independentContextRequests(index);
  if (!requests) return null;
  const contexts = Object.fromEntries(
    Object.entries(index.variants).map(([name, ref]) => [
      name,
      { request: requests[name], index: hash(ref.hash) },
    ]),
  );
  if (canonical(index.validation?.contexts) !== canonical(contexts))
    throw Error("independent navigation proof does not bind its exact child roots");
  for (const item of index.validation?.evidence ?? [])
    if (!Object.hasOwn(requests, item.variant) || item.request !== requests[item.variant])
      throw Error("independent navigation evidence has an unbound collection request");
  return requests;
}

export function assertIndependentChild(index, name, child) {
  const requests = independentContextRequests(index);
  if (
    !requests ||
    !Object.hasOwn(requests, name) ||
    child.variants ||
    child.project !== index.project ||
    child.snapshot !== index.snapshot ||
    child.inventory !== index.inventory ||
    child.request !== requests[name]
  )
    throw Error("independent navigation child identity mismatch: " + name);
  return child;
}
