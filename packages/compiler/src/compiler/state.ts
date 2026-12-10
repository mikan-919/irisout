// compile() 全体で共有するミュータブルな状態。analyze.ts / render.ts /
// decl-graph.ts はここで作った ctx を受け取って読み書きする。

import type { NodePath } from '@babel/traverse'
import type * as t from '@babel/types'

// DeclId と MarkerId はどちらも `m0`/`decl_0_42` のような文字列だが、
// 意味的に別物。ブランドしてコンパイル時に取り違えを防ぐ(実行時コストゼロ)。
export type DeclId = string & { readonly __brand: 'DeclId' }
export type MarkerId = string & { readonly __brand: 'MarkerId' }
export type ContextId = string & { readonly __brand: 'ContextId' }

export const toDeclId = (s: string): DeclId => s as DeclId
export const toMarkerId = (s: string): MarkerId => s as MarkerId
export const toContextId = (s: string): ContextId => s as ContextId

export type DeclKind = 'signal' | 'derived' | 'collection'

// signalToMarkers 確定後に、ハンドラ/action の実行境界へ挿入する更新文を
// 解決するための関数型。通常は個別の update_<name>() を返すが、複数の
// root signal が同じ marker を共有する場合は codegen が作った同期 batch
// を1回だけ呼ぶ文を返す。collection.update()を含むbatchでは、既存の
// 直接通知を更新境界まで抑止する必要があるため、その情報も返す。
export interface ResolvedUpdateCall {
  code: string
  needsCollectionBatch: boolean
}
export type ResolveUpdateCall = (
  ids: Set<DeclId>,
  directCollectionWriteDeclIds?: Set<DeclId>,
) => ResolvedUpdateCall

export interface TextContentPart {
  type: 'text'
  value: string
}
export interface ExprContentPart {
  type: 'expr'
  code: string
}
export type ContentPart = TextContentPart | ExprContentPart

export interface TextMarker {
  id: MarkerId
  kind: 'text'
  contentParts: ContentPart[]
}

// M2: onClick などのハンドラ1個分。writeDeclIds はこのハンドラが書き込む
// (呼び出しを検出した) root signal の declId 集合 -- compiler.ts の後段で
// マーカーを持つものだけに絞り込み、個別 update または同期 batch へ変換する。
export interface HandlerDecl {
  markerId: MarkerId
  eventName: string
  rendered: string
  /** 本体と入れ子関数の更新文をsignalToMarkers確定後に挿入する。 */
  finalize?: (resolveUpdateCall: ResolveUpdateCall) => string
  writeDeclIds: Set<DeclId>
  /** collection.update() の直接通知経路で書き込むcollection。通常の
   * keyed signal(next) setterとは異なり、同一スコープのbatch時だけ遅延する。 */
  directCollectionWriteDeclIds: Set<DeclId>
  /** ADR-0009: 第1仮引数(イベントオブジェクト)の authored 名。なければ null。 */
  param: string | null
  /** authored handlerがasync関数またはasync arrowか。 */
  async: boolean
  sourceStart: number
}

// ADR-0012: 動的属性バインディング1個ぶん。要素のマーカー id に相乗りする
// (text/handler と同じ前例)。deps はトップレベルでは markerDeps へ合流済み
// だが、ユニット内 splice 時の scope limit 判定にも使うため自身でも持つ。
export interface AttrBinding {
  markerId: MarkerId
  name: string
  /** 出力向け(update 用、read call を裸の識別子へ書き換え済み)。 */
  rendered: string
  /** SSR初期HTML向け。signal/derivedのread callを保持する。 */
  sourceRendered: string
  deps: Set<DeclId>
  /** 通常のHTML要素の選択class。SVGとカスタム要素の属性契約は変えない。 */
  classProperty?: boolean
  /** 安定した行キーとの厳密比較だけで決まる属性。選択前後の行へ直接通知する。 */
  keySelector?: { declId: DeclId; outputName: string; keyRendered: string }
}

