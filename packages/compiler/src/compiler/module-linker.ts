// compileProject()が使う静的module linker。入口から相対importを辿り、ASTの
// bindingをmodule固有名へ変更してから一つのprogramへ連結する。対象は小規模な
// .js/.jsx/.ts/.tsx moduleで、外部moduleとViteの資源importは生成moduleへ渡す。
// 相対資源の指定子は入口moduleのディレクトリー基準へ書き直す。

import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import generateImport from '@babel/generator'
import { parse } from '@babel/parser'
import type { NodePath } from '@babel/traverse'
import traverseImport from '@babel/traverse'
import * as t from '@babel/types'
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'
import { withCompileDiagnostic, type DiagnosticOrigin } from '../diagnostics.ts'
import { stripAuthoringImports } from './authoring-import.ts'
import { stripTypeScript } from './strip-typescript.ts'

const traverse =
  (traverseImport as unknown as { default?: typeof traverseImport }).default ?? traverseImport
const generate =
  (generateImport as unknown as { default?: typeof generateImport }).default ?? generateImport

interface ImportSpec {
  source: string
  defaultLocal: string | null
  named: { imported: string; local: string }[]
}

interface ExternalImportSpec {
  statement: t.ImportDeclaration
  resourcePath: string | null
  usedLocals: Set<string>
}

interface ModuleRecord {
  filePath: string
  source: string
  ast: t.File
  imports: ImportSpec[]
  externalImports: ExternalImportSpec[]
  resourceDependencies: Set<string>
  externalStatements: string[]
  exports: Map<string, string>
  ownNames: string[]
  importNames: Set<string>
  state: 'unvisited' | 'visiting' | 'done'
  moduleIndex: number
}

type SourceTransform = (source: string, filePath: string) => string

export interface LinkedProject {
  source: string
  supportStatements: string[]
  supportNames: Set<string>
  /** 相対moduleを含むか。SSRでは補助宣言を要求ごとのrender内へ配置する。 */
  hasRelativeModule: boolean
  /** 外部moduleとViteの資源import。compilerのAST解析へ入れず生成moduleへ残す。 */
  externalImports: string[]
  /** compileProject()の利用側が相対moduleを監視できる絶対pathの一覧。 */
  dependencies: string[]
  /** 連結後ソースの範囲と元モジュールの対応。診断位置の復元に使う。 */
  origins: DiagnosticOrigin[]
}

function compileError(message: string): Error {
  return new Error(`compile: ${message} (scope limit)`)
}

function parseModule(filePath: string, source: string): ModuleRecord {
  try {
    return parseModuleUnchecked(filePath, source)
  } catch (error) {
    throw withCompileDiagnostic(error, { filePath, source })
  }
}

