#!/usr/bin/env node
/**
 * 死安全函数静态守卫：防止「仅单测调用的假安全防线」混入核心安全/分类/归一化模块。
 *
 * 扫描目标：
 *   - server/tool-policy.ts
 *   - server/dlp.ts
 *   - server/channels/errors.ts
 *   - server/channels/card-renderer.ts
 *   - server/image-subagent.ts
 *
 * 判定准则（基于 TypeScript AST，无正则误判）：
 *   对目标模块中每个导出函数（`export [async] function <name>`、`export const <name> = (...) => ...`、
 *   `export { <name> }`、`export { <name> } from ...`），满足以下任一条件方为有效：
 *     1. 声明上方/同行带显式白名单注释 `@public-api`；
 *     2. 在生产源码（`index.server.ts` 及 `server/**\/*.ts`，排除定义文件自身与 `tests/`）
 *        存在至少 1 处真实非 import 的运行时引用或非 type-only 的转导出（`export { a } from ...`）；
 *     3. 在定义模块内部被至少 1 个已确认存在跨文件生产引用的活跃函数或导出表，
 *        沿调用链/顶层常量分发表真实引用到达（如仅为单测直测而导出的校验位辅助函数）。
 *   否则判定为「0 生产调用的死安全函数」，报错并以非零码退出。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

const root = resolve(new URL("..", import.meta.url).pathname);

const TARGET_MODULES = [
  "server/tool-policy.ts",
  "server/dlp.ts",
  "server/channels/errors.ts",
  "server/channels/card-renderer.ts",
  "server/image-subagent.ts",
];

const sourceCache = new Map();

function collectProductionFiles() {
  const files = [];
  const entry = join(root, "index.server.ts");
  if (existsSync(entry)) files.push(entry);

  const walk = (dir) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, item.name);
      if (item.isDirectory()) {
        if (item.name === "vendor" || item.name === "node_modules") continue;
        walk(fullPath);
      } else if (item.name.endsWith(".ts") && !item.name.endsWith(".d.ts")) {
        files.push(fullPath);
      }
    }
  };
  walk(join(root, "server"));
  return files;
}

function parseSource(filePath) {
  const cached = sourceCache.get(filePath);
  if (cached) return cached;
  const text = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const entry = { text, sf };
  sourceCache.set(filePath, entry);
  return entry;
}

function hasExportModifier(node) {
  return Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function hasPublicApiAnnotation(text, node) {
  if (!node) return false;
  const ranges = [
    ...(ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []),
    ...(ts.getTrailingCommentRanges(text, node.getEnd()) ?? []),
  ];
  for (const r of ranges) {
    const snippet = text.slice(r.pos, r.end);
    if (/@public-api\b/i.test(snippet)) return true;
  }
  return false;
}

function unwrapExpression(expr) {
  let cur = expr;
  while (cur) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isSatisfiesExpression(cur)
    ) {
      cur = cur.expression;
      continue;
    }
    break;
  }
  return cur;
}

function isFunctionLikeExpression(expr) {
  const inner = unwrapExpression(expr);
  return Boolean(inner && (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)));
}

function isRuntimeIdentifierReference(node) {
  if (!ts.isIdentifier(node)) return false;
  const parent = node.parent;
  if (!parent) return false;

  // Skip import/export declarations and type-only syntax
  let cur = parent;
  while (cur) {
    if (
      ts.isImportDeclaration(cur) ||
      ts.isImportClause(cur) ||
      ts.isImportSpecifier(cur) ||
      ts.isNamespaceImport(cur) ||
      ts.isExportDeclaration(cur) ||
      ts.isTypeNode(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeAliasDeclaration(cur) ||
      ts.isTypeParameterDeclaration(cur)
    ) {
      return false;
    }
    cur = cur.parent;
  }

  // Skip declaration names themselves
  if (ts.isFunctionDeclaration(parent) && parent.name === node) return false;
  if (ts.isFunctionExpression(parent) && parent.name === node) return false;
  if (ts.isClassDeclaration(parent) && parent.name === node) return false;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return false;
  if (ts.isParameter(parent) && parent.name === node) return false;
  if (ts.isVariableDeclaration(parent) && parent.name === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isLabeledStatement(parent) && parent.label === node) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  if (ts.isExportSpecifier(parent)) return false;

  return true;
}

/** Resolve relative module specifier from `fromFile` to an existing absolute file path. */
function resolveRelativeModuleFile(fromFile, specifier) {
  if (!specifier || !specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, base.replace(/\.js$/i, ".ts"), join(base, "index.ts")];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/** Resolve relative import/export specifier from `fromFile` to an absolute repo path if it points to a target module. */
function resolveImportToTarget(fromFile, specifier, targetSet) {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, base.replace(/\.js$/i, ".ts")];
  for (const c of candidates) {
    if (targetSet.has(c)) return c;
  }
  return null;
}