// same-file-component-composition: 構造ユニット(list item/conditional
// branch)へインライン化されたコンポーネントの変数ゾーン宣言(CONTEXT.md
// 「ローカルsignal」)。module scope へは一切出さず、factory クロージャ内の
// `let`として宣言される(codegen.ts の generateFactory 参照)。
export interface LocalDecl {
  id: DeclId
  kind: DeclKind
  /** 出力向けの変数名(この unit の factory 内でのみ有効)。 */
  outputName: string
  /** 初期化式(出力向け、read call を裸の識別子へ書き換え済み)。 */
  rendered: string
  /** SSR初期HTML向け。local signal/derivedのread callを保持する。 */
  sourceRendered: string
}

// M5(ADR-0005): リストアイテム/条件分岐ブランチの中身。テンプレート HTML
// (data-iris-id 付き、ローカルスコープの marker/handler を含む)と、
// factory 関数生成に要る材料をまとめて持つ。ローカル marker はグローバルな
// ctx.markers には積まれない(factory 内のクローンをそのつど querySelector
// する専用スコープなので、update_<signal>() から辿る対象ではない)。
// M5.5: ネストした構造ユニット(list/conditional)も localMarkers に取り込まれる
// ― そのfactory・状態・binding cacheは外側factoryのクロージャ内に生成される。
export interface StructuralUnitBody {
  template: string
  localMarkers: (TextMarker | ListMarker | ConditionalMarker)[]
  localHandlers: HandlerDecl[]
  /** 構造unit内の`use=`。factory instanceが初期化と破棄を所有する。 */
  localActions: ActionDecl[]
  /** 構造unit内の`onMount`。factory instanceが初期化と破棄を所有する。 */
  localMounts: MountDecl[]
  /** 構造unit内の`effect`。factory instanceが再実行と破棄を所有する。 */
  localEffects: EffectDecl[]
  /** ADR-0012: このユニット専有の動的属性バインディング。 */
  localAttrBindings: AttrBinding[]
  /** same-file-component-composition: このユニット直下のローカルsignal宣言。 */
  localDecls: LocalDecl[]
  /** この構造単位で宣言された補助関数の名前。生成先の字句範囲を保つ。 */
  localFnNames: string[]
  /** 親のsignal/derivedに依存する本文・属性・入れ子unitの依存。 */
  rootDeps: Set<DeclId>
}

// リストアイテムの key(item から導出、素の式なのでラップしない)は、
// 生成された Map<key, handle> の索引にそのまま使う。
export interface ListMarker {
  id: MarkerId
  kind: 'list'
  /** `.map((item) => ...)` の item 仮引数の authored 名。 */
  itemParam: string
  /** `.map()` を呼ぶ対象配列の出力向けレンダー結果(裸の識別子または式)。 */
  arrayRendered: string
  /** SSR初期HTML向け。配列signalのread callを保持する。 */
  arraySourceRendered: string
  /** 配列式の依存。項目本文の依存を合流する前に保持する。 */
  arrayDeps: Set<DeclId>
  /** `key={...}` の出力向けレンダー結果(item 仮引数を参照する式)。 */
  keyRendered: string
  /** 配列式が直接、キー付き`signal()`を読んでいる場合の宣言ID。それ以外はnull。 */
  collectionDeclId: DeclId | null
  keySelector?: { declId: DeclId; outputName: string }
  mapUpdates?: boolean
  body: StructuralUnitBody
}

export interface ConditionalBranch {
  /** `&&`: 真のときのみ描画。三項: consequent/alternate それぞれに対応。 */
  body: StructuralUnitBody | null
}

export interface ConditionalMarker {
  id: MarkerId
  kind: 'conditional'
  /** 条件式の出力向けレンダー結果。 */
  condRendered: string
  /** SSR初期HTML向け。条件signalのread callを保持する。 */
  condSourceRendered: string
  /** true: branches[0]=真, false=なし(`&&`)。false: branches[0]=consequent, branches[1]=alternate(三項)。 */
  isLogical: boolean
  branches: ConditionalBranch[]
}