function parseModuleUnchecked(filePath: string, source: string): ModuleRecord {
  let ast: t.File
  try {
    ast = parse(source, {
      sourceType: 'module',
      plugins: ['typescript', 'jsx'],
    })
  } catch (error) {
    throw new Error(
      `compile: failed to parse module "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  stripTypeScript(ast)
  stripAuthoringImports(ast)

  const imports: ImportSpec[] = []
  const externalImports: ExternalImportSpec[] = []
  const resourceDependencies = new Set<string>()
  const exports = new Map<string, string>()
  const ownNames: string[] = []
  const ownNameSet = new Set<string>()
  const importNames = new Set<string>()

  const addOwnName = (name: string): void => {
    if (ownNameSet.has(name) || importNames.has(name)) {
      throw compileError(`duplicate top-level binding "${name}" in module "${filePath}"`)
    }
    ownNameSet.add(name)
    ownNames.push(name)
  }

  const addImportName = (name: string): void => {
    if (ownNameSet.has(name) || importNames.has(name)) {
      throw compileError(`duplicate top-level binding "${name}" in module "${filePath}"`)
    }
    importNames.add(name)
  }

  const addExport = (exportName: string, localName: string): void => {
    if (exports.has(exportName)) {
      throw compileError(`duplicate export "${exportName}" in module "${filePath}"`)
    }
    exports.set(exportName, localName)
  }

  const checkConstDeclaration = (declaration: t.VariableDeclaration): void => {
    if (declaration.kind !== 'const') {
      throw compileError(
        `module "${filePath}" only supports top-level function declarations and const declarations`,
      )
    }
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== 'Identifier' || !declarator.init) {
        throw compileError(
          `module "${filePath}" only supports initialized const declarations with simple names`,
        )
      }
      const stateCall = findModuleStateCall(declarator.init)
      if (stateCall) {
        const isSharedState =
          (stateCall === 'signal' && isSharedSignalDeclarator(declarator)) ||
          (stateCall === 'derived' && isSharedDerivedDeclarator(declarator))
        if (!isSharedState) {
          throw compileError(
            `module "${filePath}" cannot declare module-scope ${stateCall}() state`,
          )
        }
      }
      addOwnName(declarator.id.name)
    }
  }

  const localNameFromNode = (node: t.Identifier | t.StringLiteral): string =>
    node.type === 'Identifier' ? node.name : node.value

  for (const statement of ast.program.body) {
    if (statement.type === 'ImportDeclaration') {
      if (statement.importKind === 'type') {
        throw compileError(`type-only imports are not supported in module "${filePath}"`)
      }
      const source = statement.source.value
      const isRelative = source.startsWith('./') || source.startsWith('../')
      const resourcePath = isRelative ? resolveResource(source, filePath) : null
      const isResource = resourcePath !== null
      if (isRelative && !isResource && statement.specifiers.length === 0) {
        throw compileError(`side-effect imports are not supported in module "${filePath}"`)
      }
      const spec: ImportSpec = {
        source,
        defaultLocal: null,
        named: [],
      }
      for (const specifier of statement.specifiers) {
        if (specifier.type === 'ImportNamespaceSpecifier') {
          if (!isRelative || isResource) {
            addImportName(specifier.local.name)
            continue
          }
          throw compileError(`namespace imports are not supported in module "${filePath}"`)
        }
        if (specifier.type === 'ImportDefaultSpecifier') {
          if (spec.defaultLocal) {
            throw compileError(`duplicate default import in module "${filePath}"`)
          }
          spec.defaultLocal = specifier.local.name
          addImportName(specifier.local.name)
          continue
        }
        if (specifier.importKind === 'type') {
          throw compileError(`type-only imports are not supported in module "${filePath}"`)
        }
        const imported = localNameFromNode(specifier.imported)
        spec.named.push({ imported, local: specifier.local.name })
        addImportName(specifier.local.name)
      }
      if (!isRelative || isResource) {
        externalImports.push({ statement, resourcePath, usedLocals: new Set() })
        if (resourcePath) resourceDependencies.add(resourcePath)
      } else {
        if (statement.specifiers.length === 0) {
          throw compileError(`side-effect imports are not supported in module "${filePath}"`)
        }
        imports.push(spec)
      }
      continue
    }

    if (statement.type === 'ExportNamedDeclaration') {
      if (statement.exportKind === 'type' || statement.source) {
        throw compileError(`re-exports and type exports are not supported in module "${filePath}"`)
      }
      if (statement.declaration?.type === 'FunctionDeclaration') {
        if (!statement.declaration.id) {
          throw compileError(
            `anonymous exported functions are not supported in module "${filePath}"`,
          )
        }
        addOwnName(statement.declaration.id.name)
        addExport(statement.declaration.id.name, statement.declaration.id.name)
      } else if (statement.declaration?.type === 'VariableDeclaration') {
        checkConstDeclaration(statement.declaration)
        for (const declarator of statement.declaration.declarations) {
          const name = (declarator.id as t.Identifier).name
          addExport(name, name)
        }
      } else if (statement.declaration) {
        throw compileError(`only function and const exports are supported in module "${filePath}"`)
      } else {
        for (const specifier of statement.specifiers) {
          if (specifier.type !== 'ExportSpecifier') {
            throw compileError(`export namespace is not supported in module "${filePath}"`)
          }
          const local = localNameFromNode(specifier.local)
          const exported = localNameFromNode(specifier.exported)
          if (importNames.has(local)) {
            throw compileError(`re-exports are not supported in module "${filePath}"`)
          }
          addExport(exported, local)
        }
      }
      continue
    }

    if (statement.type === 'ExportDefaultDeclaration') {
      if (statement.declaration.type === 'FunctionDeclaration') {
        if (!statement.declaration.id) {
          throw compileError(
            `anonymous default functions are not supported in module "${filePath}"`,
          )
        }
        addOwnName(statement.declaration.id.name)
        addExport('default', statement.declaration.id.name)
      } else if (statement.declaration.type === 'Identifier') {
        addExport('default', statement.declaration.name)
      } else {
        throw compileError(`default export expressions are not supported in module "${filePath}"`)
      }
      continue
    }

    if (statement.type === 'FunctionDeclaration') {
      if (!statement.id)
        throw compileError(`anonymous functions are not supported in module "${filePath}"`)
      if (!hasRenderCall(statement)) {
        const stateCall = findModuleStateCall(statement)
        if (stateCall) {
          throw compileError(
            `module helper "${statement.id.name}" cannot call ${stateCall}() state`,
          )
        }
      }
      addOwnName(statement.id.name)
      continue
    }

    if (statement.type === 'VariableDeclaration') {
      checkConstDeclaration(statement)
      continue
    }

    throw compileError(
      `top-level statement "${statement.type}" is not supported in module "${filePath}"`,
    )
  }

  for (const name of importNames) {
    if (ownNameSet.has(name)) {
      throw compileError(`duplicate top-level binding "${name}" in module "${filePath}"`)
    }
  }

  for (const [exportName, localName] of exports) {
    if (!ownNameSet.has(localName)) {
      throw compileError(
        `export "${exportName}" in module "${filePath}" must refer to a local declaration`,
      )
    }
  }

  // ADR-0073: import()はブラウザーだけで読み込むmoduleのために、部品関数の中でだけ受理する。
  // 補助関数とmodule直下はビルド時実行とSSRで評価されうるため拒否する。部品内でも描画時に
  // 評価する位置は、compileSourceが生成後の式から拒否する。指定子はViteが静的に分割できる
  // 文字列に限る。Babel 8はimport()をImportExpressionとして返し、旧形式のCallExpressionは
  // 解析経路が異なるため従来どおり拒否する。
  traverse(ast, {
    CallExpression(path: NodePath<t.CallExpression>) {
      if (path.node.callee.type === 'Import') {
        throw compileError(`dynamic import is not supported in module "${filePath}"`)
      }
    },
    ImportExpression(path: NodePath<t.ImportExpression>) {
      const loc = path.node.loc
      if (path.node.options || staticSpecifier(path.node.source) === null) {
        throw Object.assign(
          compileError(`dynamic import requires one string literal specifier in "${filePath}"`),
          { loc },
        )
      }
      const statement = path.findParent((parent) => parent.parentPath?.isProgram() ?? false)?.node
      const declaration =
        statement?.type === 'ExportNamedDeclaration' ||
        statement?.type === 'ExportDefaultDeclaration'
          ? statement.declaration
          : statement
      if (declaration?.type !== 'FunctionDeclaration' || !hasRenderCall(declaration)) {
        throw Object.assign(
          compileError(
            `dynamic import is only supported in component event handlers, onMount, effect, and use actions in "${filePath}"`,
          ),
          { loc },
        )
      }
    },
    // 生成moduleのimport.meta.urlは元ファイルではなく仮想moduleの位置を指す。相対pathの
    // new URL()は開発時も構築時も別の場所を読むため、黙って誤ったURLを作らず、元ファイルから
    // 解決される`?url`・`?worker`のimportへ誘導する。
    NewExpression(path: NodePath<t.NewExpression>) {
      const [specifier, base] = path.node.arguments
      const value = specifier ? staticSpecifier(specifier) : null
      if (
        path.node.callee.type === 'Identifier' &&
        path.node.callee.name === 'URL' &&
        value !== null &&
        isRelativeSpecifier(value) &&
        base?.type === 'MemberExpression' &&
        base.object.type === 'MetaProperty' &&
        base.object.meta.name === 'import' &&
        base.property.type === 'Identifier' &&
        base.property.name === 'url'
      ) {
        throw Object.assign(
          compileError(
            `new URL() with a relative path and import.meta.url is not supported in "${filePath}"; import the file with ?url or ?worker instead`,
          ),
          { loc: path.node.loc },
        )
      }
    },
  })

  return {
    filePath,
    source,
    ast,
    imports,
    externalImports,
    resourceDependencies,
    externalStatements: [],
    exports,
    ownNames,
    importNames,
    state: 'unvisited',
    moduleIndex: -1,
  }
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function resolveResource(specifier: string, fromFile: string): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null
  const resourceSpecifier = specifier.split(/[?#]/, 1)[0] ?? specifier
  const extension = path.extname(resourceSpecifier)
  const hasQuery = resourceSpecifier !== specifier
  if (
    !hasQuery &&
    (extension === '' ||
      extension === '.js' ||
      extension === '.jsx' ||
      extension === '.ts' ||
      extension === '.tsx')
  ) {
    return null
  }
  const resourcePath = path.resolve(path.dirname(fromFile), resourceSpecifier)
  if (!isFile(resourcePath)) {
    throw compileError(`cannot resolve resource import "${specifier}" from "${fromFile}"`)
  }
  return resourcePath
}

// 生成moduleの相対指定子は入口moduleのディレクトリーを基準とする。依存moduleの資源importや
// 動的importをそのまま連結すると、`components/`内の`./card.css`が入口の隣を指すため、
// 書いたファイルの位置から書き直す。`?url`や`?worker`はViteの解釈に使うため保持する。
function rebaseRelativeSpecifier(
  specifier: string,
  fromFile: string,
  entryDirectory: string,
): string {
  const pathPart = specifier.split(/[?#]/, 1)[0] ?? specifier
  const relative = path
    .relative(entryDirectory, path.resolve(path.dirname(fromFile), pathPart))
    .split(path.sep)
    .join('/')
  return `${relative.startsWith('../') ? '' : './'}${relative}${specifier.slice(pathPart.length)}`
}

function staticSpecifier(node: t.Node): string | null {
  if (node.type === 'StringLiteral') return node.value
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? null
  }
  return null
}

function isRelativeSpecifier(specifier: string): boolean {
  return specifier.startsWith('./') || specifier.startsWith('../')
}

function findModuleStateCall(node: t.Node): string | null {
  let stateCall: string | null = null
  const clone = t.cloneNode(node, true)
  const statement: t.Statement =
    node.type === 'FunctionDeclaration'
      ? (clone as t.FunctionDeclaration)
      : t.expressionStatement(clone as t.Expression)
  const wrapper = t.file(t.program([statement]))
  traverse(wrapper, {
    CallExpression(path: NodePath<t.CallExpression>) {
      const callee = path.node.callee
      if (callee.type === 'Identifier' && (callee.name === 'signal' || callee.name === 'derived')) {
        stateCall = callee.name
        path.stop()
      }
    },
  })
  return stateCall
}

function isContextDeclarator(declarator: t.VariableDeclarator): boolean {
  const init = declarator.init
  return (
    declarator.id.type === 'Identifier' &&
    init?.type === 'CallExpression' &&
    init.callee.type === 'Identifier' &&
    (init.callee.name === 'createContext' || init.callee.name === 'createAsyncContext') &&
    init.arguments.length === 1 &&
    init.arguments[0]?.type !== 'SpreadElement'
  )
}

function isSharedSignalDeclarator(declarator: t.VariableDeclarator): boolean {
  const init = declarator.init
  return (
    declarator.id.type === 'Identifier' &&
    init?.type === 'CallExpression' &&
    init.callee.type === 'Identifier' &&
    init.callee.name === 'signal' &&
    init.arguments.length === 1 &&
    init.arguments[0]?.type !== 'SpreadElement'
  )
}

function isSharedDerivedDeclarator(declarator: t.VariableDeclarator): boolean {
  const init = declarator.init
  const argument = init?.type === 'CallExpression' ? init.arguments[0] : null
  return (
    declarator.id.type === 'Identifier' &&
    init?.type === 'CallExpression' &&
    init.callee.type === 'Identifier' &&
    init.callee.name === 'derived' &&
    init.arguments.length === 1 &&
    argument?.type === 'ArrowFunctionExpression' &&
    argument.params.length === 0 &&
    argument.body.type !== 'BlockStatement'
  )
}

function isSharedStateDeclarator(declarator: t.VariableDeclarator): boolean {
  return isSharedSignalDeclarator(declarator) || isSharedDerivedDeclarator(declarator)
}

function resolveModule(fromFile: string, specifier: string): string {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    throw compileError(`non-relative import "${specifier}" is not supported yet`)
  }
  const base = path.resolve(path.dirname(fromFile), specifier)
  const candidates = [base, `${base}.tsx`, `${base}.ts`, `${base}.jsx`, `${base}.js`]
  for (const candidate of candidates) {
    if (!isFile(candidate)) continue
    if (!/\.(?:[jt]sx?)$/.test(candidate)) {
      throw compileError(`module "${candidate}" must use .js, .jsx, .ts, or .tsx`)
    }
    return candidate
  }
  throw compileError(`cannot resolve relative import "${specifier}" from "${fromFile}"`)
}

function loadModule(
  filePath: string,
  records: Map<string, ModuleRecord>,
  transformSource?: SourceTransform,
): ModuleRecord {
  const existing = records.get(filePath)
  if (existing) return existing
  let source: string
  try {
    source = readFileSync(filePath, 'utf8')
  } catch (error) {
    throw withCompileDiagnostic(
      new Error(
        `compile: failed to read module "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      ),
      { filePath, source: '' },
    )
  }
  const record = parseModule(filePath, transformSource ? transformSource(source, filePath) : source)
  records.set(filePath, record)
  return record
}

