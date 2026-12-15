import { QueryRun } from "./query.ts";
import { explainQueryTransition } from "./query-explanation.ts";
import { runPass, establishPassInput } from "./pass.ts";
import { isDomainInput, isDomainRecord, DomainRegistry } from "./domain.ts";
import { immutable } from "./value.ts";
import { FrozenEnvironment } from "./environment.ts";
import { projectExampleJson, exampleAssetText, validateExampleValue } from "./example.ts";

// Source callers and the existing renderer kit consume these same functions.
// The kit lowers TypeScript at build time; workers need no runtime type stripper.
export const semanticKernel = Object.freeze({
  QueryRun,
  explainQueryTransition,
  runPass,
  establishPassInput,
  isDomainInput,
  isDomainRecord,
  DomainRegistry,
  immutable,
  FrozenEnvironment,
  projectExampleJson,
  exampleAssetText,
  validateExampleValue,
});

export {
  QueryRun,
  explainQueryTransition,
  runPass,
  establishPassInput,
  isDomainInput,
  isDomainRecord,
  immutable,
  FrozenEnvironment,
  DomainRegistry,
};
