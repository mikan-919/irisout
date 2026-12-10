// JSX ツリーを深さ優先で辿り、宣言・マーカーを ctx に積みながらフラットな
// HTML テンプレートソース(ビルド時実行用)を組み立てる。
//
// M1 スコープ: 単一コンポーネント(子コンポーネント参照は scope-limit error)、
// signal()/derived() 宣言、テキストマーカーのみ。属性・ハンドラ・条件分岐・
// リストは M2/M4/M5 で追加する。
//
// ADR-0008: コンポーネントは「変数ゾーン(const)→ UIゾーン(render())→
// 動きゾーン(function宣言)」の3構造で書く。ADR-0063でreturn JSXも受理する。
// 返却記法ではfunction宣言とライフサイクル処理を返却前へ置ける。
// ハンドラはfunction宣言への識別子参照かUI内のinline arrowで書く。

import type { NodePath } from '@babel/traverse'
import type * as t from '@babel/types'
import {
  attrBindingKind,
  cleanJSXText,
  escapeTemplateText,
  innerTemplateSource,
  renderStaticAttrs,
  type StaticAttr,
} from '../template.ts'
import {
  analyzeActionBody,
  analyzeExpr,
  analyzeHandlerBody,
  analyzeHandlerExpr,
  analyzeEffectBody,
  analyzeMountBody,
} from './analyze.ts'
import type {
  CompilerState,
  ContextId,
  ContextValue,
  ConditionalMarker,
  ContentPart,
  DeclId,
  ActionDecl,
  AttrBinding,
  EffectDecl,
  ListMarker,
  LocalDecl,
  MarkerId,
  MountDecl,
  ResolveUpdateCall,
  StructuralUnitBody,
  TextMarker,
} from './state.ts'
import { assignOutputName, declKey, nextMarkerId, toDeclId } from './state.ts'

export interface RenderOutput {
  declStatements: string[]
  instrumentedDeclStatements: string[]
}

type JSXChild =
  | t.JSXText
  | t.JSXExpressionContainer
  | t.JSXElement
  | t.JSXFragment
  | t.JSXSpreadChild

const htmlVoidElements = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
])

function resolveContextId(ctx: CompilerState, keyPath: NodePath<t.Expression>): ContextId | null {
  if (!keyPath.isIdentifier()) return null
  const binding = keyPath.scope.getBinding(keyPath.node.name)
  if (!binding || binding.path.node.type !== 'VariableDeclarator') return null
  const start = binding.path.node.start
  if (start == null) return null
  return ctx.contextIdByKey.get(`${start}:${binding.identifier.name}`) ?? null
}

export interface ContextProvider {
  key: ContextId
  valuePath: NodePath<t.Expression>
}

function resolveContextProviderExpression(
  ctx: CompilerState,
  expression: NodePath<t.Expression>,
): ContextProvider | null {
  if (!expression.isCallExpression()) return null
  const callee = expression.node.callee
  if (callee.type !== 'Identifier' || callee.name !== 'provideContext') return null
  const args = expression.get('arguments')
  if (args.length !== 2 || !args[0]!.isExpression() || !args[1]!.isExpression()) {
    throw new Error(
      'compile: provideContext() takes a context key and one value expression (scope limit)',
    )
  }
  const key = resolveContextId(ctx, args[0] as NodePath<t.Expression>)
  if (!key) {
    throw new Error(
      'compile: provideContext() key must be a createContext()/createAsyncContext() binding (scope limit)',
    )
  }
  return { key, valuePath: args[1] as NodePath<t.Expression> }
}

export function resolveContextProvider(
  ctx: CompilerState,
  stmt: NodePath<t.Statement>,
): ContextProvider | null {
  if (!stmt.isExpressionStatement()) return null
  const expression = stmt.get('expression')
  return resolveContextProviderExpression(ctx, expression as NodePath<t.Expression>)
}

// 動きゾーン(render後)の function宣言テーブル。ハンドラの識別子参照を
// この表で解決する(ADR-0008)。render の1パス中だけ有効な一時状態なので
// ctx には積まず、renderElement/collectAttrs へ引数で渡す。
export type HandlerFns = Map<string, NodePath<t.FunctionDeclaration>>

// `onMount`はルートcomponentの動きゾーンに置くcallbackだけを受理する。
// 構造unitへインライン化されるcomponentではinline-components.tsが明示的に
// 拒否するため、ここでNodePathを保持して後段で1回だけ解析する。
export type MountHooks = NodePath<t.ArrowFunctionExpression>[]
export type EffectHooks = NodePath<t.ArrowFunctionExpression>[]

function emitSignal(
  ctx: CompilerState,
  instanceId: number,
  declaratorStart: number,
  naturalName: string,
  rendered: string,
  sourceRendered: string,
  out: RenderOutput,
): DeclId {
  const { id, outputName } = ensureRootDeclIdentity(
    ctx,
    instanceId,
    declaratorStart,
    naturalName,
    'signal',
  )
  // 出力: プレーン変数(ADR-0006) -- signal() ラッパーは出力に現れない。
  out.declStatements.push(`let ${outputName} = ${rendered};`)
  // ビルド時実行専用: registry 検証のため本物の signal() を declId 付きで呼ぶ。
  out.instrumentedDeclStatements.push(
    `const ${outputName} = signal(${sourceRendered}, ${JSON.stringify(id)});`,
  )
  return id
}

function emitDerived(
  ctx: CompilerState,
  instanceId: number,
  declaratorStart: number,
  naturalName: string,
  argPath: NodePath<t.Expression>,
  out: RenderOutput,
): DeclId {
  if (!argPath.isArrowFunctionExpression() || argPath.node.params.length !== 0) {
    throw new Error(
      'compile: derived() must be called with a zero-arg concise arrow function `() => expr` (scope limit)',
    )
  }
  const bodyPath = argPath.get('body')
  if (bodyPath.isBlockStatement()) {
    throw new Error(
      'compile: derived() body must be a single expression, not a block (scope limit)',
    )
  }

  const { id, outputName } = ensureRootDeclIdentity(
    ctx,
    instanceId,
    declaratorStart,
    naturalName,
    'derived',
  )

  const { deps, rendered, sourceRendered } = analyzeExpr(
    ctx,
    bodyPath as NodePath<t.Expression>,
    instanceId,
  )
  ctx.derivedDeps.set(id, deps)
  // ADR-0006: root signal の update_* がこの式で再計算する(codegen.ts 参照)。
  ctx.derivedRecompute.set(id, rendered)

  // 出力: 初回値をその場で計算するプレーン変数。
  out.declStatements.push(`let ${outputName} = ${rendered};`)
  out.instrumentedDeclStatements.push(
    `const ${outputName} = derived(() => (${sourceRendered}), ${JSON.stringify(id)});`,
  )
  return id
}

function ensureRootDeclIdentity(
  ctx: CompilerState,
  instanceId: number,
  declaratorStart: number,
  naturalName: string,
  kind: 'signal' | 'derived' | 'collection',
): { id: DeclId; outputName: string } {
  const key = declKey(instanceId, declaratorStart, naturalName)
  const id =
    ctx.declIdByKey.get(key) ?? toDeclId(`decl_${instanceId}_${declaratorStart}_${naturalName}`)
  const existingKind = ctx.declKind.get(id)
  if (existingKind && existingKind !== kind) {
    throw new Error(`compile: declaration "${naturalName}" changes kind during analysis`)
  }
  ctx.declIdByKey.set(key, id)
  ctx.declKind.set(id, kind)
  const outputName = ctx.declOutputName.get(id) ?? assignOutputName(ctx, naturalName, id)
  return { id, outputName }
}

function prepareRootDeclaration(
  ctx: CompilerState,
  stmt: NodePath<t.Statement>,
  instanceId: number,
): void {
  const { kind, naturalName, declaratorStart } = parseSignalDeclStatement(stmt, true)
  ensureRootDeclIdentity(ctx, instanceId, declaratorStart, naturalName, kind)
}

interface ParsedSignalDecl {
  kind: 'signal' | 'derived'
  naturalName: string
  declaratorStart: number
  argPath: NodePath<t.Expression>
}

// `const x = signal(...)` / `const x = derived(...)` の形を検証し、
// emitSignal/emitDerived(ルート・ローカル共通)が要る材料を取り出す純関数。
// ctx を触らない ― root/local どちらの宣言ゾーンからも共有する
// (same-file-component-composition: 構造ユニットのローカル宣言も同じ形)。
function parseSignalDeclStatement(stmt: NodePath<t.Statement>, rootZone = false): ParsedSignalDecl {
  // ルートの変数ゾーンは通常のconstも受理する(ADR-0074)。構造unitの本体は従来どおり。
  const scopeLimit = Object.assign(
    new Error(
      rootZone
        ? 'compile: before render(), only `const name = value`, `signal()`, and `derived()` declarations are supported (scope limit)'
        : 'compile: only top-level `signal()`/`derived()` declarations are supported in this milestone (scope limit)',
    ),
    { loc: stmt.node.loc },
  )
  if (!stmt.isVariableDeclaration() || stmt.node.declarations.length !== 1) {
    throw scopeLimit
  }
  const declarator = stmt.node.declarations[0]!
  const init = declarator.init
  if (
    init?.type !== 'CallExpression' ||
    init.callee.type !== 'Identifier' ||
    (init.callee.name !== 'signal' && init.callee.name !== 'derived')
  ) {
    throw scopeLimit
  }

  // 分割代入宣言子(`const [a] = signal(0)` 等)は無検証キャストで素通り
  // するとビルド時実行の生 ReferenceError になる。ここで明示拒否する。
  if (declarator.id.type !== 'Identifier') {
    throw new Error(
      'compile: destructuring signal()/derived() declarations are not supported (scope limit)',
    )
  }

  const args = stmt.get('declarations.0.init.arguments') as NodePath<t.Expression>[]
  if (init.callee.name === 'signal' && args.length !== 1) {
    throw new Error('compile: signal() takes exactly one initial value')
  }
  if (init.callee.name === 'derived' && args.length !== 1) {
    throw new Error(`compile: ${init.callee.name}() takes exactly one argument`)
  }
  return {
    kind: init.callee.name,
    naturalName: declarator.id.name,
    declaratorStart: declarator.start!,
    argPath: args[0]!,
  }
}