function hasRenderCall(fn: t.FunctionDeclaration): boolean {
  return fn.body.body.some(
    (statement) =>
      (statement.type === 'ReturnStatement' &&
        (statement.argument?.type === 'JSXElement' ||
          statement.argument?.type === 'JSXFragment')) ||
      (statement.type === 'ExpressionStatement' &&
        statement.expression.type === 'CallExpression' &&
        statement.expression.callee.type === 'Identifier' &&
        statement.expression.callee.name === 'render'),
  )
}

function generatedName(record: ModuleRecord, sourceName: string): string {
  return `IrisM${record.moduleIndex}_${sourceName}`
}

function renameModuleBindings(
  record: ModuleRecord,
  dependencies: Map<string, ModuleRecord>,
  entryDirectory: string,
): void {
  try {
    renameModuleBindingsUnchecked(record, dependencies, entryDirectory)
  } catch (error) {
    throw withCompileDiagnostic(error, { filePath: record.filePath, source: record.source })
  }
}

function renameModuleBindingsUnchecked(
  record: ModuleRecord,
  dependencies: Map<string, ModuleRecord>,
  entryDirectory: string,
): void {
  const ownRenames = new Map(record.ownNames.map((name) => [name, generatedName(record, name)]))
  const importRenames = new Map<string, string>()

  for (const spec of record.imports) {
    const dependencyPath = resolveModule(record.filePath, spec.source)
    const dependency = dependencies.get(dependencyPath)
    if (!dependency) {
      throw compileError(`internal module graph entry is missing for "${dependencyPath}"`)
    }
    if (spec.defaultLocal) {
      const target = dependency.exports.get('default')
      if (!target) {
        throw compileError(
          `module "${dependency.filePath}" has no default export for import in "${record.filePath}"`,
        )
      }
      importRenames.set(spec.defaultLocal, generatedName(dependency, target))
    }
    for (const item of spec.named) {
      const target = dependency.exports.get(item.imported)
      if (!target) {
        throw compileError(
          `module "${dependency.filePath}" has no export "${item.imported}" for import in "${record.filePath}"`,
        )
      }
      importRenames.set(item.local, generatedName(dependency, target))
    }
  }

  let foundProgramPath: NodePath<t.Program> | null = null
  traverse(record.ast, {
    Program(path: NodePath<t.Program>) {
      foundProgramPath = path
      path.stop()
    },
  })
  if (!foundProgramPath) {
    throw compileError(`failed to inspect module scope for "${record.filePath}"`)
  }
  const programPath = foundProgramPath as NodePath<t.Program>
  programPath.scope.crawl()

  for (const external of record.externalImports) {
    for (const specifier of external.statement.specifiers) {
      const localName = specifier.local.name
      const binding = programPath.scope.getBinding(localName)
      if ((binding?.referencePaths.length ?? 0) === 0) continue
      const outputName = generatedName(record, localName)
      external.usedLocals.add(outputName)
      importRenames.set(localName, outputName)
    }
  }

  for (const [sourceName, outputName] of ownRenames) {
    programPath.scope.rename(sourceName, outputName)
  }
  for (const [sourceName, outputName] of importRenames) {
    programPath.scope.crawl()
    if (!programPath.scope.getOwnBinding(sourceName)) {
      throw compileError(`import binding "${sourceName}" was not found in "${record.filePath}"`)
    }
    programPath.scope.rename(sourceName, outputName)
  }

  record.externalStatements = []
  for (const external of record.externalImports) {
    if (external.resourcePath) {
      const specifier = rebaseRelativeSpecifier(
        external.statement.source.value,
        record.filePath,
        entryDirectory,
      )
      // 入口moduleの指定子は変わらないため、元の引用符を保つ。
      if (specifier !== external.statement.source.value) {
        external.statement.source = t.stringLiteral(specifier)
      }
    }
    if (external.statement.specifiers.length === 0) {
      record.externalStatements.push(generate(external.statement, { comments: false }).code)
      continue
    }
    external.statement.specifiers = external.statement.specifiers.filter((specifier) =>
      external.usedLocals.has(specifier.local.name),
    )
    if (external.statement.specifiers.length > 0) {
      record.externalStatements.push(generate(external.statement, { comments: false }).code)
    }
  }

  // Babelのscope.renameは通常のIdentifier参照を変更するが、JSX tagはparser版や
  // binding形状によってreferencePathsに入らないことがある。component名だけは
  // JSXのopening/closing両方をbinding表で補正し、未解決tagがhost要素へ化けるのを
  // 防ぐ。
  const jsxRenames = new Map<string, string>([...ownRenames, ...importRenames])
  traverse(record.ast, {
    JSXOpeningElement(path: NodePath<t.JSXOpeningElement>) {
      const name = path.get('name')
      if (!name.isJSXIdentifier()) return
      const next = jsxRenames.get(name.node.name)
      if (next && /^[A-Z]/.test(name.node.name)) name.node.name = next
    },
    JSXClosingElement(path: NodePath<t.JSXClosingElement>) {
      const name = path.get('name')
      if (!name.isJSXIdentifier()) return
      const next = jsxRenames.get(name.node.name)
      if (next && /^[A-Z]/.test(name.node.name)) name.node.name = next
    },
    // ADR-0073: 動的importの相対指定子も資源importと同じく入口基準へ書き直す。
    ImportExpression(path: NodePath<t.ImportExpression>) {
      const specifier = staticSpecifier(path.node.source)
      if (specifier === null || !isRelativeSpecifier(specifier)) return
      const rebased = rebaseRelativeSpecifier(specifier, record.filePath, entryDirectory)
      if (rebased !== specifier) path.node.source = t.stringLiteral(rebased)
    },
  })

  const body: t.Statement[] = []
  for (const statement of record.ast.program.body) {
    if (statement.type === 'ImportDeclaration') continue
    if (statement.type === 'ExportNamedDeclaration') {
      if (statement.declaration) body.push(statement.declaration as t.Statement)
      continue
    }
    if (statement.type === 'ExportDefaultDeclaration') {
      if (statement.declaration.type === 'FunctionDeclaration') {
        body.push(statement.declaration)
      }
      continue
    }
    body.push(statement)
  }
  record.ast.program.body = body
}

