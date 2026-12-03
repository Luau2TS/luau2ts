// Function param + return primitive inference. Walks a FunctionExpr body
// and observes how each named parameter is used, producing the strongest
// concrete primitive constraint we can support (`number`, `string`,
// `boolean`). Used by paramsFromLocals when the user did not annotate
// the param and structural-shape inference would otherwise pick `unknown`.

import type * as P from '../parser/index.js';

export type Primitive = 'number' | 'string' | 'boolean';
export type ParamFact = Primitive | 'unknown' | 'conflict';

// math.X functions whose first arg must be number.
const MATH_NUMBER_FNS = new Set([
  'floor', 'ceil', 'abs', 'sqrt', 'log', 'log10', 'exp',
  'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2',
  'rad', 'deg', 'sign', 'modf', 'fmod', 'pow', 'min', 'max',
  'clamp', 'huge', 'round',
]);
// string.X functions whose first arg is string.
const STRING_FNS = new Set([
  'len', 'lower', 'upper', 'reverse', 'sub', 'rep', 'find',
  'match', 'gmatch', 'gsub', 'format', 'byte', 'split',
]);

function constrain(curr: ParamFact, next: ParamFact): ParamFact {
  if (curr === 'conflict' || next === 'conflict') return 'conflict';
  if (curr === 'unknown') return next;
  if (next === 'unknown') return curr;
  if (curr === next) return curr;
  return 'conflict';
}

function walkExpr(
  expr: P.Expr,
  params: Map<string, ParamFact>,
  shadowed: Set<string>,
  ctx: { observe(name: string, t: ParamFact): void },
): void {
  switch (expr.type) {
    case 'Local': {
      // Bare use — no constraint.
      return;
    }
    case 'Call': {
      const fn = expr.func;
      // tonumber(s, base?) → s: string, base: number
      if (fn.type === 'Global' && fn.name === 'tonumber') {
        if (expr.args[0]) observeArgAs(expr.args[0], 'string', shadowed, ctx);
        if (expr.args[1]) observeArgAs(expr.args[1], 'number', shadowed, ctx);
      }
      // tostring(x) → no info
      // math.X(...) — args all number except `random(min,max)`/`pow(a,b)` (still number)
      if (fn.type === 'IndexName' && fn.expr.type === 'Global' && fn.expr.name === 'math' && MATH_NUMBER_FNS.has(fn.index)) {
        for (const a of expr.args) observeArgAs(a, 'number', shadowed, ctx);
      }
      // string.X(s, ...) → s: string
      if (fn.type === 'IndexName' && fn.expr.type === 'Global' && fn.expr.name === 'string' && STRING_FNS.has(fn.index)) {
        const first = expr.args[0];
        if (first) observeArgAs(first, 'string', shadowed, ctx);
      }
      // string:method on receiver — receiver is string.
      if (expr.self && fn.type === 'IndexName' && STRING_FNS.has(fn.index)) {
        observeArgAs(fn.expr, 'string', shadowed, ctx);
      }
      // Recurse.
      walkExpr(fn, params, shadowed, ctx);
      for (const a of expr.args) walkExpr(a, params, shadowed, ctx);
      return;
    }
    case 'Binary': {
      if (expr.op === '..') {
        observeArgAs(expr.left, 'string', shadowed, ctx);
        observeArgAs(expr.right, 'string', shadowed, ctx);
      } else if (['+', '-', '*', '/', '%', '^', '//'].includes(expr.op)) {
        observeArgAs(expr.left, 'number', shadowed, ctx);
        observeArgAs(expr.right, 'number', shadowed, ctx);
      } else if (expr.op === '==' || expr.op === '~=') {
        // No type constraint from equality.
      }
      walkExpr(expr.left, params, shadowed, ctx);
      walkExpr(expr.right, params, shadowed, ctx);
      return;
    }
    case 'Unary': {
      if (expr.op === '-') observeArgAs(expr.expr, 'number', shadowed, ctx);
      if (expr.op === '#') {
        // # can apply to strings or arrays; no clean constraint.
      }
      walkExpr(expr.expr, params, shadowed, ctx);
      return;
    }
    case 'IndexName':
      walkExpr(expr.expr, params, shadowed, ctx);
      return;
    case 'IndexExpr':
      walkExpr(expr.expr, params, shadowed, ctx);
      walkExpr(expr.index, params, shadowed, ctx);
      return;
    case 'Group':
      walkExpr(expr.expr, params, shadowed, ctx);
      return;
    case 'Table': {
      for (const item of expr.items) {
        if (item.key) walkExpr(item.key, params, shadowed, ctx);
        if (item.value) walkExpr(item.value, params, shadowed, ctx);
      }
      return;
    }
    case 'IfElse': {
      walkExpr(expr.condition, params, shadowed, ctx);
      walkExpr(expr.trueExpr, params, shadowed, ctx);
      walkExpr(expr.falseExpr, params, shadowed, ctx);
      return;
    }
    case 'InterpString': {
      for (const e of expr.expressions) walkExpr(e, params, shadowed, ctx);
      return;
    }
    case 'Function': {
      const innerShadow = new Set(shadowed);
      for (const a of expr.args ?? []) innerShadow.add(a.name);
      walkBlock(expr.body, params, innerShadow, ctx);
      return;
    }
    default:
      return;
  }
}

function observeArgAs(
  arg: P.Expr,
  t: ParamFact,
  shadowed: Set<string>,
  ctx: { observe(name: string, t: ParamFact): void },
): void {
  if (arg.type === 'Local') {
    if (!shadowed.has(arg.name)) ctx.observe(arg.name, t);
  }
  if (arg.type === 'Group') observeArgAs(arg.expr, t, shadowed, ctx);
}

