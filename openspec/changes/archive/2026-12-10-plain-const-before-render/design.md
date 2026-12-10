# 設計

変数ゾーンの文のうち、単一の識別子へsignal()とderived()以外の値を代入する`const`を通常のconstとして扱う。初期値は`analyzeExpr`で解析し、状態への依存がある場合は拒否する。依存がなければ、clientの`declStatements`とビルド時実行・SSRの`instrumentedDeclStatements`へ同じ順序で`const`を出力する。参照する式は書き換えないため、作者の名前のまま解決する。SSRのsignal状態の復元は`let`の文だけを対象とするため、`const`は影響を受けない。

関数とclassの代入はUIより前の動きとして拒否する。`let`、分割代入はルートの変数ゾーンの規則を示す診断文で拒否し、構造unitの本体は従来の診断文を保つ。
