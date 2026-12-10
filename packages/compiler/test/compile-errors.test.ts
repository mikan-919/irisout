import { describe, expect, it } from 'vite-plus/test'
import { compile } from '../src/compiler.js'

// scope-limit-coverage: 非対応のトップレベル構文・宣言子形状が生の実行時
// エラー(ReferenceError 等)ではなく `compile:` エラーで拒否されることを
// 検証する(openspec: compile-error-coverage)。

describe('compile-error-coverage: 分割代入宣言子の明示拒否', () => {
  it('const [a] = signal(0) は scope limit で拒否される', () => {
    const source = `
export function Counter() {
  const [a] = signal(0);
  render(<div>{a()}</div>);
}
`
    expect(() => compile(source)).toThrow(/^compile:.*\(scope limit\)/)
  })
})

describe('compile-error-coverage: コンポーネント外トップレベル文の明示拒否', () => {
  it('コンポーネント外の const TAX = 1.1 は scope limit で拒否される', () => {
    const source = `
const TAX = 1.1;
export function Counter() {
  const count = signal(0);
  render(<div>{count() * TAX}</div>);
}
`
    expect(() => compile(source)).toThrow(/^compile:.*\(scope limit\)/)
  })
})

describe('compile-error-coverage: ビルド時実行エラーのラップ', () => {
  it('ビルド時実行で throw するソースは compile: で始まり cause を持つ', () => {
    // 構文検査は通過する(signal 呼び出しの引数式)が、ビルド時実行で
    // JSON.parse が SyntaxError を throw するソース。
    const source = `
export function Counter() {
  const count = signal(JSON.parse("{"));
  render(<div>{count()}</div>);
}
`
    let caught: unknown
    try {
      compile(source)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(Error)
    const err = caught as Error
    expect(err.message).toMatch(/^compile: build-time execution failed:/)
    expect(err.cause).toBeInstanceOf(Error)
  })
})

describe('compile-error-coverage: 描画木の外のJSXとfragmentの明示拒否', () => {
  // 描画木で処理しないJSXは式として生成コードへ渡り、ビルド時実行の構文エラーや
  // JSXを含むclient moduleになっていた。拒否文と元の位置を確認する。
  const outside = /^compile: JSX outside the UI tree is not supported yet.*\(scope limit\)/
  const fragment =
    /^compile: JSX fragments are not supported yet; wrap the children in one element \(scope limit\)/
  it.each([
    [
      'ハンドラー',
      `const n = signal(0)\n  render(<button onClick={() => { const el = <div />; n(1) }}>{n()}</button>)`,
      outside,
      '4:46',
    ],
    ['onMount', `render(<p>x</p>)\n  onMount(() => { console.log(<div />) })`, outside, '4:31'],
    [
      '属性値',
      `const n = signal(0)\n  render(<p title={n() ? <b /> : 'x'}>{n()}</p>)`,
      outside,
      '4:26',
    ],
    [
      'derived',
      `const n = signal(0)\n  const v = derived(() => (n() ? <b /> : null))\n  render(<p>{String(v())}</p>)`,
      outside,
      '4:34',
    ],
    [
      '二引数のmap',
      `const items = signal([1])\n  render(<ul>{items().map((item, index) => <li>{item}</li>)}</ul>)`,
      outside,
      '4:44',
    ],
    [
      '条件分岐のfragment',
      `const on = signal(true)\n  render(<main>{on() ? <><b>x</b></> : <span>n</span>}</main>)`,
      fragment,
      '4:24',
    ],
    [
      '一覧のFragment',
      `const items = signal([{ id: 1 }])\n  render(<ul>{items().map((item) => <Fragment key={item.id}><li>{item.id}</li></Fragment>)}</ul>)`,
      fragment,
      '4:37',
    ],
    ['子のfragment', `render(<main><><b>x</b></></main>)`, fragment, '3:16'],
    ['render()のfragment', `render(<><b>x</b></>)`, fragment, '3:10'],
  ])('%sのJSXを位置付きで拒否する', (_name, body, message, position) => {
    const source = `\nexport function App() {\n  ${body}\n}\n`
    expect(() => compile(source)).toThrow(message)
    expect(() => compile(source)).toThrow(`[<source>:${position}]`)
  })

  it('fragmentを返す部品はfragmentの位置で拒否する', () => {
    const source = `
function Pair() {
  return <><b>x</b><i>y</i></>
}
export function App() {
  render(<main><Pair /></main>)
}
`
    expect(() => compile(source)).toThrow(fragment)
    expect(() => compile(source)).toThrow('[<source>:3:10]')
  })

  it('描画木の要素、一覧、条件分岐、部品は受理する', () => {
    const source = `
function Badge({ label }) {
  render(<b>{label}</b>)
}
export function App() {
  const items = signal([{ id: 1 }])
  const on = signal(true)
  render(
    <main>
      <ul>{items().map((item) => <li key={item.id}>{item.id}</li>)}</ul>
      {on() ? <Badge label="on" /> : <span>off</span>}
    </main>,
  )
}
`
    expect(compile(source).initialHtml).toContain('<main><ul>')
  })
})
