// Parse syntax only: no TS program or type checker. Include type edges unless
// --runtime was requested, including type-only specifiers in named imports.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { modules } from './package-files.mjs';

function isTypeOnly(node) {
  const clause = ts.isImportDeclaration(node) ? node.importClause : node;
  if (!clause || clause.name) return !!clause?.isTypeOnly;
  const bindings = clause.namedBindings ?? clause.exportClause;
  return (
    clause.isTypeOnly ||
    (bindings?.elements?.length && bindings.elements.every((item) => item.isTypeOnly))
  );
}

function dependencies(root, file, runtimeOnly) {
  const text = readFileSync(join(root, file), 'utf8');
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const deps = new Set();
  function collect(node) {
    let source;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (!runtimeOnly || !isTypeOnly(node)) source = node.moduleSpecifier;
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      source = node.arguments[0];
    } else if (!runtimeOnly && ts.isImportTypeNode(node)) {
      source = node.argument.literal;
    }
    if (source && ts.isStringLiteralLike(source) && source.text.startsWith('.')) {
      deps.add(join(dirname(file), source.text.replace(/\.js$/, '.ts')));
    }
    ts.forEachChild(node, collect);
  }
  collect(tree);
  return deps;
}

export function findCycles(root, files, runtimeOnly) {
  const graph = new Map(files.map((file) => [file, dependencies(root, file, runtimeOnly)]));
  const cycles = [];
  const state = new Map();
  const stack = [];
  function visit(node) {
    state.set(node, 1);
    stack.push(node);
    for (const dep of graph.get(node)) {
      if (!graph.has(dep)) continue;
      if (state.get(dep) === 1) cycles.push([...stack.slice(stack.indexOf(dep)), dep].join(' → '));
      else if (!state.has(dep)) visit(dep);
    }
    stack.pop();
    state.set(node, 2);
  }
  for (const file of files) if (!state.has(file)) visit(file);
  return cycles;
}

if (import.meta.main) {
  const runtimeOnly = process.argv.includes('--runtime');
  const root = resolve(import.meta.dirname, '..');
  const files = modules(root);
  const cycles = findCycles(root, files, runtimeOnly);
  const label = runtimeOnly ? 'runtime' : 'all';
  if (cycles.length) {
    console.error(`import cycles (${label} imports):\n${cycles.join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log(`no import cycles among ${files.length} modules (${label} imports)`);
  }
}