function linkGraph(
  entryPath: string,
  transformSource?: SourceTransform,
): { entry: ModuleRecord; order: ModuleRecord[] } {
  const records = new Map<string, ModuleRecord>()
  const order: ModuleRecord[] = []
  const visit = (filePath: string, stack: string[]): ModuleRecord => {
    const record = loadModule(filePath, records, transformSource)
    if (record.state === 'visiting') {
      const cycle = [...stack, filePath].join(' -> ')
      throw withCompileDiagnostic(
        compileError(`circular module dependency is not supported: ${cycle}`),
        {
          filePath: record.filePath,
          source: record.source,
        },
      )
    }
    if (record.state === 'done') return record
    record.state = 'visiting'
    for (const spec of record.imports) {
      try {
        visit(resolveModule(record.filePath, spec.source), [...stack, record.filePath])
      } catch (error) {
        throw withCompileDiagnostic(error, { filePath: record.filePath, source: record.source })
      }
    }
    record.state = 'done'
    record.moduleIndex = order.length
    order.push(record)
    return record
  }
  const entry = visit(entryPath, [])
  const dependencies = new Map(order.map((record) => [record.filePath, record]))
  for (const record of order) renameModuleBindings(record, dependencies, path.dirname(entryPath))
  return { entry, order }
}

