# 描画木の外のJSXとfragmentの拒否

描画木として処理しなかったJSXが式として生成コードへ残る不具合を修正する。イベント処理と`onMount`の中のJSXはJSXを含むclient moduleを出力し、属性値、`derived`、条件分岐や一覧のfragmentはビルド時実行の`Unexpected token '<'`で、位置を示さずに失敗していた。対象仕様は`compile-error-coverage`。
