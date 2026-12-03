// Pre-pass: identify Luau `local x = ...` declarations whose target is
// never reassigned in its enclosing scope. Those can emit as `const` in
// TS; the rest stay `let`. Output is a WeakSet<LocalStat>.
//
// "Reassign" = direct `x = …` (AssignStat with `x` in vars) or compound
// assign (`x += y`). Property-write `x.foo = bar` does NOT count.

import type * as P from '../parser/index.js';

interface ScopeInfo {
  declared: Map<string, P.LocalStat>;
  /** All LocalStats declared in this scope (a single name may be shadowed in the same block). */
  allStats: P.LocalStat[];
  /** Names reassigned while already declared in this scope. */
  reassigned: Set<string>;
  /** Names reassigned BEFORE any local declaration of that name in this scope (outer mutations). */
  outerReassigned: Set<string>;
}

function visitBlockBuildScope(block: P.BlockStat, scope: ScopeInfo, results: WeakSet<P.LocalStat>): void {
  // First, walk all statements of this block (linear) into the scope.
  for (const stat of block.body) {
    walkStat(stat, scope, results);
  }
}

function newScope(): ScopeInfo {
  return { declared: new Map(), allStats: [], reassigned: new Set(), outerReassigned: new Set() };
}

function recordReassign(scope: ScopeInfo, name: string): void {
  if (scope.declared.has(name)) {
    scope.reassigned.add(name);
  } else {
    scope.outerReassigned.add(name);
  }
}

function propagateOuter(parent: ScopeInfo, child: ScopeInfo): void {
  for (const r of child.outerReassigned) {
    recordReassign(parent, r);
  }
}

function finalize(scope: ScopeInfo, results: WeakSet<P.LocalStat>): void {
  for (const stat of scope.allStats) {
    if (stat.vars.every((v) => !scope.reassigned.has(v.name))) {
      results.add(stat);
    }
  }
}

function walkExpr(expr: P.Expr, scope: ScopeInfo, results: WeakSet<P.LocalStat>): void {
  if (!expr) return;
  switch (expr.type) {
    case 'Function': {
      // Inline function expression (e.g. `Connect(function() … end)`).
      // Open a fresh inner scope. Any reassignments inside that touch
      // names NOT declared in the inner scope are closure mutations of
      // outer locals and propagate up.
      const inner = newScope();
      for (const a of expr.args ?? []) {
        inner.declared.set(a.name, null as unknown as P.LocalStat);
      }
      if (expr.body) visitBlockBuildScope(expr.body, inner, results);
      propagateOuter(scope, inner);
      finalize(inner, results);
      return;
    }
    case 'Call':
      walkExpr(expr.func, scope, results);
      for (const a of expr.args) walkExpr(a, scope, results);
      return;
    case 'IndexName':
      walkExpr(expr.expr, scope, results);
      return;
    case 'IndexExpr':
      walkExpr(expr.expr, scope, results);
      walkExpr(expr.index, scope, results);
      return;
    case 'Group':
      walkExpr(expr.expr, scope, results);
      return;
    case 'Binary':
      walkExpr(expr.left, scope, results);
      walkExpr(expr.right, scope, results);
      return;
    case 'Unary':
      walkExpr(expr.expr, scope, results);
      return;
    case 'IfElse':
      walkExpr(expr.condition, scope, results);
      walkExpr(expr.trueExpr, scope, results);
      walkExpr(expr.falseExpr, scope, results);
      return;
    case 'Table':
      for (const item of expr.items) {
        if (item.key) walkExpr(item.key, scope, results);
        if (item.value) walkExpr(item.value, scope, results);
      }
      return;
    case 'InterpString':
      for (const e of expr.expressions) walkExpr(e, scope, results);
      return;
    case 'TypeAssertion':
      walkExpr(expr.expr, scope, results);
      return;
    default:
      return;
  }
}

