# 相対pathのimport.meta.url解決の拒否

`new URL('./x', import.meta.url)`は生成moduleの位置を基準にするため、元ファイルの隣の資源を読めない。入れ子のページでは構築時に資源が出力されず、開発時は仮想moduleのURLから解決される。誤ったURLを黙って作らないよう、`compileProject()`で拒否する。対象仕様は`multi-file-module-composition`。
