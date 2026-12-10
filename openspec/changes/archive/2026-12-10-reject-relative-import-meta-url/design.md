# 設計

module linkerが`URL`の構築で、第1引数が相対pathの文字列、第2引数が`import.meta.url`の形を見つけた場合に、`new URL()`の位置を付けた`compile:`エラーを返す。診断は元ファイルから解決される`?url`・`?worker`のimportを案内する。絶対pathやURLの第1引数、`import.meta.env`は生成moduleの位置に依存しないため受理する。

採らなかった案: 指定子を入口基準へ書き直す案は、開発時の`import.meta.url`が仮想moduleのURLのままで解決できない。`?url`のimportへ自動で置き換える案は、Workerの構築など`new URL()`に対するViteの専用処理と結果が異なるため採らない。仮想moduleを入口のディレクトリー内のURLで配信する案は、開発サーバーの要求URLから仮想moduleへ戻す処理が必要になるため、利用例が出るまで保留する。