function walkStat(
  stat: P.Stat,
  params: Map<string, ParamFact>,
  shadowed: Set<string>,
  ctx: { observe(name: string, t: ParamFact): void },
): void {
  switch (stat.type) {
    case 'Block':
      walkBlock(stat, params, new Set(shadowed), ctx);
      return;
    case 'Expr':
      walkExpr(stat.expr, params, shadowed, ctx);
      return;
    case 'Local':
      for (const v of stat.values) walkExpr(v, params, shadowed, ctx);
      for (const v of stat.vars) shadowed.add(v.name);
      return;
    case 'Assign':
      for (const v of stat.values) walkExpr(v, params, shadowed, ctx);
      for (const t of stat.vars) walkExpr(t, params, shadowed, ctx);
      return;
    case 'CompoundAssign':
      walkExpr(stat.var, params, shadowed, ctx);
      walkExpr(stat.value, params, shadowed, ctx);
      return;
    case 'Return':
      for (const v of stat.values) walkExpr(v, params, shadowed, ctx);
      return;
    case 'If':
      walkExpr(stat.condition, params, shadowed, ctx);
      walkStat(stat.thenBody, params, new Set(shadowed), ctx);
      if (stat.elseBody) walkStat(stat.elseBody, params, new Set(shadowed), ctx);
      return;
    case 'While':
      walkExpr(stat.condition, params, shadowed, ctx);
      walkStat(stat.body, params, new Set(shadowed), ctx);
      return;
    case 'Repeat': {
      const inner = new Set(shadowed);
      walkStat(stat.body, params, inner, ctx);
      walkExpr(stat.condition, params, inner, ctx);
      return;
    }
    case 'For': {
      walkExpr(stat.from, params, shadowed, ctx);
      walkExpr(stat.to, params, shadowed, ctx);
      if (stat.step) walkExpr(stat.step, params, shadowed, ctx);
      const inner = new Set(shadowed);
      inner.add(stat.var.name);
      walkStat(stat.body, params, inner, ctx);
      return;
    }
    case 'ForIn': {
      for (const v of stat.values) walkExpr(v, params, shadowed, ctx);
      const inner = new Set(shadowed);
      for (const v of stat.vars) inner.add(v.name);
      walkStat(stat.body, params, inner, ctx);
      return;
    }
    case 'LocalFunction': {
      shadowed.add(stat.name.name);
      const inner = new Set(shadowed);
      for (const a of stat.func.args ?? []) inner.add(a.name);
      walkBlock(stat.func.body, params, inner, ctx);
      return;
    }
    case 'Function': {
      const inner = new Set(shadowed);
      for (const a of stat.func.args ?? []) inner.add(a.name);
      walkBlock(stat.func.body, params, inner, ctx);
      return;
    }
    default:
      return;
  }
}

function walkBlock(
  block: P.BlockStat,
  params: Map<string, ParamFact>,
  shadowed: Set<string>,
  ctx: { observe(name: string, t: ParamFact): void },
): void {
  for (const s of block.body) walkStat(s, params, shadowed, ctx);
}

export function inferParamPrimitives(fn: P.FunctionExpr): Map<string, Primitive> {
  const params = new Map<string, ParamFact>();
  // An explicit annotation is the author's declaration and becomes the
  // emitted TS type; body-usage inference must not contradict it (a
  // `p: vector` param used in `p - q` is not a number).
  for (const p of fn.args) {
    if (!p.annotation) {
      params.set(p.name, 'unknown');
    } else if (p.annotation.type === 'TypeReference' && !p.annotation.prefix
      && p.annotation.parameters.length === 0
      && (p.annotation.name === 'number' || p.annotation.name === 'string' || p.annotation.name === 'boolean')) {
      params.set(p.name, p.annotation.name);
    }
  }
  const observe = (name: string, t: ParamFact): void => {
    if (!params.has(name)) return;
    params.set(name, constrain(params.get(name)!, t));
  };
  walkBlock(fn.body, params, new Set<string>(), { observe });
  const out = new Map<string, Primitive>();
  for (const [k, v] of params) {
    if (v !== 'unknown' && v !== 'conflict') out.set(k, v);
  }
  return out;
}

/** Infer the return primitive of a function: intersect the static type of
 *  every `return X` expression. Returns undefined if any path is unknown. */
export function inferReturnPrimitive(
  fn: P.FunctionExpr,
  staticTypeOf: (e: P.Expr) => 'number' | 'string' | 'boolean' | 'unknown',
): Primitive | undefined {
  const returns: ParamFact[] = [];
  function walk(stat: P.Stat): void {
    switch (stat.type) {
      case 'Return':
        if (stat.values.length === 1) {
          returns.push(staticTypeOf(stat.values[0]!));
        } else if (stat.values.length === 0) {
          returns.push('unknown');
        } else {
          returns.push('unknown');
        }
        return;
      case 'Block':
        for (const s of stat.body) walk(s);
        return;
      case 'If':
        walk(stat.thenBody);
        if (stat.elseBody) walk(stat.elseBody);
        return;
      case 'While':
      case 'Repeat':
      case 'For':
      case 'ForIn':
        walk(stat.body);
        return;
      case 'LocalFunction':
      case 'Function':
        // Nested functions have their own returns.
        return;
      default:
        return;
    }
  }
  for (const s of fn.body.body) walk(s);
  if (returns.length === 0) return undefined;
  const first = returns[0];
  if (first === 'unknown' || first === 'conflict') return undefined;
  for (const r of returns.slice(1)) {
    if (r !== first) return undefined;
  }
  return first;
}