// ADR-0074: render()より前の通常のconstは、部品instanceの生成時に一度だけ評価する
// 完成した値(ADR-0008/0011の変数ゾーン)として扱う。signal()/derived()と
// context以外の`const name = expr`を返し、それ以外の宣言は従来の検査へ渡す。
function plainConstDeclarator(stmt: NodePath<t.Statement>): NodePath<t.VariableDeclarator> | null {
  if (!stmt.isVariableDeclaration() || stmt.node.kind !== 'const') return null
  if (stmt.node.declarations.length !== 1) return null
  const declarator = stmt.get('declarations')[0]!
  const init = declarator.node.init
  if (declarator.node.id.type !== 'Identifier' || !init) return null
  if (
    init.type === 'CallExpression' &&
    init.callee.type === 'Identifier' &&
    (init.callee.name === 'signal' || init.callee.name === 'derived')
  ) {
    return null
  }
  return declarator
}

function processPlainConst(
  ctx: CompilerState,
  declarator: NodePath<t.VariableDeclarator>,
  instanceId: number,
  out: RenderOutput,
): void {
  const initPath = declarator.get('init') as NodePath<t.Expression>
  // 関数はUIより前の「動き」になる(ADR-0008)。render()後のfunction宣言へ誘導する。
  if (
    initPath.isArrowFunctionExpression() ||
    initPath.isFunctionExpression() ||
    initPath.isClassExpression()
  ) {
    throw Object.assign(
      new Error(
        'compile: functions before render() are not supported; declare them with function after render() (scope limit)',
      ),
      { loc: declarator.node.loc },
    )
  }
  const { deps, rendered, sourceRendered } = analyzeExpr(ctx, initPath, instanceId)
  // 生成時の値を固定すると状態の変更に追随しない。状態から計算する値はderivedで宣言する。
  if (deps.size > 0) {
    throw Object.assign(
      new Error(
        'compile: a const before render() cannot read signal() or derived() state; use derived() for values computed from state (scope limit)',
      ),
      { loc: initPath.node.loc },
    )
  }
  const name = (declarator.node.id as t.Identifier).name
  out.declStatements.push(`const ${name} = ${rendered};`)
  out.instrumentedDeclStatements.push(`const ${name} = ${sourceRendered};`)
}

function processDeclarationStatement(
  ctx: CompilerState,
  stmt: NodePath<t.Statement>,
  instanceId: number,
  out: RenderOutput,
): void {
  const { kind, naturalName, declaratorStart, argPath } = parseSignalDeclStatement(stmt, true)
  if (kind === 'signal') {
    const { rendered, sourceRendered } = analyzeExpr(ctx, argPath, instanceId)
    emitSignal(ctx, instanceId, declaratorStart, naturalName, rendered, sourceRendered, out)
  } else {
    emitDerived(ctx, instanceId, declaratorStart, naturalName, argPath, out)
  }
}

// same-file-component-composition: 構造ユニット(list item/conditional
// branch)へインライン化されたコンポーネントの変数ゾーン宣言(CONTEXT.md
// 「ローカルsignal」)。ルートの emitSignal/emitDerived と違い、
// out.declStatements/instrumentedDeclStatements へは一切書かない ―
// 構造ユニットの中身は初期HTMLに焼き込まれない(空のコンテナのまま mount
// 時に populate される、design.md D5)ため、ビルド時実行の対象にもならない。
// generateFactory(codegen.ts)がこの戻り値を factory 内の `let` として出す。
function emitLocalSignal(
  ctx: CompilerState,
  instanceId: number,
  declaratorStart: number,
  naturalName: string,
  rendered: string,
  sourceRendered: string,
): LocalDecl {
  const id = toDeclId(`decl_${instanceId}_${declaratorStart}_${naturalName}`)
  ctx.declIdByKey.set(declKey(instanceId, declaratorStart, naturalName), id)
  ctx.declKind.set(id, 'signal')
  ctx.localDeclIds.add(id)
  const outputName = assignOutputName(ctx, naturalName, id)
  return { id, kind: 'signal', outputName, rendered, sourceRendered }
}

function emitLocalDerived(
  ctx: CompilerState,
  instanceId: number,
  declaratorStart: number,
  naturalName: string,
  argPath: NodePath<t.Expression>,
): LocalDecl {
  if (!argPath.isArrowFunctionExpression() || argPath.node.params.length !== 0) {
    throw new Error(
      'compile: derived() must be called with a zero-arg concise arrow function `() => expr` (scope limit)',
    )
  }
  const bodyPath = argPath.get('body')
  if (bodyPath.isBlockStatement()) {
    throw new Error(
      'compile: derived() body must be a single expression, not a block (scope limit)',
    )
  }

  const id = toDeclId(`decl_${instanceId}_${declaratorStart}_${naturalName}`)
  ctx.declIdByKey.set(declKey(instanceId, declaratorStart, naturalName), id)
  ctx.declKind.set(id, 'derived')
  ctx.localDeclIds.add(id)
  const outputName = assignOutputName(ctx, naturalName, id)

  const { deps, rendered, sourceRendered } = analyzeExpr(
    ctx,
    bodyPath as NodePath<t.Expression>,
    instanceId,
  )
  ctx.derivedDeps.set(id, deps)
  ctx.derivedRecompute.set(id, rendered)
  return { id, kind: 'derived', outputName, rendered, sourceRendered }
}

export function processLocalDeclarationStatement(
  ctx: CompilerState,
  stmt: NodePath<t.Statement>,
  instanceId: number,
): LocalDecl {
  const { kind, naturalName, declaratorStart, argPath } = parseSignalDeclStatement(stmt)
  if (kind === 'signal') {
    const { rendered, sourceRendered } = analyzeExpr(ctx, argPath, instanceId)
    return emitLocalSignal(ctx, instanceId, declaratorStart, naturalName, rendered, sourceRendered)
  }
  return emitLocalDerived(ctx, instanceId, declaratorStart, naturalName, argPath)
}

// JSXText/式の子の連なりを、1回の textContent 置換で更新するアトミックな
// ユニットとして扱う:マーカーを登録し、ビルド時実行向けの内側テンプレート
// ソース(read call を保った sourceRendered 版)を返す。
function buildTextMarker(
  ctx: CompilerState,
  runPaths: NodePath<t.JSXText | t.JSXExpressionContainer>[],
  instanceId: number,
): { markerId: MarkerId; sourceInner: string } {
  const id = nextMarkerId(ctx)
  const outputParts: ContentPart[] = []
  const sourceParts: ContentPart[] = []
  const deps = new Set<DeclId>()
  for (const p of runPaths) {
    if (p.isJSXText()) {
      const text = cleanJSXText(p.node.value)
      outputParts.push({ type: 'text', value: text })
      sourceParts.push({ type: 'text', value: text })
    } else if (p.isJSXExpressionContainer()) {
      const exprPath = p.get('expression')
      if (exprPath.isJSXEmptyExpression()) continue
      const {
        deps: exprDeps,
        rendered,
        sourceRendered,
      } = analyzeExpr(ctx, exprPath as NodePath<t.Expression>, instanceId)
      outputParts.push({ type: 'expr', code: rendered })
      // ビルド時実行で初期 HTML に焼き込まれる式値のみ HTML エスケープする
      // (escape-initial-html design D1)。出力側(textContent 用の rendered)は
      // HTML を解釈しないのでエスケープ不要 ― ADR-0004: 出力を膨らませない。
      sourceParts.push({ type: 'expr', code: `__esc__(${sourceRendered})` })
      for (const d of exprDeps) deps.add(d)
    }
  }
  ctx.markers.push({ id, kind: 'text', contentParts: outputParts })
  ctx.markerDeps.set(id, deps)
  return { markerId: id, sourceInner: innerTemplateSource(sourceParts) }
}

interface HandlerAttr {
  eventName: string
  rendered: string
  finalize: (resolveUpdateCall: ResolveUpdateCall) => string
  writeDeclIds: Set<DeclId>
  directCollectionWriteDeclIds: Set<DeclId>
  param: string | null
  async: boolean
  sourceStart: number
}

interface HandlerBody {
  /** 第1仮引数(イベントオブジェクト)の authored 名。なければ null。 */
  param: string | null
  /** authored handlerがasync関数またはasync arrowか。 */
  async: boolean
  /** 単一式(inline arrow の式本体)、またはブロック本体の文配列(design D1)。 */
  body: NodePath<t.Expression> | NodePath<t.Statement>[]
}

// ADR-0009 質問1: 第1仮引数(単純な識別子)のみ受理し、authored 名を返す。
// 分割代入・第2引数以降は初回スコープ外として scope limit で拒否する。
function resolveHandlerParam(params: NodePath<t.Node>[], attrName: string): string | null {
  if (params.length === 0) return null
  if (params.length > 1) {
    throw new Error(`compile: handler "${attrName}" only supports a single parameter (scope limit)`)
  }
  const first = params[0]!
  if (!first.isIdentifier()) {
    throw new Error(
      `compile: handler "${attrName}" destructured parameters are not supported yet (scope limit)`,
    )
  }
  return first.node.name
}