// ADR-0011: `use={fn}`のトップレベル要素マーカー。返り値がある action は
// action 呼び出し対象を hydrate で検証するため push される。destroy-only action
// も要素マーカーを必要とするが、signalToMarkers には登録しない。中身(本体・返り値のレンダー済みテキスト)は signalToMarkers
// 確定後にしか確定しない(ActionDecl.finalizeBody)ため、Marker
// 自体はワイヤリングの目印(id のみ)に留める。
export interface ActionMarker {
  id: MarkerId
  kind: 'action'
}

export type Marker = TextMarker | ListMarker | ConditionalMarker | ActionMarker

// ADR-0011: 要素の`use=`1つぶんの解析結果。読み取り書き換え・書き込みの
// assignment化・ネストした関数本体への再帰(design D4-1)は分析時に確定するが、
// 挿入される`update_*()`/batch呼び出し名はsignalToMarkers確定後にしか分から
// ないため、本体・返り値(update/destroy object を含む)の最終テキストは
// finalize 関数として遅延する。
export interface ActionDecl {
  markerId: MarkerId
  /** action本体の第1仮引数(要素自身)の authored 名。0引数なら null。 */
  elParam: string | null
  finalizeBody: (resolveUpdateCall: ResolveUpdateCall) => string
  /** 更新関数または { update?, destroy? } を返す経路がある。 */
  hasResult: boolean
  /** 返り値のupdateが読むsignal/derived。構造unitの親依存へ合流する。 */
  resultDeps: Set<DeclId>
  /** action本体・返り値のupdateが書く宣言。字句範囲検証に使う。 */
  writeDeclIds: Set<DeclId>
  directCollectionWriteDeclIds: Set<DeclId>
  bodySourceStart: number
}

// ルートcomponentの`onMount(() => ...)` 1個ぶんの解析結果。actionと同じ
// 本体解析を使うが、要素を受け取らず、返り値はunmount時だけ呼ぶcleanup関数
// に限定する。cleanup本体へ更新呼び出しを挿入しないのは、componentが既に
// 破棄される段階でDOM更新を発生させないためである。
export interface MountDecl {
  finalizeBody: (resolveUpdateCall: ResolveUpdateCall) => string
  hasCleanup: boolean
  writeDeclIds: Set<DeclId>
  directCollectionWriteDeclIds: Set<DeclId>
  bodySourceStart: number
}

// ルートcomponentの`effect(() => ...)` 1個ぶんの解析結果。依存は本体の
// readだけを保持し、cleanupのreadは再実行条件に含めない。effect本体の
// signal書き込みはanalyze.tsで拒否するため、finalizeBodyへ渡す更新解決は
// 既存actionと共有できるが実際には空になる。
export interface EffectDecl {
  finalizeBody: (resolveUpdateCall: ResolveUpdateCall) => string
  hasCleanup: boolean
  readDeclIds: Set<DeclId>
  bodySourceStart: number
}

export interface ContextDecl {
  id: ContextId
  /** createAsyncContext()の値を扱うcontextか。runtime awaitは生成しない。 */
  async: boolean
  /** createContext()のdefaultValue。build時と生成時で同じ式を使う。 */
  defaultRendered: string
  defaultSourceRendered: string
}

export interface ContextValue {
  rendered: string
  sourceRendered: string
  deps: Set<DeclId>
}

// compileProjectのmodule先頭に置く共有signal/derived/collection。生成moduleのmodule
// scopeへ一度だけ出力する。shared signal/collectionだけがcomponent instanceの購読対象で、
// shared derivedはそのsignal/collectionを読む読み取り専用関数として共有する。
export interface SharedDecl {
  id: DeclId
  kind: 'signal' | 'derived' | 'collection'
  outputName: string
  /** signal/collectionの初期値、またはderivedの関数式。 */
  rendered: string
  /** build時実行向けの初期値、またはderivedの関数式。 */
  sourceRendered: string
  /** collectionのkey selector。collection以外では未設定。 */
  keyRendered?: string
  /** build時実行向けcollectionのkey selector。collection以外では未設定。 */
  keySourceRendered?: string
}