/**
 * Determine whether `symbolName` exported from `moduleAbsPath` is a function
 * (following local `export { ... }` and chained `export { ... } from ...` re-exports).
 */
function isExportedFunctionInFile(moduleAbsPath, symbolName, visited = new Set()) {
  const key = `${moduleAbsPath}#${symbolName}`;
  if (visited.has(key) || !existsSync(moduleAbsPath)) return false;
  visited.add(key);

  const { sf } = parseSource(moduleAbsPath);
  const localFunctions = new Set();
  const importedSources = new Map(); // localName -> { sourceAbs, origName }

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && !stmt.importClause?.isTypeOnly) {
      const sourceAbs = resolveRelativeModuleFile(moduleAbsPath, stmt.moduleSpecifier.text);
      const bindings = stmt.importClause?.namedBindings;
      if (sourceAbs && bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (el.isTypeOnly) continue;
          importedSources.set(el.name.text, {
            sourceAbs,
            origName: (el.propertyName ?? el.name).text,
          });
        }
      }
      continue;
    }

    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      localFunctions.add(stmt.name.text);
      if (hasExportModifier(stmt) && stmt.name.text === symbolName) return true;
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && isFunctionLikeExpression(decl.initializer)) {
          localFunctions.add(decl.name.text);
          if (hasExportModifier(stmt) && decl.name.text === symbolName) return true;
        }
      }
    }
  }

  for (const stmt of sf.statements) {
    if (!ts.isExportDeclaration(stmt) || stmt.isTypeOnly) continue;
    if (!stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) continue;
    const fromAbs =
      stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
        ? resolveRelativeModuleFile(moduleAbsPath, stmt.moduleSpecifier.text)
        : null;
    for (const el of stmt.exportClause.elements) {
      if (el.isTypeOnly) continue;
      if (el.name.text !== symbolName) continue;
      const origName = (el.propertyName ?? el.name).text;
      if (fromAbs) {
        return isExportedFunctionInFile(fromAbs, origName, visited);
      }
      if (localFunctions.has(origName)) return true;
      const imported = importedSources.get(origName);
      if (imported) {
        return isExportedFunctionInFile(imported.sourceAbs, imported.origName, visited);
      }
      return false;
    }
  }

  return false;
}

/**
 * Scan every production file and collect verified cross-file runtime usages of exported symbols
 * from TARGET_MODULES. Handles named imports, aliased imports (`import { a as b }`),
 * namespace imports (`import * as mod; mod.a`), local import+re-export (`import { a }; export { a }`),
 * and direct re-exports (`export { a } from ...`).
 */