// ホスト要素の属性を「ハンドラ / 静的 / 拒否」の3分岐で収集する
// (design.md 決定1)。on[A-Z]... はハンドラ、文字列リテラル値・値なし属性は
// 静的属性、式コンテナ値・namespaced 名・spread は scope limit で拒否する。
// ハンドラ属性値から、配線対象の本体(単一式 or 文配列)+第1引数名を取り出す
// (ADR-0009 D1)。inline arrow(UIゾーン内は許容)と、render 後方の
// function宣言への識別子参照(ADR-0008)の2形をサポートする。
function resolveHandlerBody(
  exprPath: NodePath<t.Expression>,
  attrName: string,
  handlerFns: HandlerFns,
): HandlerBody {
  if (exprPath.isArrowFunctionExpression()) {
    if (attrName === 'use' && exprPath.node.async) {
      throw compileErrorAtNode(
        'compile: use initialization must be synchronous (scope limit)',
        exprPath.node,
      )
    }
    const param = resolveHandlerParam(exprPath.get('params'), attrName)
    const bodyPath = exprPath.get('body')
    if (bodyPath.isBlockStatement()) {
      return {
        param,
        async: exprPath.node.async,
        body: bodyPath.get('body') as NodePath<t.Statement>[],
      }
    }
    return { param, async: exprPath.node.async, body: bodyPath as NodePath<t.Expression> }
  }
  if (exprPath.isIdentifier()) {
    // ADR-0008: 識別子参照の解決先は render() より後ろの function宣言に限る。
    // 変数ゾーンの arrow(const handler = ...)は handlerFns に入らないので
    // ここで弾かれる(=「UIより前の動き」の拒否)。未定義参照も同じ経路。
    const fn = handlerFns.get(exprPath.node.name)
    if (!fn) {
      throw new Error(
        `compile: handler "${attrName}" must reference a function declared after render() (scope limit)`,
      )
    }
    if (attrName === 'use' && fn.node.async) {
      throw compileErrorAtNode(
        'compile: use initialization must be synchronous (scope limit)',
        fn.node,
      )
    }
    if (attrName === 'use' && fn.node.generator) {
      throw compileErrorAtNode(
        'compile: generator function bodies are not supported yet (scope limit)',
        fn.node,
      )
    }
    const param = resolveHandlerParam(fn.get('params'), attrName)
    return {
      param,
      async: fn.node.async,
      body: fn.get('body.body') as NodePath<t.Statement>[],
    }
  }
  throw new Error(
    `compile: handler "${attrName}" must be an arrow function or a reference to one (scope limit)`,
  )
}

function compileErrorAtNode(message: string, node: t.Node): Error {
  const error = new Error(message)
  if (node.loc) Object.defineProperty(error, 'loc', { value: node.loc, configurable: true })
  return error
}

function collectAttrs(
  ctx: CompilerState,
  elementPath: NodePath<t.JSXElement>,
  instanceId: number,
  handlerFns: HandlerFns,
  skipAttrName?: string,
  svgElement = false,
): {
  handlerAttrs: HandlerAttr[]
  staticAttrs: StaticAttr[]
  actionAttr: HandlerBody | null
  dynamicAttrPaths: { name: string; exprPath: NodePath<t.Expression> }[]
} {
  const handlerAttrs: HandlerAttr[] = []
  const staticAttrs: StaticAttr[] = []
  const dynamicAttrPaths: { name: string; exprPath: NodePath<t.Expression> }[] = []
  let actionAttr: HandlerBody | null = null
  for (const attr of elementPath.get('openingElement').get('attributes')) {
    if (!attr.isJSXAttribute()) {
      // JSXSpreadAttribute({...props})は引き続き拒否する。
      throw compileErrorAtNode(
        'compile: host element attributes are not supported yet (scope limit)',
        attr.node,
      )
    }
    const attrName = attr.node.name
    // M5: リストアイテムの `key={...}` はkeyed reuseの索引専用で、host
    // 属性としては出力しない(design.md Decision 5)。
    if (skipAttrName && attrName.type === 'JSXIdentifier' && attrName.name === skipAttrName) {
      continue
    }
    const valueNode = attr.node.value
    if (attrName.type === 'JSXNamespacedName') {
      const namespace = attrName.namespace.name
      if (!svgElement || !['xlink', 'xml', 'xmlns'].includes(namespace)) {
        throw new Error(
          'compile: SVG namespace attributes are only supported on SVG elements (scope limit)',
        )
      }
      if (valueNode?.type !== 'StringLiteral') {
        throw new Error(
          `compile: SVG namespace attribute "${namespace}:{attrName.name.name}" must have a static string value (scope limit)`,
        )
      }
      staticAttrs.push({
        name: `${namespace}:${attrName.name.name}`,
        value: valueNode.value,
      })
      continue
    }
    // ADR-0011: `use={fn}` は第3分類(ハンドラ/静的のどちらでもない)。
    // 識別子参照・inline arrow の配線ルールはハンドラと同一(resolveHandlerBody
    // を流用)なので、resolveHandlerBody で本体を取り出すだけでよい。
    if (attrName.type === 'JSXIdentifier' && attrName.name === 'use') {
      if (actionAttr) {
        throw new Error('compile: an element can only have one `use` attribute (scope limit)')
      }
      if (valueNode?.type !== 'JSXExpressionContainer') {
        throw new Error('compile: `use` must be an expression (scope limit)')
      }
      const exprPath = attr.get('value.expression') as NodePath<t.Expression>
      actionAttr = resolveHandlerBody(exprPath, 'use', handlerFns)
      continue
    }
    if (attrName.type !== 'JSXIdentifier' || !/^on[A-Z]/.test(attrName.name)) {
      // ハンドラ以外: 属性名が JSXIdentifier で、値が文字列リテラルまたは
      // 値なしなら静的属性、式コンテナなら動的属性バインディング(ADR-0012)。
      // JSXNamespacedName は引き続き拒否する。
      if (attrName.type === 'JSXIdentifier' && valueNode == null) {
        staticAttrs.push({ name: attrName.name, valueless: true })
        continue
      }
      if (attrName.type === 'JSXIdentifier' && valueNode?.type === 'StringLiteral') {
        staticAttrs.push({ name: attrName.name, value: valueNode.value })
        continue
      }
      if (
        attrName.type === 'JSXIdentifier' &&
        valueNode?.type === 'JSXExpressionContainer' &&
        valueNode.expression.type !== 'JSXEmptyExpression'
      ) {
        dynamicAttrPaths.push({
          name: attrName.name,
          exprPath: attr.get('value.expression') as NodePath<t.Expression>,
        })
        continue
      }
      throw new Error('compile: host element attributes are not supported yet (scope limit)')
    }
    if (valueNode?.type !== 'JSXExpressionContainer') {
      throw new Error(`compile: handler "${attrName.name}" must be an expression (scope limit)`)
    }
    const exprPath = attr.get('value.expression') as NodePath<t.Expression>
    const { param, async: isAsync, body } = resolveHandlerBody(exprPath, attrName.name, handlerFns)
    const eventName = attrName.name.slice(2).toLowerCase()
    const analysis = Array.isArray(body)
      ? analyzeHandlerBody(ctx, body, instanceId)
      : analyzeHandlerExpr(ctx, body, instanceId)
    handlerAttrs.push({
      eventName,
      rendered: analysis.rendered,
      finalize: analysis.finalize,
      writeDeclIds: analysis.writeDeclIds,
      directCollectionWriteDeclIds: analysis.directCollectionWriteDeclIds,
      param,
      async: isAsync,
      sourceStart: analysis.sourceStart,
    })
  }
  return { handlerAttrs, staticAttrs, actionAttr, dynamicAttrPaths }
}

// design.md Decision 4/5: action本体の解析(ADR-0009の機械+ネストした関数への
// 再帰+返り値(update/destroy object を含む)の分離)を実行し、markerId に対して
// ctx.actions へ登録する。update の依存がある場合のみ、その依存を
// signal/derived の依存解決(ctx.markerDeps/ctx.markers)に相乗りさせる。
// destroy-only action は unmount の逆順 teardown だけを持ち、update 配線を
// 生成しない。
function registerAction(
  ctx: CompilerState,
  markerId: MarkerId,
  action: HandlerBody,
  instanceId: number,
  local = false,
): void {
  const { finalizeBody, hasResult, resultDeps, writeDeclIds, directCollectionWriteDeclIds } =
    analyzeActionBody(ctx, action.body, instanceId)
  if (!local) {
    // void actionも対象要素をmarker registryから取得する必要がある。
    // 返り値の有無をmarkerの有無と混同しない(ADR-0011)。
    ctx.markers.push({ id: markerId, kind: 'action' })
    const deps = ctx.markerDeps.get(markerId) ?? new Set<DeclId>()
    for (const dep of resultDeps) deps.add(dep)
    ctx.markerDeps.set(markerId, deps)
  }
  ctx.actions.push({
    markerId,
    elParam: action.param,
    finalizeBody,
    hasResult,
    resultDeps,
    writeDeclIds,
    directCollectionWriteDeclIds,
    bodySourceStart: Array.isArray(action.body)
      ? (action.body[0]?.node.start ?? 0)
      : (action.body.node.start ?? 0),
  })
}

interface RenderElementOpts {
  /** M5: この要素直下の `key` 属性を host 属性として出力しない(リストアイテムの root)。 */
  skipAttrName?: string
  /** 構造ユニットのテンプレート内を歩いているか。 */
  insideUnit?: boolean
  /** この位置から参照できる構造ユニットの局所宣言。 */
  localDeclIds?: Set<DeclId>
  /** 構造unit factoryが所有する`onMount` callbackの収集先。 */
  localMountHooks?: MountHooks
  /** 構造unit factoryが所有する`effect` callbackの収集先。 */
  localEffectHooks?: EffectHooks
  /** 親要素から受け継いだSVG名前空間。foreignObjectの子では解除する。 */
  inSvgNamespace?: boolean
}

// ADR-0066: 呼び出しや型変換を含む条件は通常経路へ残す。
function keySelector(
  ctx: CompilerState,
  path: NodePath<t.Expression>,
  instanceId: number,
): AttrBinding['keySelector'] {
  if (!path.isConditionalExpression()) return undefined
  const literal = (node: t.Expression) =>
    ['StringLiteral', 'NumericLiteral', 'BooleanLiteral', 'NullLiteral'].includes(node.type)
  if (!literal(path.node.consequent) || !literal(path.node.alternate)) return undefined
  const test = path.get('test')
  if (!test.isBinaryExpression() || !['===', '!=='].includes(test.node.operator)) return undefined
  for (const [statePath, keyPath] of [
    [test.get('left'), test.get('right')],
    [test.get('right'), test.get('left')],
  ]) {
    if (
      !statePath!.isCallExpression() ||
      statePath!.node.arguments.length !== 0 ||
      !keyPath!.isMemberExpression() ||
      keyPath!.node.computed ||
      keyPath!.node.object.type !== 'Identifier'
    )
      continue
    const state = analyzeExpr(ctx, statePath as NodePath<t.Expression>, instanceId)
    if (state.deps.size !== 1) continue
    const declId = [...state.deps][0]!
    if (
      ctx.declKind.get(declId) !== 'signal' ||
      state.rendered !== ctx.declOutputName.get(declId) ||
      ctx.localDeclIds.has(declId) ||
      ctx.sharedDeclIds.has(declId)
    )
      continue
    const key = analyzeExpr(ctx, keyPath as NodePath<t.Expression>, instanceId)
    if (key.deps.size === 0)
      return { declId, outputName: state.rendered, keyRendered: key.rendered }
  }
  return undefined
}

