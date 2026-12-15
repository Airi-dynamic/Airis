import { createUnitCompileScope } from "../../kernel/unit-plan-runtime.mjs";
// Native compilation scope, shared by its producer and lowering consumers.
// Session residency and persistent checkpoint publication are separate owners.
const scopes = new WeakMap();
export function captureUnitCompileScope(scope) {
  const token = createUnitCompileScope(scope.plan, scope.counts);
  scopes.set(token, scope);
  return token;
}
export const unitCompileScope = (token) => scopes.get(token) ?? null;
export const readUnitCompileScope = (file) => unitCompileScope(file?.data?.unitCompileScope);
