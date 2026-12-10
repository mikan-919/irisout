# multi-file-module-composition

## Purpose

入口moduleから相対importした小規模な`.js`/`.jsx` moduleを、実行時component
runtimeなしで一つの生成moduleへ合成する。コンポーネントはコンパイル時に消え、
通常の補助関数と不変定数は必要なJavaScriptとして残る。

## Requirements

### Requirement: 相対moduleの静的解決

`compileProject(entryPath)`は入口から辿れる`./`または`../`の静的importを解決し、
`.js`/`.jsx`のmoduleを依存順にリンクしなければならない(SHALL)。

#### Scenario: 別ファイルcomponentをJSXで使う

- **WHEN** entryが`import { Child } from './Child.jsx'`を持ち、JSXで`<Child />`を使う
- **THEN** compileProjectは成功し、生成moduleに`Child`の実行時呼び出しを残さない

#### Scenario: 複数段の相対import

- **WHEN** entryがcomponentをimportし、そのcomponentが`../lib/format.js`をimportする
- **THEN** 両方のmoduleが解決され、初期HTMLとmount後のDOMが生成できる

### Requirement: helperとimmutable constの利用

リンクしたmoduleの通常のfunction declarationと単純な`const`を、JSX式、derived、
handler、component propsの実引数から利用できなければならない(SHALL)。補助宣言は
生成moduleの通常のJavaScriptとして一度だけ出力しなければならない(SHALL)。

#### Scenario: imported helperが複数のauthoring位置で動く

- **WHEN** helper functionとconstantを別moduleからimportし、JSX式、derived、handler、
  propsの実引数で利用する
- **THEN** build-time executionが初期値を計算し、生成moduleのevent後DOMもhelperの
  結果を使う

### Requirement: componentのコンパイル時消滅

リンクしたcomponentは既存のASTインライン化で処理し、生成moduleへcomponent function、
props object、汎用component runtimeを出力してはならない(SHALL NOT)。

#### Scenario: component境界を生成物へ残さない

- **WHEN** entryが別moduleのcomponentをJSXで参照する
- **THEN** component functionの実行時呼び出しとcomponent runtimeを含まない生成moduleを出力する

### Requirement: 既存単一file APIの互換性

既存の`compile(source)`は引き続き単一sourceを受理し、既存の単一file fixtureと
テストを壊してはならない(SHALL)。module解決は`compileProject`へ分離する。

#### Scenario: compile(source)のimport境界

- **WHEN** 呼び出し側が単一sourceの`compile(source)`へimport文を渡す
- **THEN** 既存の単一file APIはmodule解決を行わず、`compile:`エラーを返す

### Requirement: 未対応module機能の明示拒否
未解決path、部品関数の外のdynamic import、相対moduleのnamespace/side-effect import、re-export、循環依存、トップレベル副作用、直接形でないトップレベルのstateは`compile:`で始まるエラーを返さなければならない(SHALL)。黙って無視してはならない(SHALL NOT)。外部packageとVite資源のimportはリンク対象にせず、生成moduleへ保存しなければならない(SHALL)。生成moduleの相対指定子は入口moduleのディレクトリーを基準としなければならず(SHALL)、依存moduleの相対資源importはqueryとhashを保ったまま入口基準のpathへ書き直さなければならない(SHALL)。

#### Scenario: 未対応module構文を拒否する
- **WHEN** module graphに補助関数またはmodule直下のdynamic import、相対moduleのnamespace/side-effect import、re-export、循環依存、または二引数のmodule scope signalが含まれる
- **THEN** compileProjectは生成物を作らず、原因を示す`compile:`エラーを返す

#### Scenario: 外部importと資源importを保存する
- **WHEN** module graphが外部package、CSS、`?url`、`?worker`をimportする
- **THEN** compileProjectはimportを生成moduleへ残し、相対資源のpathを監視対象へ含める
- **AND** 外部packageの本体をirisoutの部品として解析しない

#### Scenario: 依存moduleの相対資源importを入口基準へ書き直す
- **WHEN** 入口`src/main.jsx`がimportする`src/components/Card.jsx`が`./card.css`と`./icon.svg?url`をimportする
- **THEN** 生成moduleは`./components/card.css`と`./components/icon.svg?url`をimportする
- **AND** 入口moduleが書いた相対資源の指定子は変更しない