function jsxFragmentError(node: t.Node): Error {
  return Object.assign(
    new Error(
      'compile: JSX fragments are not supported yet; wrap the children in one element (scope limit)',
    ),
    { loc: node.loc },
  )
}

function unsupportedJsxChild(child: NodePath<t.Node>): Error {
  if (child.isJSXFragment()) return jsxFragmentError(child.node)
  return Object.assign(new Error('compile: unsupported JSX child (scope limit)'), {
    loc: child.node.loc,
  })
}

// 描画木の外のJSX(属性値、テキスト式、derived、処理関数の中など)は式として
// 生成コードへそのまま渡り、ビルド時実行の構文エラーや不正なclient moduleになる。
// 描画木で処理しなかった最初のJSXを、その位置で拒否する。
function assertJsxRendered(
  ctx: CompilerState,
  componentPath: NodePath<t.FunctionDeclaration>,
): void {
  componentPath.traverse({
    'JSXElement|JSXFragment'(path: NodePath<t.JSXElement | t.JSXFragment>) {
      if (ctx.renderedJsx.has(path.node)) return
      if (path.isJSXFragment()) throw jsxFragmentError(path.node)
      throw Object.assign(
        new Error(
          'compile: JSX outside the UI tree is not supported yet; use it as the render() element, its children, a keyed .map() item, or a conditional branch (scope limit)',
        ),
        { loc: path.node.loc },
      )
    },
  })
}

function renderElement(
  ctx: CompilerState,
  elementPath: NodePath<t.JSXElement>,
  instanceId: number,
  handlerFns: HandlerFns,
  opts: RenderElementOpts = {},
): string {
  ctx.renderedJsx.add(elementPath.node)
  const openingName = elementPath.node.openingElement.name
  if (openingName.type !== 'JSXIdentifier') {
    throw new Error('compile: unsupported JSX tag form (scope limit)')
  }
  const tagName = openingName.name
  const svgElement = opts.inSvgNamespace === true || tagName === 'svg'
  const childInSvgNamespace = svgElement && tagName !== 'foreignObject'
  const isVoid = !svgElement && htmlVoidElements.has(tagName)
  const closingTag = isVoid ? '' : `</${tagName}>`

  if (tagName === 'Fragment') throw jsxFragmentError(elementPath.node)
  if (/^[A-Z]/.test(tagName)) {
    throw new Error(
      `compile: component references (<${tagName}/>) are not supported yet (scope limit)`,
    )
  }
  const { handlerAttrs, staticAttrs, actionAttr, dynamicAttrPaths } = collectAttrs(
    ctx,
    elementPath,
    instanceId,
    handlerFns,
    opts.skipAttrName,
    svgElement,
  )
  const insideUnit = opts.insideUnit ?? false
  const attrs = renderStaticAttrs(staticAttrs)

  // ADR-0012: 動的属性バインディング。トップレベルのみビルド時実行で初期値を
  // 焼き込む(design D3 — ユニット内のテンプレートは innerHTML に生で渡る
  // ため `${...}` を属性位置に置けない。factory 側の設定行が初期値を兼ねる)。
  const dynAttrs = dynamicAttrPaths.map((d) => ({
    name: d.name,
    ...analyzeExpr(ctx, d.exprPath, instanceId),
    keySelector: insideUnit ? keySelector(ctx, d.exprPath, instanceId) : undefined,
  }))
  const dynBake = !insideUnit
    ? dynAttrs
        .map((a) =>
          attrBindingKind(a.name) === 'boolProp'
            ? `\${(${a.sourceRendered}) ? " ${a.name}" : ""}`
            : ` ${a.name}="\${__escAttr__(${a.sourceRendered})}"`,
        )
        .join('')
    : ''
  // 要素のマーカー id に相乗りさせて登録する(text/handler と同じ前例)。
  // トップレベルでは deps を markerDeps へ合流させ update_<name>() の対象に
  // する。ユニット内は renderStructuralUnitBody の splice が回収し、deps は
  // scope limit 判定に使う(ADR-0012 決定5)。
  const attachAttrBindings = (markerId: MarkerId): void => {
    for (const a of dynAttrs) {
      ctx.attrBindings.push({
        markerId,
        name: a.name,
        rendered: a.rendered,
        sourceRendered: a.sourceRendered,
        deps: a.deps,
        classProperty:
          a.name === 'class' &&
          insideUnit &&
          !!a.keySelector &&
          !svgElement &&
          !tagName.includes('-') &&
          !staticAttrs.some((attr) => attr.name === 'is'),
        keySelector: a.keySelector,
      })
      if (!insideUnit) {
        const set = ctx.markerDeps.get(markerId) ?? new Set<DeclId>()
        for (const d of a.deps) set.add(d)
        ctx.markerDeps.set(markerId, set)
      }
    }
  }

  const children = elementPath.get('children') as NodePath<JSXChild>[]
  if (
    isVoid &&
    children.some((child) =>
      child.isJSXText()
        ? cleanJSXText(child.node.value) !== ''
        : !child.isJSXExpressionContainer() || !child.get('expression').isJSXEmptyExpression(),
    )
  ) {
    throw Object.assign(
      new Error(`compile: HTML void element <${tagName}> cannot have children (scope limit)`),
      { loc: elementPath.node.loc },
    )
  }

  // M5: リスト(`.map()`)・条件分岐(三項/`&&`)の構造ユニット検出。
  // 構造ユニットは親要素そのものを更新対象にせず、親の子ノード列に開始・
  // 終了コメントアンカーを置いて自身のDOM範囲だけを所有する。これにより
  // 静的な兄弟要素や複数の構造ユニットを同じ親へ配置できる。
  const structuralChildren = children.filter(
    (c) =>
      c.isJSXExpressionContainer() &&
      classifyStructuralExpr(
        c.get('expression') as NodePath<t.Expression | t.JSXEmptyExpression>,
      ) !== null,
  )

  if (structuralChildren.length > 0) {
    let inner = ''
    for (const child of children) {
      if (child.isJSXText()) {
        inner += escapeTemplateText(cleanJSXText(child.node.value))
        continue
      }
      if (child.isJSXElement()) {
        inner += renderElement(ctx, child, instanceId, handlerFns, {
          insideUnit,
          localDeclIds: opts.localDeclIds,
          localMountHooks: opts.localMountHooks,
          localEffectHooks: opts.localEffectHooks,
          inSvgNamespace: childInSvgNamespace,
        })
        continue
      }
      if (!child.isJSXExpressionContainer()) throw unsupportedJsxChild(child)
      const exprPath = child.get('expression') as NodePath<t.Expression | t.JSXEmptyExpression>
      if (exprPath.isJSXEmptyExpression()) continue
      const contextProvider = resolveContextProviderExpression(
        ctx,
        exprPath as NodePath<t.Expression>,
      )
      if (contextProvider) {
        if (!insideUnit) {
          throw new Error(
            'compile: provideContext() in JSX must be inside a structural unit (scope limit)',
          )
        }
        continue
      }
      const mountHook = resolveOnMountExpression(exprPath as NodePath<t.Expression>)
      if (mountHook) {
        if (!opts.localMountHooks) {
          throw new Error(
            'compile: onMount() in JSX must be inside a structural unit (scope limit)',
          )
        }
        opts.localMountHooks.push(mountHook)
        continue
      }
      const effectHook = resolveEffectExpression(exprPath as NodePath<t.Expression>)
      if (effectHook) {
        if (!opts.localEffectHooks) {
          throw new Error('compile: effect() in JSX must be inside a structural unit (scope limit)')
        }
        opts.localEffectHooks.push(effectHook)
        continue
      }
      const kind = classifyStructuralExpr(exprPath)
      if (!kind) {
        throw new Error(
          'compile: mixing structural rendering with a reactive text expression is not supported yet (scope limit)',
        )
      }
      const markerId =
        kind === 'list'
          ? renderListUnit(
              ctx,
              exprPath as NodePath<t.CallExpression>,
              instanceId,
              handlerFns,
              opts.localDeclIds,
              childInSvgNamespace,
            )
          : renderConditionalUnit(
              ctx,
              exprPath,
              instanceId,
              handlerFns,
              opts.localDeclIds,
              childInSvgNamespace,
            )
      // Structural units are represented by comments in the initial HTML. The
      // runtime discovers the matching pair during mount and hydrate and all
      // subsequent operations are confined to the nodes between these comments.
      inner += `<!--irisout:start:${markerId}--><!--irisout:end:${markerId}-->`
    }

    if (handlerAttrs.length === 0 && !actionAttr && dynAttrs.length === 0) {
      return `<${tagName}${attrs}${dynBake}>${inner}${closingTag}`
    }
    // 構造ユニットと同じ親要素にハンドラ/action/動的属性がある場合は、
    // 構造ユニットとは別にホスト要素自身のマーカーを発行する。これで
    // 構造範囲のアンカーIDと要素マーカーIDを混同しない。
    const markerId = nextMarkerId(ctx)
    for (const h of handlerAttrs) {
      ctx.handlers.push({ markerId, ...h })
    }
    if (actionAttr) registerAction(ctx, markerId, actionAttr, instanceId, insideUnit)
    attachAttrBindings(markerId)
    return `<${tagName}${attrs}${dynBake} data-iris-id="${markerId}">${inner}${closingTag}`
  }

  // 要素と式が並ぶ子は反応的な本文の単位にできないため、要素を描く経路へ回し、
  // 式ごとに初期HTMLへ焼き込めるかを判定する。
  const hasElementChild = children.some((c) => c.isJSXElement())
  const hasDirectExpr = children.some((c) => {
    if (hasElementChild) return false
    if (!c.isJSXExpressionContainer() || c.get('expression').isJSXEmptyExpression()) return false
    const expression = c.get('expression') as NodePath<t.Expression>
    return (
      !expression.isStringLiteral() &&
      !resolveOnMountExpression(expression) &&
      !resolveEffectExpression(expression) &&
      !resolveContextProviderExpression(ctx, expression)
    )
  })

  if (!hasDirectExpr) {
    let inner = ''
    for (const child of children) {
      if (child.isJSXText()) inner += escapeTemplateText(cleanJSXText(child.node.value))
      else if (child.isJSXElement())
        inner += renderElement(ctx, child, instanceId, handlerFns, {
          insideUnit,
          localDeclIds: opts.localDeclIds,
          localMountHooks: opts.localMountHooks,
          localEffectHooks: opts.localEffectHooks,
          inSvgNamespace: childInSvgNamespace,
        })
      else if (child.isJSXExpressionContainer() && child.get('expression').isJSXEmptyExpression())
        continue
      else if (child.isJSXExpressionContainer()) {
        // JSXの静的な文字列は要素間の空白にも使われ、反応的な本文の単位を作らない。
        const expression = child.get('expression')
        if (expression.isStringLiteral()) {
          inner += escapeTemplateText(
            expression.node.value
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;'),
          )
          continue
        }
        const contextProvider = resolveContextProviderExpression(
          ctx,
          child.get('expression') as NodePath<t.Expression>,
        )
        if (contextProvider) {
          if (!insideUnit) {
            throw new Error(
              'compile: provideContext() in JSX must be inside a structural unit (scope limit)',
            )
          }
          continue
        }
        const mountHook = resolveOnMountExpression(
          child.get('expression') as NodePath<t.Expression>,
        )
        if (mountHook) {
          if (!opts.localMountHooks) {
            throw new Error(
              'compile: onMount() in JSX must be inside a structural unit (scope limit)',
            )
          }
          opts.localMountHooks.push(mountHook)
          continue
        }
        const effectHook = resolveEffectExpression(
          child.get('expression') as NodePath<t.Expression>,
        )
        if (effectHook) {
          if (!opts.localEffectHooks) {
            throw new Error(
              'compile: effect() in JSX must be inside a structural unit (scope limit)',
            )
          }
          opts.localEffectHooks.push(effectHook)
          continue
        }
        // 要素と並ぶ式は、状態を読まなければ値が変わらないため、ルートでは初期HTMLへ
        // 焼き込む。構造unitのテンプレートは式を評価しないため、従来どおり拒否する。
        const mixing = Object.assign(
          new Error(
            'compile: mixing elements into a reactive text unit is not supported yet; wrap the text that reads state in its own element (scope limit)',
          ),
          { loc: child.node.loc },
        )
        if (insideUnit) throw mixing
        const value = analyzeExpr(ctx, expression as NodePath<t.Expression>, instanceId)
        if (value.deps.size > 0) throw mixing
        inner += `\${__esc__(${value.sourceRendered})}`
      } else throw unsupportedJsxChild(child)
    }
    if (handlerAttrs.length === 0 && !actionAttr && dynAttrs.length === 0) {
      return `<${tagName}${attrs}>${inner}${closingTag}`
    }
    // reactive text を持たない要素にハンドラ/action/動的属性だけが付く場合、
    // mount() が拾えるようこの要素専用のマーカーを新規に発行する。
    const markerId = nextMarkerId(ctx)
    for (const h of handlerAttrs) {
      ctx.handlers.push({ markerId, ...h })
    }
    if (actionAttr) registerAction(ctx, markerId, actionAttr, instanceId, insideUnit)
    attachAttrBindings(markerId)
    return `<${tagName}${attrs}${dynBake} data-iris-id="${markerId}">${inner}${closingTag}`
  }

  const runPaths: NodePath<t.JSXText | t.JSXExpressionContainer>[] = []
  for (const child of children) {
    if (child.isJSXText()) runPaths.push(child)
    else if (child.isJSXExpressionContainer()) {
      const expression = child.get('expression') as NodePath<t.Expression>
      if (resolveContextProviderExpression(ctx, expression)) continue
      const mountHook = resolveOnMountExpression(expression)
      if (mountHook) {
        if (!opts.localMountHooks) {
          throw new Error(
            'compile: onMount() in JSX must be inside a structural unit (scope limit)',
          )
        }
        opts.localMountHooks.push(mountHook)
        continue
      }
      const effectHook = resolveEffectExpression(expression)
      if (effectHook) {
        if (!opts.localEffectHooks) {
          throw new Error('compile: effect() in JSX must be inside a structural unit (scope limit)')
        }
        opts.localEffectHooks.push(effectHook)
        continue
      }
      runPaths.push(child)
    } else throw unsupportedJsxChild(child)
  }

  const { markerId, sourceInner } = buildTextMarker(ctx, runPaths, instanceId)
  // この要素が reactive text マーカーを既に持つ場合は、そのマーカーIDへ
  // ハンドラ/actionを相乗りさせる(新規マーカーは発行しない)。
  for (const h of handlerAttrs) {
    ctx.handlers.push({ markerId, ...h })
  }
  if (actionAttr) registerAction(ctx, markerId, actionAttr, instanceId, insideUnit)
  attachAttrBindings(markerId)
  return `<${tagName}${attrs}${dynBake} data-iris-id="${markerId}">${sourceInner}${closingTag}`
}