function buildCrossFileUsageIndex(prodFiles, targetAbsPaths) {
  const targetSet = new Set(targetAbsPaths);
  // Map<targetAbsPath, Map<exportName, Set<callerRelPath>>>
  const usageMap = new Map();
  for (const abs of targetAbsPaths) {
    usageMap.set(abs, new Map());
  }

  const recordUsage = (targetAbs, exportName, callerAbs) => {
    const byName = usageMap.get(targetAbs);
    if (!byName) return;
    let callers = byName.get(exportName);
    if (!callers) {
      callers = new Set();
      byName.set(exportName, callers);
    }
    callers.add(relative(root, callerAbs));
  };

  for (const filePath of prodFiles) {
    const { sf } = parseSource(filePath);

    // localIdentifier -> { targetAbs, exportName }
    const namedImports = new Map();
    // namespaceIdentifier -> targetAbs
    const namespaceImports = new Map();

    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        if (stmt.importClause?.isTypeOnly) continue;
        const targetAbs = resolveImportToTarget(filePath, stmt.moduleSpecifier.text, targetSet);
        if (!targetAbs || targetAbs === filePath) continue;

        const bindings = stmt.importClause?.namedBindings;
        if (!bindings) continue;
        if (ts.isNamespaceImport(bindings)) {
          namespaceImports.set(bindings.name.text, targetAbs);
        } else if (ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (el.isTypeOnly) continue;
            const exportName = (el.propertyName ?? el.name).text;
            const localName = el.name.text;
            namedImports.set(localName, { targetAbs, exportName });
          }
        }
        continue;
      }

      // Direct re-export: `export { a, b as c } from "./target.ts"`
      if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const targetAbs = resolveImportToTarget(filePath, stmt.moduleSpecifier.text, targetSet);
        if (!targetAbs || targetAbs === filePath) continue;
        if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            if (el.isTypeOnly) continue;
            const exportName = (el.propertyName ?? el.name).text;
            recordUsage(targetAbs, exportName, filePath);
          }
        }
      }
    }

    if (namedImports.size === 0 && namespaceImports.size === 0) continue;

    // Local import + re-export: `import { a } from "./target.ts"; export { a };`
    for (const stmt of sf.statements) {
      if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const localName = (el.propertyName ?? el.name).text;
          const mapped = namedImports.get(localName);
          if (mapped) {
            recordUsage(mapped.targetAbs, mapped.exportName, filePath);
          }
        }
      }
    }

    const visit = (node) => {
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const nsTarget = namespaceImports.get(node.expression.text);
        if (nsTarget) {
          recordUsage(nsTarget, node.name.text, filePath);
        }
      } else if (isRuntimeIdentifierReference(node)) {
        const mapped = namedImports.get(node.text);
        if (mapped) {
          recordUsage(mapped.targetAbs, mapped.exportName, filePath);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return usageMap;
}

/**
 * Analyze exported functions (function declarations, exported const arrow/function expressions,
 * local `export { fn }`, and re-exported `export { a } from ...`) together with the full
 * intra-module reference graph covering functions AND top-level constant objects/dispatch tables.
 */
function analyzeModule(absPath) {
  const { text, sf } = parseSource(absPath);
  const exportedFunctions = [];
  const exportedFunctionNames = new Set();
  const exportedTopLevelSymbols = []; // { exportName, localName } including exported const objects/tables
  const allFunctions = new Map(); // localName -> { declNode, stmtNode }
  const allTopLevelSymbols = new Map(); // localName -> { kind: "fn" | "var", node }
  const importedValues = new Map(); // localName -> { sourceAbs, origName }

  const addExportedFunction = (entry) => {
    if (exportedFunctionNames.has(entry.name)) return;
    exportedFunctionNames.add(entry.name);
    exportedFunctions.push(entry);
  };

  // Pass 1: collect all top-level imports, function declarations, and variable declarations
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && !stmt.importClause?.isTypeOnly) {
      const sourceAbs = resolveRelativeModuleFile(absPath, stmt.moduleSpecifier.text);
      const bindings = stmt.importClause?.namedBindings;
      if (sourceAbs && bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (el.isTypeOnly) continue;
          importedValues.set(el.name.text, {
            sourceAbs,
            origName: (el.propertyName ?? el.name).text,
          });
        }
      }
      continue;
    }

    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      allFunctions.set(name, { declNode: stmt, stmtNode: stmt });
      allTopLevelSymbols.set(name, { kind: "fn", node: stmt });
      if (hasExportModifier(stmt)) {
        const { line } = sf.getLineAndCharacterOfPosition(stmt.getStart(sf));
        addExportedFunction({
          name,
          localName: name,
          line: line + 1,
          publicApi: hasPublicApiAnnotation(text, stmt),
          kind: "export function",
        });
        exportedTopLevelSymbols.push({ exportName: name, localName: name });
      }
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      const isExported = hasExportModifier(stmt);
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        allTopLevelSymbols.set(name, { kind: "var", node: decl });
        if (decl.initializer && isFunctionLikeExpression(decl.initializer)) {
          allFunctions.set(name, { declNode: decl, stmtNode: stmt });
          if (isExported) {
            const { line } = sf.getLineAndCharacterOfPosition(decl.getStart(sf));
            addExportedFunction({
              name,
              localName: name,
              line: line + 1,
              publicApi: hasPublicApiAnnotation(text, stmt) || hasPublicApiAnnotation(text, decl),
              kind: "export const",
            });
          }
        }
        if (isExported) {
          exportedTopLevelSymbols.push({ exportName: name, localName: name });
        }
      }
    }
  }

  // Pass 2: collect `export { fn }` and `export { a } from ...` ExportDeclarations
  for (const stmt of sf.statements) {
    if (!ts.isExportDeclaration(stmt) || stmt.isTypeOnly) continue;
    if (!stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) continue;

    const fromAbs =
      stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
        ? resolveRelativeModuleFile(absPath, stmt.moduleSpecifier.text)
        : null;

    for (const el of stmt.exportClause.elements) {
      if (el.isTypeOnly) continue;
      const origName = (el.propertyName ?? el.name).text;
      const exportName = el.name.text;
      const { line } = sf.getLineAndCharacterOfPosition(el.getStart(sf));

      if (fromAbs) {
        if (isExportedFunctionInFile(fromAbs, origName)) {
          addExportedFunction({
            name: exportName,
            localName: null,
            line: line + 1,
            publicApi: hasPublicApiAnnotation(text, stmt) || hasPublicApiAnnotation(text, el),
            kind: "export { ... } from",
          });
        }
        continue;
      }

      // Local `export { origName [as exportName] }`
      if (allTopLevelSymbols.has(origName)) {
        exportedTopLevelSymbols.push({ exportName, localName: origName });
      }
      const localFn = allFunctions.get(origName);
      if (localFn) {
        addExportedFunction({
          name: exportName,
          localName: origName,
          line: line + 1,
          publicApi:
            hasPublicApiAnnotation(text, stmt) ||
            hasPublicApiAnnotation(text, el) ||
            hasPublicApiAnnotation(text, localFn.stmtNode) ||
            hasPublicApiAnnotation(text, localFn.declNode),
          kind: "export { ... }",
        });
        continue;
      }

      const imported = importedValues.get(origName);
      if (imported && isExportedFunctionInFile(imported.sourceAbs, imported.origName)) {
        addExportedFunction({
          name: exportName,
          localName: null,
          line: line + 1,
          publicApi: hasPublicApiAnnotation(text, stmt) || hasPublicApiAnnotation(text, el),
          kind: "export { ... }",
        });
      }
    }
  }

  // Build intra-module reference graph across functions AND top-level constant objects/dispatch tables:
  // symbolName -> Set<referencedTopLevelSymbolName>
  const intraRefs = new Map();
  for (const [symName, sym] of allTopLevelSymbols.entries()) {
    const refs = new Set();
    const visit = (node) => {
      if (isRuntimeIdentifierReference(node) && allTopLevelSymbols.has(node.text) && node.text !== symName) {
        refs.add(node.text);
      }
      ts.forEachChild(node, visit);
    };
    if (sym.kind === "fn" && sym.node.body) {
      visit(sym.node.body);
    } else if (sym.kind === "var" && sym.node.initializer) {
      visit(sym.node.initializer);
    }
    intraRefs.set(symName, refs);
  }

  return { exportedFunctions, exportedTopLevelSymbols, intraRefs };
}