#### Scenario: 相対pathとimport.meta.urlのnew URL()を拒否する
- **WHEN** module graphの部品が`new URL('./worker.js', import.meta.url)`を書く
- **THEN** 生成moduleの`import.meta.url`は元ファイルの位置を指さないため、compileProjectは`new URL()`の元の位置と`?url`・`?worker`のimportを示す`compile:`エラーを返す
- **AND** 絶対pathの`new URL('/api', import.meta.url)`と`import.meta.env`は受理する

#### Scenario: module共有signalを受理する
- **WHEN** module graphに単純な`const count = signal(initial)`が含まれ、componentがcountを読む
- **THEN** compileProjectはそのsignalをmodule共有cellとして一度だけ生成し、component instanceごとの更新購読を出力する

#### Scenario: module共有derivedを受理する
- **WHEN** module graphに`const doubled = derived(() => count() * 2)`が含まれ、componentが`doubled()`を読む
- **THEN** compileProjectはderived関数をmodule scopeへ一度だけ生成し、`count`の更新時に既存のcomponent instance更新経路から値を再評価する

#### Scenario: module共有collectionを受理する
- **WHEN** module graphに配列を初期値とする一引数signalが含まれ、componentがそのbindingを読む
- **THEN** compileProjectは通常の共有signalをmodule scopeへ一度だけ生成し、各component instanceのList更新経路を購読させる

### Requirement: 部品のブラウザー処理での動的import

`compileProject()`は部品関数の中にある`import()`を生成moduleへ残さなければならない(SHALL)。指定子は文字列リテラルまたは式を含まないテンプレートリテラルに限り、相対指定子は書いたファイルの位置から入口moduleのディレクトリー基準へ書き直さなければならない(SHALL)。ビルド時実行とSSRで評価する状態の初期値、`derived`、描画する式に`import()`が残る場合は、元の位置を示す`compile:`エラーを返さなければならず(SHALL)、`import()`を実行してはならない(SHALL NOT)。SSR生成物へ動的importを含めてはならない(SHALL NOT)(ADR-0073)。

#### Scenario: onMountの動的importを生成moduleへ残す

- **WHEN** 入口がimportする`components/Panel.jsx`の`onMount`が`import('./panel-lib.js')`を呼び、入口のイベント処理が`import('./root-lib.js')`を呼ぶ
- **THEN** client生成moduleは`import("./components/panel-lib.js")`と`import('./root-lib.js')`を含む
- **AND** SSR生成物はどちらの指定子も含まない

#### Scenario: ビルド時実行とSSRで評価する位置を拒否する

- **WHEN** 状態の初期値、`derived`、または描画する式に`import('./a.js')`を書く
- **THEN** clientとSSRのどちらのtargetも、指定子の元の位置を示す`compile:`エラーを返す

#### Scenario: 指定子と置き場所を限定する

- **WHEN** `import()`の指定子が式である、第二引数を持つ、または補助関数かmodule直下に書かれている
- **THEN** compileProjectは`import()`の元の位置を示す`compile:`エラーを返す

#### Scenario: 文字列中のimport表記を拒否しない

- **WHEN** 状態の初期値が文字列`'import(x)'`を含む
- **THEN** compileProjectは成功し、初期HTMLへその文字列を出力する

### Requirement: Vite通常経路

`apps/demos`の通常buildは入口pathをcompilerへ渡し、複数module fixtureの初期HTMLと
hydrate用JavaScriptを生成しなければならない(SHALL)。生成物には`signal(`、`derived(`、
component functionの実行時呼び出しを含めてはならない(SHALL NOT)。

#### Scenario: 分割fixtureをVite buildする

- **WHEN** `IRISOUT_ENTRY`へ複数module fixtureのentry pathを設定してデモをbuildする
- **THEN** `index.html`へ初期HTML、`app.js`へhydrate codeが出力され、component functionと
  build-time用state wrapperは出力されない

#### Scenario: 生成moduleの相対importを入口ファイルから解決する

- **WHEN** Vite rootの`src/App.jsx`を入口とし、入口が`./app.css`、依存moduleが`./card.css`を
  importし、Vite rootと`src/`にも同名のCSSがある
- **THEN** Viteの構築と開発サーバーは`src/app.css`と依存module側の`card.css`を読み込み、
  同名の別ファイルを読み込まない