// same-file-component-composition: list item の arrow 本体が bare JSX
// (concise body)か、ローカルsignal宣言+最終return JSXのブロック本体かを
// 緩く判定する(軽量なゲートのみ ― 「returnの前がsignal/derived宣言だけか」
// の厳密な検証は resolveUnitBodySource が実際にlistとして処理する際に行う)。
function looksLikeUnitBodyJsx(bodyPath: NodePath<t.Node>): boolean {
  if (bodyPath.isJSXElement()) return true
  if (!bodyPath.isBlockStatement()) return false
  const stmts = bodyPath.get('body') as NodePath<t.Statement>[]
  const last = stmts[stmts.length - 1]
  return (
    (last?.isReturnStatement() &&
      (last.get('argument') as NodePath<t.Node | null>).isJSXElement()) ??
    false
  )
}

// M5(ADR-0005): 式コンテナの中身が「リスト(`.map()`)」「条件分岐(三項/`&&`)」
// のどちらかの構造ユニットの形をしているかを判定する。どちらでもなければ
// null(既存の text マーカー等、通常の子として扱われる)。
function classifyStructuralExpr(
  exprPath: NodePath<t.Expression | t.JSXEmptyExpression>,
): 'list' | 'conditional' | null {
  if (exprPath.isCallExpression()) {
    const callee = exprPath.get('callee')
    if (
      callee.isMemberExpression() &&
      !callee.node.computed &&
      callee.get('property').isIdentifier({ name: 'map' }) &&
      exprPath.node.arguments.length === 1
    ) {
      const arg = exprPath.get('arguments')[0]
      const params = arg?.isArrowFunctionExpression() ? arg.get('params') : null
      if (
        arg?.isArrowFunctionExpression() &&
        params?.length === 1 &&
        params[0]!.isIdentifier() &&
        looksLikeUnitBodyJsx(arg.get('body'))
      ) {
        return 'list'
      }
    }
    return null
  }
  if (exprPath.isLogicalExpression() && exprPath.node.operator === '&&') {
    const right = exprPath.get('right')
    return right.isJSXElement() ||
      (right.isArrowFunctionExpression() &&
        right.node.params.length === 0 &&
        looksLikeUnitBodyJsx(right.get('body')))
      ? 'conditional'
      : null
  }
  if (exprPath.isConditionalExpression()) {
    const consequent = exprPath.get('consequent')
    const alternate = exprPath.get('alternate')
    const isBranchable = (p: NodePath<t.Node>) =>
      p.isJSXElement() ||
      p.isNullLiteral() ||
      (p.isArrowFunctionExpression() &&
        p.node.params.length === 0 &&
        looksLikeUnitBodyJsx(p.get('body')))
    if (
      isBranchable(consequent) &&
      isBranchable(alternate) &&
      (consequent.isJSXElement() || alternate.isJSXElement())
    ) {
      return 'conditional'
    }
    return null
  }
  return null
}

