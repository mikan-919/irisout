---
title: 診断と対応範囲
description: scope limitの読み方、調査方法、現在の主な制約を説明する
slug: diagnostics
section: 診断と対応範囲
order: 1
---

# 診断と対応範囲

irisoutは静的に安全な更新経路を作れない構文を推測で処理せず、コンパイル時に拒否する。意図的な未対応範囲は`compile: ... (scope limit)`と表示される。

## 診断の読み方

診断には対象ファイル、行、列、拒否した構文が含まれる。まずその位置を小さい式へ分け、対応する記述へ置き換える。

- 条件分岐は`if`文ではなく、JSX内の三項演算子または`&&`にする。
- 一覧はJSX内で状態へ直接`.map()`し、項目へ`key`を付ける。
- DOMを直接扱う処理は`use=`または`onMount`へ置く。
- propsは引数で単純に分割代入し、別名やspreadを避ける。

## 主な境界

- ルート部品は参照されていないトップレベル関数を一つだけ置く。
- 状態宣言は`render()`より前、イベントとライフサイクルは後に置く。
- 部品の再帰、任意の部品値、循環moduleは扱わない。
- 状態を読む式は、子要素と同じ親に並べられない。`<p>{count()} <b>件</b></p>`は`<p><span>{count()}</span> <b>件</b></p>`のように式を要素で包む。0.3.9以降は、一覧と条件分岐の外にある状態を読まない式を子要素と並べられる。
- JSXは`render()`の要素とその子、key付き一覧の項目、条件分岐の枝にだけ書ける。イベント処理や属性値の中のJSXと、fragment(`<>...</>`、`<Fragment>`)は扱わない。複数の要素は一つの要素で包む。
- ブラウザ内コンパイラは相対import、外部import、ファイル読込みを扱わない。
- Motion拡張は`layout`、`layoutId`、`initial`、`animate`、`transition`、`AnimatePresence`内の`exit`を扱う。`AnimatePresence`は通常要素の子として置き、退場対象のmotion要素を直下の条件分岐またはkey付き一覧に置く。退場は`mode="sync"`に限る。`variants`とgesture属性は扱わない。
- 要求単位SSRではサーバーでイベント、ライフサイクル、`use`を実行しない。

## 不具合を報告する

次を残すと原因を切り分けやすい。

1. 最小化した元のJSX
2. 診断全文
3. `irisout`、Vite+、ブラウザの版
4. 開発時か本番ビルド時か
5. 期待したDOMと実際のDOM

実装済み範囲の一覧は[STATUS.md](https://github.com/mikan-919/irisout/blob/main/STATUS.md)、設計判断は[ADR一覧](https://github.com/mikan-919/irisout/tree/main/docs/adr)を参照する。
