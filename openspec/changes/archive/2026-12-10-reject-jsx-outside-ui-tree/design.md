# 設計

`renderElement`が処理したJSX要素を`CompilerState.renderedJsx`へ記録する。`compileComponent`は描画木の処理後に部品関数を走査し、記録にないJSX要素とfragmentを、そのノードの位置を付けた`compile:`エラーで拒否する。描画木の外のJSXは、イベント処理、ライフサイクル、属性値、状態宣言など、どの解析経路を通ってもここで止まるため、各解析関数へ個別の検査を加えない。

fragmentは`render()`の引数、子要素、`<Fragment>`、部品の返り値で同じ診断文を使い、要素で包む対処を示す。fragmentを返す関数は部品として展開し、`renderCallJsx`で拒否する。従来は部品と認識されず、部品の参照が未対応という誤った診断と生成内部名を表示していた。fragmentの描画対応は、範囲markerを使う構造unitの変更が必要なため、利用例が出るまで扱わない。
