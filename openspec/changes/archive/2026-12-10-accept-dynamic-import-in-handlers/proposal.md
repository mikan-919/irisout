# 部品のブラウザー処理での動的import

GitHub issue #8の期待どおり、`onMount`などブラウザーでだけ実行する部品の処理に書いた動的`import()`を受理し、Viteへ渡す。0.3.8でREADMEへ記載した別名の補助モジュールによる回避は、読み込み処理を共有する場合の方法として残す。対象仕様は`multi-file-module-composition`と`file-routing`。設計判断はADR-0073。