// リストアイテム/条件分岐ブランチの中身を renderElement で再帰的に走査し、
// その過程で ctx.markers/ctx.handlers に積まれた分だけを splice で取り出して
// ローカルスコープの StructuralUnitBody に変換する。「クロージャ境界の外に
// 出さない」という ADR-0005 決定2の実現方法: グローバルな ctx への書き込みは
// renderElement の既存ロジックをそのまま再利用しつつ、事後にこのユニット
// 専有分だけを引き剥がす。
//
// M5.5: 本体にネストした構造ユニット(list/conditional)がある場合、その
// マーカーも localMarkers へ取り込み、依存(条件式・配列式のdeps)だけを
// nestedDeps として返す。呼び出し元が外側マーカーの依存へ合流させることで、
// 依存 signal の update_* が外側ユニットの update を(そして外側の update が
// 内側の update を)駆動する。テキストマーカーの追跡 signal 参照は引き続き
// scope limit。
// same-file-component-composition: list item のarrow本体は、従来の
// bare JSX(concise body)に加えて、ローカルsignal/derived宣言+最終return
// のブロック本体も受理する(インライン化パスがコンポーネントの変数ゾーンを
// ここへ展開するために使う形、design.md D5)。ブロック内で許すのは
// signal()/derived()宣言と最終returnのみ。
function resolveUnitBodySource(
  ctx: CompilerState,
  bodyPath: NodePath<t.BlockStatement | t.Expression>,
): {
  jsxPath: NodePath<t.JSXElement>
  localDeclStmts: NodePath<t.VariableDeclaration>[]
  localMovementFns: HandlerFns
  localMountHooks: MountHooks
  localEffectHooks: EffectHooks
  localContextProviders: ContextProvider[]
} {
  if (bodyPath.isJSXElement()) {
    return {
      jsxPath: bodyPath,
      localDeclStmts: [],
      localMovementFns: new Map(),
      localMountHooks: [],
      localEffectHooks: [],
      localContextProviders: [],
    }
  }
  if (!bodyPath.isBlockStatement()) {
    throw new Error(
      'compile: list item body must be a JSX element or a block of local signal/derived declarations ending in return (scope limit)',
    )
  }
  const stmts = bodyPath.get('body') as NodePath<t.Statement>[]
  const last = stmts[stmts.length - 1]
  if (!last?.isReturnStatement()) {
    throw new Error('compile: list item block body must end with a return statement (scope limit)')
  }
  const returnArg = last.get('argument') as NodePath<t.Expression | null>
  if (!returnArg.isJSXElement()) {
    throw new Error('compile: list item block body must return a JSX element (scope limit)')
  }
  const localDeclStmts: NodePath<t.VariableDeclaration>[] = []
  const localMovementFns: HandlerFns = new Map()
  const localMountHooks: MountHooks = []
  const localEffectHooks: EffectHooks = []
  const localContextProviders: ContextProvider[] = []
  for (const s of stmts.slice(0, -1)) {
    const contextProvider = resolveContextProvider(ctx, s)
    if (contextProvider) {
      localContextProviders.push(contextProvider)
      continue
    }
    const mountHook = resolveOnMountHook(s)
    if (mountHook) {
      localMountHooks.push(mountHook)
      continue
    }
    const effectHook = resolveEffectHook(s)
    if (effectHook) {
      localEffectHooks.push(effectHook)
      continue
    }
    if (s.isFunctionDeclaration() && s.node.id) {
      if (localMovementFns.has(s.node.id.name)) {
        throw new Error(
          `compile: duplicate movement-zone function "${s.node.id.name}" in a list item body (scope limit)`,
        )
      }
      localMovementFns.set(s.node.id.name, s as NodePath<t.FunctionDeclaration>)
      continue
    }
    if (!s.isVariableDeclaration()) {
      throw new Error(
        'compile: only signal()/derived() declarations, onMount()/effect() calls, and function declarations are allowed before the return in a list item block body (scope limit)',
      )
    }
    localDeclStmts.push(s)
  }
  return {
    jsxPath: returnArg,
    localDeclStmts,
    localMovementFns,
    localMountHooks,
    localEffectHooks,
    localContextProviders,
  }
}

function renderStructuralUnitBody(
  ctx: CompilerState,
  elementPath: NodePath<t.JSXElement>,
  instanceId: number,
  handlerFns: HandlerFns,
  skipAttrName?: string,
  localDeclStmts: NodePath<t.VariableDeclaration>[] = [],
  ancestorLocalDeclIds: Set<DeclId> = new Set(),
  localMovementFns: HandlerFns = new Map(),
  localMountHooks: MountHooks = [],
  localEffectHooks: EffectHooks = [],
  localContextProviders: ContextProvider[] = [],
  inSvgNamespace = false,
): { body: StructuralUnitBody; nestedDeps: Set<DeclId> } {
  // same-file-component-composition (design.md D5/D6): このユニット直下の
  // ローカルsignal/derived宣言を先に処理する。以後のテキスト/属性の
  // scope limit判定は、このユニット自身と祖先ユニットが宣言した
  // ローカルsignalだけを基準にする。構造単位は生成されたfactoryの
  // クロージャなので、祖先の局所変数は字句的に参照できる。
  const localDecls = localDeclStmts.map((stmt) =>
    processLocalDeclarationStatement(ctx, stmt, instanceId),
  )
  const bodyLocalDeclIds = new Set(localDecls.map((d) => d.id))
  const accessibleLocalDeclIds = new Set([...ancestorLocalDeclIds, ...bodyLocalDeclIds])

  // 子コンポーネントの動きゾーン関数は、インライン化後にlist itemの
  // ブロックへ移されたものをこのunitだけの名前解決表へ加える。解析中だけ
  // ctx.movementFnsにも反映し、既存の推移的書き込み検出を再利用する。
  const unitHandlerFns: HandlerFns = new Map(handlerFns)
  for (const [name, fn] of localMovementFns) unitHandlerFns.set(name, fn)
  const previousMovementFns = ctx.movementFns
  const previousContextValues = ctx.contextValues
  ctx.movementFns = unitHandlerFns

  const collectedMountHooks = [...localMountHooks]
  const localMounts: MountDecl[] = []
  const collectedEffectHooks = [...localEffectHooks]
  const localEffects: EffectDecl[] = []

  const markersBefore = ctx.markers.length
  const handlersBefore = ctx.handlers.length
  const attrsBefore = ctx.attrBindings.length
  const actionsBefore = ctx.actions.length
  let template = ''
  try {
    ctx.contextValues = new Map(previousContextValues)
    const inlineContextProviders = (elementPath.get('children') as NodePath<JSXChild>[])
      .map((child) => {
        if (!child.isJSXExpressionContainer()) return null
        const expression = child.get('expression') as NodePath<t.Expression | t.JSXEmptyExpression>
        if (expression.isJSXEmptyExpression()) return null
        return resolveContextProviderExpression(ctx, expression as NodePath<t.Expression>)
      })
      .filter((provider): provider is ContextProvider => provider != null)
    for (const provider of [...localContextProviders, ...inlineContextProviders]) {
      const value = analyzeExpr(ctx, provider.valuePath, instanceId)
      ctx.contextValues.set(provider.key, {
        rendered: value.rendered,
        sourceRendered: value.sourceRendered,
        deps: value.deps,
      } satisfies ContextValue)
    }
    template = renderElement(ctx, elementPath, instanceId, unitHandlerFns, {
      skipAttrName,
      insideUnit: true,
      inSvgNamespace,
      localDeclIds: accessibleLocalDeclIds,
      localMountHooks: collectedMountHooks,
      localEffectHooks: collectedEffectHooks,
    })
    for (const callbackPath of collectedMountHooks) {
      const analysis = analyzeMountBody(ctx, callbackPath, instanceId)
      localMounts.push({
        finalizeBody: analysis.finalizeBody,
        hasCleanup: analysis.hasCleanup,
        writeDeclIds: analysis.writeDeclIds,
        directCollectionWriteDeclIds: analysis.directCollectionWriteDeclIds,
        ...callbackSourceStarts(callbackPath),
      })
    }
    for (const callbackPath of collectedEffectHooks) {
      const analysis = analyzeEffectBody(ctx, callbackPath, instanceId)
      localEffects.push({
        finalizeBody: analysis.finalizeBody,
        hasCleanup: analysis.hasCleanup,
        readDeclIds: analysis.readDeclIds,
        ...callbackSourceStarts(callbackPath),
      })
    }
  } finally {
    ctx.movementFns = previousMovementFns
    ctx.contextValues = previousContextValues
  }
  const localMarkers = ctx.markers.splice(markersBefore) as (
    | TextMarker
    | ListMarker
    | ConditionalMarker
  )[]
  const localHandlers = ctx.handlers.splice(handlersBefore)
  const localActions = ctx.actions.splice(actionsBefore) as ActionDecl[]
  // ADR-0012 決定5: 別の構造単位のローカルsignalは字句的な所有範囲の外
  // なので拒否する。ルートsignalはこのunitの親markerへ依存を持ち上げ、
  // factoryのupdateへ接続する。
  const nestedDeps = new Set<DeclId>()
  const localAttrBindings = ctx.attrBindings.splice(attrsBefore)
  for (const b of localAttrBindings) {
    const leaksIntoAnotherLocalScope = [...b.deps].some(
      (d) => ctx.localDeclIds.has(d) && !accessibleLocalDeclIds.has(d),
    )
    if (leaksIntoAnotherLocalScope) {
      throw new Error(
        'compile: an attribute binding references a local signal outside its lexical scope (scope limit)',
      )
    }
    for (const d of b.deps) {
      if (!accessibleLocalDeclIds.has(d)) nestedDeps.add(d)
    }
  }
  for (const action of localActions) {
    for (const dep of action.resultDeps) {
      if (ctx.localDeclIds.has(dep) && !accessibleLocalDeclIds.has(dep)) {
        throw new Error(
          'compile: an action result references a local signal outside its lexical scope (scope limit)',
        )
      }
      if (!accessibleLocalDeclIds.has(dep)) nestedDeps.add(dep)
    }
  }
  for (const effect of localEffects) {
    for (const dep of effect.readDeclIds) {
      if (ctx.localDeclIds.has(dep) && !accessibleLocalDeclIds.has(dep)) {
        throw new Error(
          'compile: an effect references a local signal outside its lexical scope (scope limit)',
        )
      }
      if (!accessibleLocalDeclIds.has(dep)) nestedDeps.add(dep)
    }
  }
  for (const m of localMarkers) {
    const deps = ctx.markerDeps.get(m.id)
    ctx.markerDeps.delete(m.id)
    if (m.kind === 'text') {
      const leaksIntoAnotherLocalScope = deps
        ? [...deps].some((d) => ctx.localDeclIds.has(d) && !accessibleLocalDeclIds.has(d))
        : false
      if (leaksIntoAnotherLocalScope) {
        throw new Error(
          'compile: a text binding references a local signal outside its lexical scope (scope limit)',
        )
      }
      for (const d of deps ?? []) {
        if (!accessibleLocalDeclIds.has(d)) nestedDeps.add(d)
      }
    } else {
      // ネストした構造ユニット自身の依存(さらに内側からバブル済みの分を
      // 含む)。祖先を含む局所signalはグローバルなsignalToMarkersへ合流
      // させない。生成された外側factoryの更新が、このunit instanceの
      // handle.update()を通じて内側へ届く。
      for (const d of deps ?? []) {
        if (ctx.localDeclIds.has(d) && !accessibleLocalDeclIds.has(d)) {
          throw new Error(
            'compile: a nested structural unit depends on a local signal outside its lexical scope (scope limit)',
          )
        }
        if (!accessibleLocalDeclIds.has(d)) nestedDeps.add(d)
      }
    }
  }
  return {
    body: {
      template,
      localMarkers,
      localHandlers,
      localActions,
      localMounts,
      localEffects,
      localAttrBindings,
      localDecls,
      localFnNames: [...localMovementFns.keys()],
      rootDeps: new Set(nestedDeps),
    },
    nestedDeps,
  }
}

