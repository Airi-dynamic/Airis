/** Safe, dependency-free expression compiler used by calc/solve/plot/integrate/diff. */

import { PUBLIC_CONFIG } from "../../shared/public-config";
const mathConfig = PUBLIC_CONFIG.math;
type Variables = Record<string, number>;
type Node =
  | { kind: "number"; value: number }
  | { kind: "symbol"; name: string }
  | { kind: "unary"; op: "+" | "-"; value: Node }
  | { kind: "binary"; op: "+" | "-" | "*" | "/" | "%" | "^"; left: Node; right: Node }
  | { kind: "factorial"; value: Node }
  | { kind: "call"; name: string; args: Node[] };

type Token = { kind: "number" | "id" | "op" | "(" | ")" | "," | "eof"; value: string; column: number };
type FunctionSpec = { min: number; max: number; run: (...args: number[]) => number };

const gamma = (value: number): number => {
  if (Number.isInteger(value) && value <= 0) return Number.NaN;
  if (value < 0.5) return Math.PI / (Math.sin(Math.PI * value) * gamma(1 - value));
  const coefficients = [
    676.5203681218851, -1259.1392167224028, 771.3234287776531, -176.6150291621406, 12.507343278686905,
    -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7,
  ];
  let x = 0.9999999999998099;
  const shifted = value - 1;
  coefficients.forEach((coefficient, index) => {
    x += coefficient / (shifted + index + 1);
  });
  const t = shifted + coefficients.length - 0.5;
  return Math.sqrt(2 * Math.PI) * t ** (shifted + 0.5) * Math.exp(-t) * x;
};

const erf = (value: number): number => {
  const sign = Math.sign(value);
  const x = Math.abs(value);
  const t = 1 / (1 + 0.3275911 * x);
  const polynomial =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return sign * (1 - polynomial * Math.exp(-x * x));
};

const spec = (arity: number, run: (...args: number[]) => number): FunctionSpec => ({
  min: arity,
  max: arity,
  run,
});
const variadic = (min: number, run: (...args: number[]) => number): FunctionSpec => ({
  min,
  max: Number.POSITIVE_INFINITY,
  run,
});

export const MATH_CONSTANTS: Readonly<Record<string, number>> = Object.freeze({
  pi: Math.PI,
  e: Math.E,
  tau: Math.PI * 2,
  phi: (1 + Math.sqrt(5)) / 2,
  sqrt2: Math.SQRT2,
  ln2: Math.LN2,
  ln10: Math.LN10,
});

const FUNCTIONS: Readonly<Record<string, FunctionSpec>> = Object.freeze({
  abs: spec(1, Math.abs),
  acos: spec(1, Math.acos),
  arccos: spec(1, Math.acos),
  acosh: spec(1, Math.acosh),
  asin: spec(1, Math.asin),
  arcsin: spec(1, Math.asin),
  asinh: spec(1, Math.asinh),
  atan: spec(1, Math.atan),
  arctan: spec(1, Math.atan),
  atanh: spec(1, Math.atanh),
  atan2: spec(2, Math.atan2),
  arctan2: spec(2, Math.atan2),
  cbrt: spec(1, Math.cbrt),
  ceil: spec(1, Math.ceil),
  clamp: spec(3, (value, low, high) => Math.min(high, Math.max(low, value))),
  cos: spec(1, Math.cos),
  cosh: spec(1, Math.cosh),
  cot: spec(1, (x) => 1 / Math.tan(x)),
  csc: spec(1, (x) => 1 / Math.sin(x)),
  deg: spec(1, (x) => (x * 180) / Math.PI),
  erf: spec(1, erf),
  exp: spec(1, Math.exp),
  expm1: spec(1, Math.expm1),
  floor: spec(1, Math.floor),
  gamma: spec(1, gamma),
  hypot: variadic(1, Math.hypot),
  gcd: variadic(2, (...values) =>
    values.reduce((left, right) => {
      let a = Math.abs(Math.trunc(left));
      let b = Math.abs(Math.trunc(right));
      while (b) [a, b] = [b, a % b];
      return a;
    }),
  ),
  lg: spec(1, Math.log10),
  ln: spec(1, Math.log),
  log: spec(1, Math.log),
  log10: spec(1, Math.log10),
  log2: spec(1, Math.log2),
  logn: spec(2, (x, base) => Math.log(x) / Math.log(base)),
  max: variadic(1, Math.max),
  min: variadic(1, Math.min),
  pow: spec(2, Math.pow),
  mean: variadic(1, (...values) => values.reduce((sum, value) => sum + value, 0) / values.length),
  prod: variadic(1, (...values) => values.reduce((product, value) => product * value, 1)),
  rad: spec(1, (x) => (x * Math.PI) / 180),
  root: spec(2, (x, degree) =>
    x < 0 && Number.isInteger(degree) && Math.abs(degree % 2) === 1
      ? -((-x) ** (1 / degree))
      : x ** (1 / degree),
  ),
  round: spec(1, Math.round),
  sec: spec(1, (x) => 1 / Math.cos(x)),
  sign: spec(1, Math.sign),
  sin: spec(1, Math.sin),
  sinc: spec(1, (x) => (x === 0 ? 1 : Math.sin(x) / x)),
  sinh: spec(1, Math.sinh),
  sqrt: spec(1, Math.sqrt),
  tan: spec(1, Math.tan),
  tanh: spec(1, Math.tanh),
  trunc: spec(1, Math.trunc),
  sum: variadic(1, (...values) => values.reduce((sum, value) => sum + value, 0)),
});