/** Compute shortest path from any live root symbol in `liveRootNames` to every reachable intra-module symbol. */
function computeReachableFromLiveRoots(liveRootNames, intraRefs) {
  const paths = new Map(); // symName -> string[] (root -> ... -> symName)
  const queue = [];
  for (const rootName of liveRootNames) {
    if (paths.has(rootName)) continue;
    paths.set(rootName, [rootName]);
    queue.push(rootName);
  }
  while (queue.length > 0) {
    const current = queue.shift();
    const currentPath = paths.get(current);
    const callees = intraRefs.get(current);
    if (!callees) continue;
    for (const callee of callees) {
      if (!paths.has(callee)) {
        paths.set(callee, [...currentPath, callee]);
        queue.push(callee);
      }
    }
  }
  return paths;
}

const targetAbsPaths = TARGET_MODULES.map((rel) => resolve(root, rel));
const prodFiles = collectProductionFiles();
const usageIndex = buildCrossFileUsageIndex(prodFiles, targetAbsPaths);

let totalExported = 0;
let crossFileLive = 0;
let intraModuleLive = [];
let publicApiAllowed = [];
const deadFunctions = [];

for (const absPath of targetAbsPaths) {
  const relPath = relative(root, absPath);
  if (!existsSync(absPath)) {
    console.error(`✖ 目标安全模块不存在：${relPath}`);
    process.exit(1);
  }

  const { exportedFunctions, exportedTopLevelSymbols, intraRefs } = analyzeModule(absPath);
  const byName = usageIndex.get(absPath) ?? new Map();

  const liveRoots = [];
  for (const sym of exportedTopLevelSymbols) {
    const callers = byName.get(sym.exportName);
    if (callers && callers.size > 0) {
      liveRoots.push(sym.localName);
    }
  }
  const reachablePaths = computeReachableFromLiveRoots(liveRoots, intraRefs);

  for (const fn of exportedFunctions) {
    totalExported += 1;
    const callers = byName.get(fn.name);
    if (callers && callers.size > 0) {
      crossFileLive += 1;
      continue;
    }
    if (fn.publicApi) {
      publicApiAllowed.push(`${relPath}:${fn.line} ${fn.name}`);
      continue;
    }
    const chain = fn.localName ? reachablePaths.get(fn.localName) : null;
    if (chain && chain.length > 1) {
      intraModuleLive.push(`${relPath}:${fn.line} ${fn.name} (可达链: ${chain.join(" -> ")})`);
      continue;
    }
    deadFunctions.push({ relPath, line: fn.line, name: fn.name, kind: fn.kind });
  }
}

if (deadFunctions.length > 0) {
  console.error("✖ 发现 0 生产调用的死安全/分类/归一化导出函数（严禁仅单测调用的假防线）：");
  for (const item of deadFunctions) {
    console.error(`  - ${item.relPath}:${item.line}  ${item.kind} ${item.name}`);
  }
  console.error("请接入真实生产调用链路、删除死代码，或仅对显式公开契约标注 // @public-api。");
  process.exit(1);
}

const details = [`跨文件生产引用 ${crossFileLive} 个`];
if (intraModuleLive.length > 0) {
  details.push(`模块内活跃调用链可达 ${intraModuleLive.length} 个`);
}
if (publicApiAllowed.length > 0) {
  details.push(`@public-api 白名单 ${publicApiAllowed.length} 个`);
}

console.log(
  `✔ 死安全函数守卫通过：已扫描 ${TARGET_MODULES.length} 个模块共 ${totalExported} 个导出函数（${details.join("，")}）`,
);
for (const entry of intraModuleLive) {
  console.log(`  · 模块内活跃可达：${entry}`);
}
for (const entry of publicApiAllowed) {
  console.log(`  · @public-api：${entry}`);
}