// `{expr.map((item) => <li key={...}>...)}` を1つの ListMarker にする。
// item 仮引数は追跡対象ではない(素の closure 変数)ので、本体の解析は
// 既存の analyzeExpr/analyzeHandlerExpr にそのまま任せてよい -- item への
// 参照は declId が引けず無編集で通過する。
function renderListUnit(
  ctx: CompilerState,
  exprPath: NodePath<t.CallExpression>,
  instanceId: number,
  handlerFns: HandlerFns,
  ancestorLocalDeclIds: Set<DeclId> = new Set(),
  inSvgNamespace = false,
): MarkerId {
  const callee = exprPath.get('callee') as NodePath<t.MemberExpression>
  const arrayObjPath = callee.get('object') as NodePath<t.Expression>
  const {
    deps,
    rendered: arrayRendered,
    sourceRendered: arraySourceRendered,
  } = analyzeExpr(ctx, arrayObjPath, instanceId)
  const directDep = deps.size === 1 ? [...deps][0]! : null
  const arrayDeps = new Set(deps)
  const isDirectCollectionRead =
    directDep != null &&
    ctx.declKind.get(directDep) === 'collection' &&
    (arrayRendered === ctx.declOutputName.get(directDep) ||
      (ctx.sharedDeclIds.has(directDep) &&
        arrayObjPath.isCallExpression() &&
        arrayObjPath.node.arguments.length === 0))
  const collectionDeclId = isDirectCollectionRead ? directDep : null

  const arrowPath = exprPath.get('arguments.0') as NodePath<t.ArrowFunctionExpression>
  const itemParam = (arrowPath.get('params.0') as NodePath<t.Identifier>).node.name
  const {
    jsxPath: itemPath,
    localDeclStmts,
    localMovementFns,
    localMountHooks,
    localEffectHooks,
    localContextProviders,
  } = resolveUnitBodySource(ctx, arrowPath.get('body'))

  const keyAttrPath = itemPath
    .get('openingElement')
    .get('attributes')
    .find(
      (a) =>
        a.isJSXAttribute() && a.node.name.type === 'JSXIdentifier' && a.node.name.name === 'key',
    ) as NodePath<t.JSXAttribute> | undefined
  if (!keyAttrPath) {
    throw Object.assign(new Error('compile: list items require a `key` attribute (scope limit)'), {
      loc: itemPath.node.loc,
    })
  }
  const keyValueNode = keyAttrPath.node.value
  if (keyValueNode?.type !== 'JSXExpressionContainer') {
    throw new Error('compile: list item `key` must be an expression (scope limit)')
  }
  const keyExprPath = keyAttrPath.get('value.expression') as NodePath<t.Expression>
  const { deps: keyDeps, rendered: keyRendered } = analyzeExpr(ctx, keyExprPath, instanceId)
  if (keyDeps.size > 0) {
    throw new Error(
      'compile: list item `key` referencing a tracked signal is not supported yet (scope limit)',
    )
  }

  const { body, nestedDeps } = renderStructuralUnitBody(
    ctx,
    itemPath,
    instanceId,
    handlerFns,
    'key',
    localDeclStmts,
    ancestorLocalDeclIds,
    localMovementFns,
    localMountHooks,
    localEffectHooks,
    localContextProviders,
    inSvgNamespace,
  )
  const selector = body.localAttrBindings[0]?.keySelector
  const directFields = body.localMarkers.every(
    (marker) =>
      marker.kind === 'text' &&
      marker.contentParts.every(
        (part) =>
          part.type === 'text' ||
          new RegExp(`^${itemParam.replace(/[$]/g, '\\$&')}\\.[A-Za-z_$][\\w$]*$`).test(part.code),
      ),
  )
  const selection =
    selector &&
    deps.size > 0 &&
    !deps.has(selector.declId) &&
    nestedDeps.size === 1 &&
    nestedDeps.has(selector.declId) &&
    directFields &&
    body.localDecls.length === 0 &&
    body.localFnNames.length === 0 &&
    body.localActions.length === 0 &&
    body.localMounts.length === 0 &&
    body.localEffects.length === 0 &&
    body.localAttrBindings.every(
      (binding) =>
        binding.keySelector?.declId === selector.declId &&
        binding.keySelector.keyRendered === keyRendered,
    )
      ? { declId: selector.declId, outputName: selector.outputName }
      : undefined
  // M5.5: ネストしたユニットの依存はこのリストマーカーの依存に合流させる。
  // 該当 signal の update_* がリストの keyed diff を再実行し、既存アイテムの
  // handle.update() 経由で内側ユニットまで更新が届く。
  for (const d of nestedDeps) deps.add(d)

  const markerId = nextMarkerId(ctx)
  ctx.markers.push({
    id: markerId,
    kind: 'list',
    itemParam,
    arrayRendered,
    arraySourceRendered,
    arrayDeps,
    keyRendered,
    collectionDeclId,
    keySelector: selection,
    mapUpdates:
      directFields &&
      new RegExp(`^${itemParam.replace(/[$]/g, '\\$&')}\\.[A-Za-z_$][\\w$]*$`).test(keyRendered) &&
      body.localDecls.length === 0 &&
      body.localFnNames.length === 0 &&
      body.localActions.length === 0 &&
      body.localMounts.length === 0 &&
      body.localEffects.length === 0 &&
      (body.localAttrBindings.length === 0 || !!selection),
    body,
  })
  ctx.markerDeps.set(markerId, deps)
  return markerId
}

// `{cond && <Elem/>}` / `{cond ? <A/> : <B/>}` を1つの ConditionalMarker に
// する。`&&` は真ブランチ1つのみ(偽 = 何も描画しない)、三項は
// consequent/alternate それぞれ(`null` は「何も描画しない」ブランチ)。
function renderConditionalUnit(
  ctx: CompilerState,
  exprPath: NodePath<t.Expression>,
  instanceId: number,
  handlerFns: HandlerFns,
  ancestorLocalDeclIds: Set<DeclId> = new Set(),
  inSvgNamespace = false,
): MarkerId {
  let testPath: NodePath<t.Expression>
  let branchPaths: (NodePath<t.Node> | null)[]
  let isLogical: boolean

  if (exprPath.isLogicalExpression()) {
    testPath = exprPath.get('left') as NodePath<t.Expression>
    branchPaths = [exprPath.get('right')]
    isLogical = true
  } else if (exprPath.isConditionalExpression()) {
    testPath = exprPath.get('test') as NodePath<t.Expression>
    branchPaths = [exprPath.get('consequent'), exprPath.get('alternate')]
    isLogical = false
  } else {
    throw new Error('compile: unsupported conditional expression form (scope limit)')
  }

  const {
    deps,
    rendered: condRendered,
    sourceRendered: condSourceRendered,
  } = analyzeExpr(ctx, testPath, instanceId)

  const branches = branchPaths.map((branchPath) => {
    if (!branchPath || branchPath.isNullLiteral()) return { body: null }
    const source = branchPath.isJSXElement()
      ? {
          jsxPath: branchPath,
          localDeclStmts: [],
          localMovementFns: new Map<string, NodePath<t.FunctionDeclaration>>(),
          localMountHooks: [] as MountHooks,
          localEffectHooks: [] as EffectHooks,
          localContextProviders: [] as ContextProvider[],
        }
      : branchPath.isArrowFunctionExpression() && branchPath.node.params.length === 0
        ? resolveUnitBodySource(ctx, branchPath.get('body'))
        : null
    if (!source) return { body: null }
    const { body, nestedDeps } = renderStructuralUnitBody(
      ctx,
      source.jsxPath,
      instanceId,
      handlerFns,
      undefined,
      source.localDeclStmts,
      ancestorLocalDeclIds,
      source.localMovementFns,
      source.localMountHooks,
      source.localEffectHooks,
      source.localContextProviders,
      inSvgNamespace,
    )
    // M5.5: ネストしたユニットの依存を条件分岐マーカーの依存へ合流させる
    // (選択が変わらなくても handle.update() で内側を更新するため)。
    for (const d of nestedDeps) deps.add(d)
    return { body }
  })

  const markerId = nextMarkerId(ctx)
  ctx.markers.push({
    id: markerId,
    kind: 'conditional',
    condRendered,
    condSourceRendered,
    isLogical,
    branches,
  })
  ctx.markerDeps.set(markerId, deps)
  return markerId
}

// ADR-0063: render(<JSX>)とreturn <JSX>を同じUI位置として扱う。
// JSX以外のreturnや、条件付きの早期returnは既存の拒否境界へ残す。
export function renderCallJsx(stmt: NodePath<t.Statement>): NodePath<t.JSXElement> | null {
  if (stmt.isReturnStatement()) {
    const argument = stmt.get('argument')
    if (argument.isJSXFragment()) throw jsxFragmentError(argument.node)
    return argument.isJSXElement() ? argument : null
  }
  if (!stmt.isExpressionStatement()) return null
  const expr = stmt.get('expression')
  if (!expr.isCallExpression()) return null
  const callee = expr.node.callee
  if (callee.type !== 'Identifier' || callee.name !== 'render') return null
  const args = expr.get('arguments')
  if (args.length === 1 && args[0]!.isJSXFragment()) throw jsxFragmentError(args[0]!.node)
  if (args.length !== 1 || !args[0]!.isJSXElement()) {
    throw new Error('compile: render() takes exactly one JSX element (scope limit)')
  }
  return args[0] as NodePath<t.JSXElement>
}