export const MATH_FUNCTION_NAMES = Object.freeze(Object.keys(FUNCTIONS).sort());
export const MATH_CONSTANT_NAMES = Object.freeze(Object.keys(MATH_CONSTANTS));

function tokenize(source: string): Token[] {
  const normalized = source
    .replaceAll("π", "pi")
    .replace(/[×·]/gu, "*")
    .replace(/÷/gu, "/")
    .replace(/[−–]/gu, "-");
  const tokens: Token[] = [];
  let offset = 0;
  while (offset < normalized.length) {
    const tail = normalized.slice(offset);
    const whitespace = /^\s+/u.exec(tail);
    if (whitespace) {
      offset += whitespace[0].length;
      continue;
    }
    const based = /^0(?:x[\da-f]+|b[01]+|o[0-7]+)/iu.exec(tail);
    if (based) {
      tokens.push({ kind: "number", value: based[0], column: offset + 1 });
      offset += based[0].length;
      continue;
    }
    const number = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/iu.exec(tail);
    if (number) {
      tokens.push({ kind: "number", value: number[0], column: offset + 1 });
      offset += number[0].length;
      continue;
    }
    const identifier = /^[a-z_]\w*/iu.exec(tail);
    if (identifier) {
      tokens.push({ kind: "id", value: identifier[0].toLowerCase(), column: offset + 1 });
      offset += identifier[0].length;
      continue;
    }
    const char = tail[0];
    if (char === "(" || char === ")" || char === ",")
      tokens.push({ kind: char, value: char, column: offset + 1 });
    else if ("+-*/%^!".includes(char)) tokens.push({ kind: "op", value: char, column: offset + 1 });
    else throw new Error(`unexpected token '${char}' at column ${offset + 1}`);
    offset += 1;
  }
  tokens.push({ kind: "eof", value: "", column: normalized.length + 1 });
  return tokens;
}

function parse(source: string): Node {
  if (!source.trim()) throw new Error("empty expression");
  const tokens = tokenize(source);
  let cursor = 0;
  const current = () => tokens[cursor];
  const take = () => tokens[cursor++];
  const expect = (kind: Token["kind"], value?: string): Token => {
    const token = current();
    if (token.kind !== kind || (value !== undefined && token.value !== value)) {
      throw new Error(`expected '${value ?? kind}' at column ${token.column}`);
    }
    return take();
  };
  const startsPrimary = (token: Token) =>
    token.kind === "number" || token.kind === "id" || token.kind === "(";

  const expression = (minimumBindingPower = 0): Node => {
    let left: Node;
    const token = take();
    if (token.kind === "number") left = { kind: "number", value: Number(token.value) };
    else if (token.kind === "id") {
      if (current().kind === "(") {
        take();
        const args: Node[] = [];
        if (current().kind !== ")") {
          for (;;) {
            args.push(expression());
            if (current().kind !== ",") break;
            take();
          }
        }
        expect(")");
        left = { kind: "call", name: token.value, args };
      } else left = { kind: "symbol", name: token.value };
    } else if (token.kind === "(") {
      left = expression();
      expect(")");
    } else if (token.kind === "op" && (token.value === "+" || token.value === "-")) {
      left = { kind: "unary", op: token.value, value: expression(25) };
    } else throw new Error(`unexpected '${token.value || "end of expression"}' at column ${token.column}`);

    while (true) {
      const next = current();
      if (next.kind === "op" && next.value === "!") {
        if (40 < minimumBindingPower) break;
        take();
        left = { kind: "factorial", value: left };
        continue;
      }
      const implicit = startsPrimary(next);
      const operator = implicit ? "*" : next.kind === "op" ? next.value : "";
      const binding =
        operator === "+" || operator === "-"
          ? [10, 11]
          : operator === "*" || operator === "/" || operator === "%"
            ? [20, 21]
            : operator === "^"
              ? [30, 30]
              : null;
      if (!binding || binding[0] < minimumBindingPower) break;
      if (!implicit) take();
      left = {
        kind: "binary",
        op: operator as "+" | "-" | "*" | "/" | "%" | "^",
        left,
        right: expression(binding[1]),
      };
    }
    return left;
  };

  const root = expression();
  if (current().kind !== "eof")
    throw new Error(`unexpected '${current().value}' at column ${current().column}`);
  return root;
}