// cross-function-handler-writes: ハンドラ/action から追跡対象として呼ばれた
// 動きゾーン関数の解析結果。writeDeclIds は自分の本体が直接書く root signal
// (推移解決済み)、calleeNames は自分が呼ぶ別の追跡関数。推移的な書き込み
// 集合は呼び出しグラフを visited-set で辿って求める(自己/相互再帰を安全に
// 打ち切る)。同期helperは呼出し元の更新を共有し、async helperと内側のcallbackは
// 自身の関数出口で更新する。全書込みと同期の直接書込みを分けて保持する。
export interface TrackedFn {
  finalize: (resolveUpdateCall: ResolveUpdateCall) => string
  finalizeCleanup: () => string
  node: t.FunctionDeclaration
  allWriteDeclIds: Set<DeclId>
  allCollectionWriteDeclIds: Set<DeclId>
  name: string
  /** authored の仮引数テキスト(括弧なし。0引数なら空文字列)。 */
  paramSource: string
  /** authored movement-zone functionがasyncか。 */
  async: boolean
  writeDeclIds: Set<DeclId>
  directCollectionWriteDeclIds: Set<DeclId>
  calleeNames: Set<string>
}

export interface CompilerState {
  source: string

  // compileProject()でリンクされたmoduleの通常関数・const名。handler/action
  // 内の呼び出しはmovement-zone関数の追跡対象ではなく、生成moduleの補助宣言へ
  // 解決する。compile(source)では空集合。
  supportNames: Set<string>

  // same-file-component-composition: props置換・AST生成・識別子変更を受けた
  // ノード。analyze.tsはこの集合を見て、該当する式を元ソースのstart/endから
  // 切り出さずASTコード生成へ切り替える。
  transformedNodes: Set<t.Node>

  // 描画木として処理したJSX要素。描画木の外に残ったJSXは式としてそのまま
  // 生成コードへ渡るため、compileComponentの最後に位置付きで拒否する。
  renderedJsx: Set<t.Node>

  // key: `${instanceId}:${declaratorStart}:${bindingName}` -> declId。同じ
  // コンポーネントを複数箇所へインライン化するとstart位置は同じになるため、
  // hygienic rename後のbinding名まで含めて呼び出し箇所を区別する。
  declIdByKey: Map<string, DeclId>
  declKind: Map<DeclId, DeclKind>
  declOutputName: Map<DeclId, string> // declId -> hygienic な出力識別子
  derivedDeps: Map<DeclId, Set<DeclId>> // declId -> Set<declId>
  // declId(derived のみ) -> 出力向け(call-stripped)にレンダーされた再計算式。
  // ADR-0006: 出力側は signal()/derived() ラッパーを持たないので、依存する
  // root signal の update_* 内でこの式を直接代入して derived を再計算する。
  derivedRecompute: Map<DeclId, string>
  // collection declId -> identity selector。生成コードのindex管理に使う。
  collectionKeyRendered: Map<DeclId, string>
  usedOutputNames: Set<string>

  markers: Marker[]
  markerDeps: Map<MarkerId, Set<DeclId>> // markerId -> Set<declId>(直接依存、推移閉包を取る前)
  handlers: HandlerDecl[]
  actions: ActionDecl[]
  /** ルートcomponentの`onMount`。構造unit内では収集しない。 */
  mounts: MountDecl[]
  /** ルートcomponentの`effect`。構造unit内では収集しない。 */
  effects: EffectDecl[]
  /** top-level createContext() declarations keyed by lexical binding. */
  contexts: Map<ContextId, ContextDecl>
  contextIdByKey: Map<string, ContextId>
  /** render/analyze中の現在unitへ見えるprovider値。終了時に復元する。 */
  contextValues: Map<ContextId, ContextValue>
  attrBindings: AttrBinding[] // ADR-0012: 動的属性(トップレベル+splice前のユニット内)