export interface ComponentZones {
  varZoneStmts: NodePath<t.Statement>[]
  renderJsxPath: NodePath<t.JSXElement>
  movementZoneFns: HandlerFns
  mountHooks: MountHooks
  effectHooks: EffectHooks
}

function resolveOnMountExpression(
  expression: NodePath<t.Expression>,
): NodePath<t.ArrowFunctionExpression> | null {
  if (!expression.isCallExpression()) return null
  const callee = expression.node.callee
  if (callee.type !== 'Identifier' || callee.name !== 'onMount') return null
  const args = expression.get('arguments')
  if (args.length !== 1 || !args[0]!.isArrowFunctionExpression()) {
    throw new Error(
      'compile: onMount() takes exactly one zero-argument arrow function (scope limit)',
    )
  }
  const callback = args[0] as NodePath<t.ArrowFunctionExpression>
  if (callback.node.async) {
    throw compileErrorAtNode(
      'compile: onMount() initialization must be synchronous (scope limit)',
      callback.node,
    )
  }
  if (callback.node.params.length !== 0) {
    throw new Error('compile: onMount() callback must not take parameters (scope limit)')
  }
  return callback
}

export function resolveOnMountHook(
  stmt: NodePath<t.Statement>,
): NodePath<t.ArrowFunctionExpression> | null {
  if (!stmt.isExpressionStatement()) return null
  return resolveOnMountExpression(stmt.get('expression') as NodePath<t.Expression>)
}

function resolveEffectHook(
  stmt: NodePath<t.Statement>,
): NodePath<t.ArrowFunctionExpression> | null {
  if (!stmt.isExpressionStatement()) return null
  return resolveEffectExpression(stmt.get('expression') as NodePath<t.Expression>)
}

function resolveEffectExpression(
  expression: NodePath<t.Expression>,
): NodePath<t.ArrowFunctionExpression> | null {
  if (!expression.isCallExpression()) return null
  const callee = expression.node.callee
  if (callee.type !== 'Identifier' || callee.name !== 'effect') return null
  const args = expression.get('arguments')
  if (args.length !== 1 || !args[0]!.isArrowFunctionExpression()) {
    throw new Error(
      'compile: effect() takes exactly one zero-argument arrow function (scope limit)',
    )
  }
  const callback = args[0] as NodePath<t.ArrowFunctionExpression>
  if (callback.node.async) {
    throw compileErrorAtNode(
      'compile: effect() initialization must be synchronous (scope limit)',
      callback.node,
    )
  }
  if (callback.node.params.length !== 0) {
    throw new Error('compile: effect() callback must not take parameters (scope limit)')
  }
  return callback
}

function callbackSourceStarts(callbackPath: NodePath<t.ArrowFunctionExpression>): {
  bodySourceStart: number
} {
  const body = callbackPath.node.body
  return {
    bodySourceStart:
      body.type === 'BlockStatement' ? (body.body[0]?.start ?? body.start ?? 0) : (body.start ?? 0),
  }
}

// ADR-0008のゾーン構造(変数ゾーン→render()→動きゾーン)を、ctx を触らず
// 純粋に位置だけで特定する。same-file-component-composition: この特定
// ロジックはインライン化パス(compileComponent が動く前)からも同じ形で
// 要るため、compileComponent 本体から共有ヘルパーへ切り出した。
export function splitComponentZones(
  componentPath: NodePath<t.FunctionDeclaration>,
): ComponentZones {
  const stmts = componentPath.get('body.body') as NodePath<t.Statement>[]

  // UIゾーン(render() 文)の位置を特定する。ちょうど1つでなければならない。
  let renderIndex = -1
  let renderJsxPath: NodePath<t.JSXElement> | null = null
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]!
    // renderCallJsxがfragmentの返却を位置付きで先に拒否する。
    const jsx = renderCallJsx(stmt)
    if (stmt.isReturnStatement() && !jsx) {
      throw new Error(
        'compile: components declare UI with render(<JSX>) or return <JSX> (scope limit)',
      )
    }
    if (jsx) {
      if (renderIndex !== -1) {
        throw new Error(
          'compile: a component must contain exactly one render() call or return JSX (scope limit)',
        )
      }
      renderIndex = i
      renderJsxPath = jsx
    }
  }
  if (renderIndex === -1 || !renderJsxPath) {
    throw new Error(
      'compile: a component must contain a render(<JSX>) call or return JSX (scope limit)',
    )
  }

  const returnsUi = stmts[renderIndex]!.isReturnStatement()

  // 動きゾーン(render後): function宣言のみ。ハンドラ識別子参照の解決表に積む。
  const movementZoneFns: HandlerFns = new Map()
  const mountHooks: MountHooks = []
  const effectHooks: EffectHooks = []
  const varZoneStmts = stmts.slice(0, renderIndex).filter((stmt) => {
    if (!returnsUi) return true
    const mountHook = resolveOnMountHook(stmt)
    if (mountHook) {
      mountHooks.push(mountHook)
      return false
    }
    const effectHook = resolveEffectHook(stmt)
    if (effectHook) {
      effectHooks.push(effectHook)
      return false
    }
    if (stmt.isFunctionDeclaration() && stmt.node.id) {
      movementZoneFns.set(stmt.node.id.name, stmt)
      return false
    }
    return true
  })
  for (let i = renderIndex + 1; i < stmts.length; i++) {
    const stmt = stmts[i]!
    if (returnsUi && !stmt.isFunctionDeclaration()) {
      throw new Error(
        'compile: only function declarations are allowed after return JSX (scope limit)',
      )
    }
    const mountHook = resolveOnMountHook(stmt)
    if (mountHook) {
      mountHooks.push(mountHook)
      continue
    }
    const effectHook = resolveEffectHook(stmt)
    if (effectHook) {
      effectHooks.push(effectHook)
      continue
    }
    if (!stmt.isFunctionDeclaration() || !stmt.node.id) {
      throw new Error(
        'compile: only function declarations are allowed after render(); onMount() and effect() calls are also allowed (scope limit)',
      )
    }
    movementZoneFns.set(stmt.node.id.name, stmt as NodePath<t.FunctionDeclaration>)
  }

  return { varZoneStmts, renderJsxPath, movementZoneFns, mountHooks, effectHooks }
}

// ADR-0008: コンポーネント本体を「変数ゾーン → render() → 動きゾーン」の3構造で
// 走査する。ADR-0063のreturn JSXも同じUIゾーンへ変換する。
// UI宣言の欠如・複数、ゾーン配置違反はcompile errorで拒否する。
export function compileComponent(
  ctx: CompilerState,
  componentPath: NodePath<t.FunctionDeclaration>,
  instanceId: number,
  out: RenderOutput,
): string {
  try {
    return compileComponentUnchecked(ctx, componentPath, instanceId, out)
  } catch (error) {
    // 連結後ソースのAST位置を保持する。compileProject()側でこの位置を
    // 元モジュールの範囲へ戻すため、子componentの失敗を入口へ誤表示しない。
    if (error instanceof Error && !('loc' in error)) {
      Object.defineProperty(error, 'loc', { value: componentPath.node.loc, configurable: true })
    }
    throw error
  }
}

function compileComponentUnchecked(
  ctx: CompilerState,
  componentPath: NodePath<t.FunctionDeclaration>,
  instanceId: number,
  out: RenderOutput,
): string {
  const { varZoneStmts, renderJsxPath, movementZoneFns, mountHooks, effectHooks } =
    splitComponentZones(componentPath)

  // 変数ゾーン(render前): signal()/derived() の const 宣言のみ。function宣言
  // など他の文は processDeclarationStatement の scope limit が拒否する。
  // 先に宣言IDを登録しておくことで、derived()の式から後ろにあるderived()も
  // 依存先として解決できる。これにより、循環参照はビルド時実行のTDZエラー
  // ではなく、依存グラフの検査で報告できる。
  for (const stmt of varZoneStmts) {
    if (resolveContextProvider(ctx, stmt) || plainConstDeclarator(stmt)) continue
    prepareRootDeclaration(ctx, stmt, instanceId)
  }
  for (const stmt of varZoneStmts) {
    const plainConst = plainConstDeclarator(stmt)
    if (plainConst) {
      processPlainConst(ctx, plainConst, instanceId, out)
      continue
    }
    const contextProvider = resolveContextProvider(ctx, stmt)
    if (contextProvider) {
      const value = analyzeExpr(ctx, contextProvider.valuePath, instanceId)
      ctx.contextValues.set(contextProvider.key, {
        rendered: value.rendered,
        sourceRendered: value.sourceRendered,
        deps: value.deps,
      } satisfies ContextValue)
      continue
    }
    processDeclarationStatement(ctx, stmt, instanceId, out)
  }

  // cross-function-handler-writes: 呼び出し追跡(analyze.ts)が callee の
  // binding 同一性を確認できるよう、動きゾーン関数表を ctx へ載せる。
  ctx.movementFns = movementZoneFns

  for (const callbackPath of mountHooks) {
    const analysis = analyzeMountBody(ctx, callbackPath, instanceId)
    const mount: MountDecl = {
      finalizeBody: analysis.finalizeBody,
      hasCleanup: analysis.hasCleanup,
      writeDeclIds: analysis.writeDeclIds,
      directCollectionWriteDeclIds: analysis.directCollectionWriteDeclIds,
      ...callbackSourceStarts(callbackPath),
    }
    ctx.mounts.push(mount)
  }

  for (const callbackPath of effectHooks) {
    const analysis = analyzeEffectBody(ctx, callbackPath, instanceId)
    const effect: EffectDecl = {
      finalizeBody: analysis.finalizeBody,
      hasCleanup: analysis.hasCleanup,
      readDeclIds: analysis.readDeclIds,
      ...callbackSourceStarts(callbackPath),
    }
    ctx.effects.push(effect)
  }

  let html: string
  try {
    html = renderElement(ctx, renderJsxPath, instanceId, movementZoneFns)
  } catch (error) {
    if (error instanceof Error && !('loc' in error)) {
      Object.defineProperty(error, 'loc', { value: renderJsxPath.node.loc, configurable: true })
    }
    throw error
  }
  assertJsxRendered(ctx, componentPath)
  return html
}