function factorial(value: number): number {
  if (!Number.isInteger(value) || value < 0) throw new Error("factorial requires a non-negative integer");
  if (value > 170) return Number.POSITIVE_INFINITY;
  let result = 1;
  for (let current = 2; current <= value; current += 1) result *= current;
  return result;
}

function validate(node: Node, variables: ReadonlySet<string>): void {
  if (node.kind === "symbol") {
    if (!(node.name in MATH_CONSTANTS) && !variables.has(node.name))
      throw new Error(`unknown symbol '${node.name}'`);
  } else if (node.kind === "call") {
    const fn = FUNCTIONS[node.name];
    if (!fn) throw new Error(`unknown function '${node.name}'`);
    if (node.args.length < fn.min || node.args.length > fn.max) {
      const expected =
        fn.max === Number.POSITIVE_INFINITY
          ? `${fn.min} or more`
          : fn.min === fn.max
            ? String(fn.min)
            : `${fn.min}–${fn.max}`;
      throw new Error(`${node.name} expects ${expected} argument(s), received ${node.args.length}`);
    }
    node.args.forEach((child) => validate(child, variables));
  } else if (node.kind === "unary" || node.kind === "factorial") validate(node.value, variables);
  else if (node.kind === "binary") {
    validate(node.left, variables);
    validate(node.right, variables);
  }
}

function run(node: Node, variables: Variables): number {
  if (node.kind === "number") return node.value;
  if (node.kind === "symbol")
    return node.name in variables ? variables[node.name] : MATH_CONSTANTS[node.name];
  if (node.kind === "unary")
    return node.op === "-" ? -run(node.value, variables) : run(node.value, variables);
  if (node.kind === "factorial") return factorial(run(node.value, variables));
  if (node.kind === "call")
    return FUNCTIONS[node.name].run(...node.args.map((child) => run(child, variables)));
  const left = run(node.left, variables);
  const right = run(node.right, variables);
  if (node.op === "+") return left + right;
  if (node.op === "-") return left - right;
  if (node.op === "*") return left * right;
  if (node.op === "/") return left / right;
  if (node.op === "%") return left % right;
  return left ** right;
}

export interface CompiledMathExpression {
  source: string;
  evaluate: (variables?: Variables) => number;
}

export function compileMath(source: string, allowedVariables: string[] = []): CompiledMathExpression {
  const tree = parse(source);
  validate(tree, new Set(allowedVariables));
  return { source, evaluate: (variables = {}) => run(tree, variables) };
}

export function evaluateMath(source: string, variables: Variables = {}): number {
  return compileMath(source, Object.keys(variables)).evaluate(variables);
}

export function formatMath(value: number, precision = mathConfig.precision): string {
  if (!Number.isFinite(value)) return String(value);
  if (Object.is(value, -0) || Math.abs(value) < 10 ** -Math.min(15, precision + 2)) return "0";
  const digits = Number.isFinite(precision)
    ? Math.max(1, Math.min(15, Math.round(precision)))
    : mathConfig.precision;
  return Number(value.toPrecision(digits)).toString();
}

export function integrateMath(
  fn: (x: number) => number,
  from: number,
  to: number,
  steps = mathConfig.integration.steps,
): number {
  if (![from, to, steps].every(Number.isFinite))
    throw new Error("integration bounds and steps must be finite");
  const count = Math.max(
    mathConfig.integration.minSteps,
    Math.min(mathConfig.integration.maxSteps, Math.round(steps / 2) * 2),
  );
  const width = (to - from) / count;
  let total = 0;
  for (let index = 0; index <= count; index += 1) {
    const value = fn(from + width * index);
    if (!Number.isFinite(value))
      throw new Error(`non-finite sample near x=${formatMath(from + width * index)}`);
    total += (index === 0 || index === count ? 1 : index % 2 ? 4 : 2) * value;
  }
  return (total * width) / 3;
}

export function differentiateMath(fn: (x: number) => number, at: number, order = 1): number {
  if (!Number.isFinite(at)) throw new Error("evaluation point must be finite");
  if (order !== 1 && order !== 2) throw new Error("--order must be 1 or 2");
  // First and second differences have different truncation/cancellation optima.
  const step = (order === 1 ? Math.cbrt(Number.EPSILON) : Number.EPSILON ** 0.25) * Math.max(1, Math.abs(at));
  const center = fn(at);
  const lower = fn(at - step);
  const upper = fn(at + step);
  if (![center, lower, upper].every(Number.isFinite))
    throw new Error(`derivative is not finite near x=${formatMath(at)}`);
  return order === 1 ? (upper - lower) / (2 * step) : (upper - 2 * center + lower) / (step * step);
}