function walkStat(stat: P.Stat, scope: ScopeInfo, results: WeakSet<P.LocalStat>): void {
  switch (stat.type) {
    case 'Local': {
      // Walk RHS values before declaring LHS so `local x = f()` where `f()`
      // mutates outer `x` propagates to the outer binding.
      for (const val of stat.values) walkExpr(val, scope, results);
      scope.allStats.push(stat);
      for (const v of stat.vars) {
        if (scope.declared.has(v.name)) {
          // Same-scope shadow emits an assignment to the existing binding.
          scope.reassigned.add(v.name);
        }
        scope.declared.set(v.name, stat);
      }
      return;
    }
    case 'Expr':
      walkExpr(stat.expr, scope, results);
      return;
    case 'Return':
      for (const v of stat.values) walkExpr(v, scope, results);
      return;
    case 'Assign': {
      for (const target of stat.vars) {
        if (target.type === 'Local') {
          recordReassign(scope, target.name);
        }
        walkExpr(target, scope, results);
      }
      for (const v of stat.values) walkExpr(v, scope, results);
      return;
    }
    case 'CompoundAssign': {
      if (stat.var.type === 'Local') recordReassign(scope, stat.var.name);
      walkExpr(stat.var, scope, results);
      walkExpr(stat.value, scope, results);
      return;
    }
    case 'If': {
      walkExpr(stat.condition, scope, results);
      const innerThen = newScope();
      if (stat.thenBody.type === 'Block') visitBlockBuildScope(stat.thenBody, innerThen, results);
      else walkStat(stat.thenBody, innerThen, results);
      propagateOuter(scope, innerThen);
      finalize(innerThen, results);
      if (stat.elseBody) {
        const innerElse = newScope();
        if (stat.elseBody.type === 'Block') visitBlockBuildScope(stat.elseBody, innerElse, results);
        else walkStat(stat.elseBody, innerElse, results);
        propagateOuter(scope, innerElse);
        finalize(innerElse, results);
      }
      return;
    }
    case 'While':
    case 'Repeat': {
      walkExpr(stat.condition, scope, results);
      const inner = newScope();
      if (stat.body.type === 'Block') visitBlockBuildScope(stat.body, inner, results);
      else walkStat(stat.body, inner, results);
      propagateOuter(scope, inner);
      finalize(inner, results);
      return;
    }
    case 'For': {
      walkExpr(stat.from, scope, results);
      walkExpr(stat.to, scope, results);
      if (stat.step) walkExpr(stat.step, scope, results);
      const inner = newScope();
      inner.declared.set(stat.var.name, null as unknown as P.LocalStat);
      if (stat.body.type === 'Block') visitBlockBuildScope(stat.body, inner, results);
      else walkStat(stat.body, inner, results);
      propagateOuter(scope, inner);
      finalize(inner, results);
      return;
    }
    case 'ForIn': {
      for (const v of stat.values) walkExpr(v, scope, results);
      const inner = newScope();
      for (const v of stat.vars) inner.declared.set(v.name, null as unknown as P.LocalStat);
      if (stat.body.type === 'Block') visitBlockBuildScope(stat.body, inner, results);
      else walkStat(stat.body, inner, results);
      propagateOuter(scope, inner);
      finalize(inner, results);
      return;
    }
    case 'Block': {
      const inner = newScope();
      visitBlockBuildScope(stat, inner, results);
      propagateOuter(scope, inner);
      finalize(inner, results);
      return;
    }
    case 'LocalFunction': {
      // If a same-name local already exists in this scope, codegen emits an
      // assignment `f = function() {}` so the earlier binding cannot be `const`.
      if (scope.declared.has(stat.name.name)) {
        scope.reassigned.add(stat.name.name);
      } else {
        scope.declared.set(stat.name.name, null as unknown as P.LocalStat);
      }
      const inner = newScope();
      for (const a of stat.func.args ?? []) {
        inner.declared.set(a.name, null as unknown as P.LocalStat);
      }
      if (stat.func.body) visitBlockBuildScope(stat.func.body, inner, results);
      propagateOuter(scope, inner);
      finalize(inner, results);
      return;
    }
    case 'Function': {
      const inner = newScope();
      for (const a of stat.func.args ?? []) {
        inner.declared.set(a.name, null as unknown as P.LocalStat);
      }
      if (stat.func.body) visitBlockBuildScope(stat.func.body, inner, results);
      propagateOuter(scope, inner);
      finalize(inner, results);
      return;
    }
    default:
      return;
  }
}

/** Mark every Luau LocalStat that's never reassigned in its enclosing
 *  scope. Pre-pass run once per compile, before codegen. */
export function inferConstLocals(root: P.BlockStat): WeakSet<P.LocalStat> {
  const out = new WeakSet<P.LocalStat>();
  const scope = newScope();
  visitBlockBuildScope(root, scope, out);
  finalize(scope, out);
  return out;
}