  markerCounter: number
  instanceCounter: number

  // cross-function-handler-writes: 動きゾーン(render 後)の function 宣言表。
  // render.ts の一時 handlerFns と同じ内容を、呼び出し追跡(callee の binding
  // 同一性確認)のため analyze.ts から参照できるよう ctx へ載せる。
  movementFns: Map<string, NodePath<t.FunctionDeclaration>>
  // 追跡対象として呼ばれる関数(名前 → 解析結果)。元の定義に対応する
  // instance/factoryへ通常版と必要な後始末版だけを生成する。
  trackedFns: Map<string, TrackedFn>
  analyzedFunctions: Set<t.Function>
  ownedRowArrays: Map<t.Node, boolean>
  mutableRowArrays: Map<t.Node, boolean>
  listMapDeclIds: Set<DeclId>
  cleanupFunctionNames: Map<t.Function, string>
  /** ADR-0071: 返却する識別子ごとの契約。trueは更新、falseは後始末。 */
  lifecycleResultReferences: Map<t.Identifier, boolean>

  // same-file-component-composition: 構造ユニットへインライン化された
  // ローカルsignal/derived の declId 集合(CONTEXT.md「ローカルsignal」)。
  // グローバルな signalToMarkers/module update_* へは絶対に合流させない
  // (design.md D6 ― 漏れるとモジュールスコープに存在しない変数を参照する
  // 壊れたコードになる)。
  localDeclIds: Set<DeclId>

  /** compileProjectで収集したmodule共有signal/derived。 */
  sharedDecls: SharedDecl[]
  sharedDeclIdByBindingKey: Map<string, DeclId>
  sharedDeclIds: Set<DeclId>
  usedSharedDeclIds: Set<DeclId>
}

export function createCompilerState(
  source: string,
  transformedNodes: Set<t.Node> = new Set(),
  supportNames: Set<string> = new Set(),
): CompilerState {
  return {
    source,
    supportNames,
    transformedNodes,
    renderedJsx: new Set(),
    declIdByKey: new Map(),
    declKind: new Map(),
    declOutputName: new Map(),
    derivedDeps: new Map(),
    derivedRecompute: new Map(),
    collectionKeyRendered: new Map(),
    usedOutputNames: new Set(),
    markers: [],
    markerDeps: new Map(),
    handlers: [],
    actions: [],
    mounts: [],
    effects: [],
    contexts: new Map(),
    contextIdByKey: new Map(),
    contextValues: new Map(),
    attrBindings: [],
    markerCounter: 0,
    instanceCounter: 0,
    movementFns: new Map(),
    trackedFns: new Map(),
    analyzedFunctions: new Set(),
    ownedRowArrays: new Map(),
    mutableRowArrays: new Map(),
    listMapDeclIds: new Set(),
    cleanupFunctionNames: new Map(),
    lifecycleResultReferences: new Map(),
    localDeclIds: new Set(),
    sharedDecls: [],
    sharedDeclIdByBindingKey: new Map(),
    sharedDeclIds: new Set(),
    usedSharedDeclIds: new Set(),
  }
}

export const declKey = (instanceId: number, start: number, bindingName: string): string =>
  `${instanceId}:${start}:${bindingName}`

export function nextMarkerId(ctx: CompilerState): MarkerId {
  return toMarkerId(`m${ctx.markerCounter++}`)
}

export function assignOutputName(ctx: CompilerState, naturalName: string, id: DeclId): string {
  let candidate = naturalName
  let n = 1
  while (ctx.usedOutputNames.has(candidate)) candidate = `${naturalName}$${n++}`
  ctx.usedOutputNames.add(candidate)
  ctx.declOutputName.set(id, candidate)
  return candidate
}