export function linkProject(entryPath: string, transformSource?: SourceTransform): LinkedProject {
  const absoluteEntry = path.resolve(entryPath)
  if (!isFile(absoluteEntry)) {
    throw withCompileDiagnostic(compileError(`entry module "${absoluteEntry}" does not exist`), {
      filePath: absoluteEntry,
      source: '',
    })
  }
  if (!/\.(?:[jt]sx?)$/.test(absoluteEntry)) {
    throw withCompileDiagnostic(
      compileError(`entry module "${absoluteEntry}" must use .js, .jsx, .ts, or .tsx`),
      {
        filePath: absoluteEntry,
        source: '',
      },
    )
  }

  const { order } = linkGraph(absoluteEntry, transformSource)
  const sourceParts: string[] = []
  const origins: DiagnosticOrigin[] = []
  const supportStatements: string[] = []
  const supportNames = new Set<string>()
  const hasRelativeModule = order.some((record) => record.filePath !== absoluteEntry)
  const externalImports: string[] = []
  const dependencies = new Set<string>()

  for (const record of order) {
    // 束縛の改名などで桁がずれるため、診断時は中間ソースから元の位置を引く。
    const generated = generate(
      record.ast,
      { comments: false, retainLines: true, sourceMaps: true, sourceFileName: record.filePath },
      record.source,
    )
    const generatedStart = sourceParts.length === 0 ? 0 : sourceParts.join('\n').length + 1
    sourceParts.push(generated.code)
    origins.push({
      generatedStart,
      generatedEnd: generatedStart + generated.code.length,
      filePath: record.filePath,
      source: record.source,
      originalPosition(line, column) {
        if (!generated.map) return
        return originalPositionFor(new TraceMap(generated.map), { line, column })
      },
    })
    externalImports.push(...record.externalStatements)
    dependencies.add(record.filePath)
    for (const resourcePath of record.resourceDependencies) dependencies.add(resourcePath)
    for (const statement of record.ast.program.body) {
      if (statement.type === 'FunctionDeclaration' && !hasRenderCall(statement)) {
        supportStatements.push(generate(statement, { comments: false }).code)
        if (statement.id) supportNames.add(statement.id.name)
      } else if (statement.type === 'VariableDeclaration') {
        const supportDeclarators = statement.declarations.filter(
          (declarator) => !isContextDeclarator(declarator) && !isSharedStateDeclarator(declarator),
        )
        if (supportDeclarators.length > 0) {
          const supportStatement = t.variableDeclaration(statement.kind, supportDeclarators)
          supportStatements.push(generate(supportStatement, { comments: false }).code)
        }
        for (const declarator of supportDeclarators) {
          if (declarator.id.type === 'Identifier') supportNames.add(declarator.id.name)
        }
      }
    }
  }

  return {
    source: sourceParts.join('\n'),
    supportStatements,
    supportNames,
    hasRelativeModule,
    externalImports: [...new Set(externalImports)],
    dependencies: [...dependencies],
    origins,
  }
}
