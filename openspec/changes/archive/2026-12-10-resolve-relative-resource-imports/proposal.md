# 相対資源importの基準位置

入口以外のファイルに書いた相対の資源import(CSS、`?url`、`?worker`など)を、書いたファイルの位置から解決する。入れ子の`page.tsx`はHono連携の構築で`UNRESOLVED_IMPORT`となり、部品ファイルの`./card.css`は入口の隣のファイルとして出力されていた。対象仕様は`multi-file-module-composition`と`file-routing`。
