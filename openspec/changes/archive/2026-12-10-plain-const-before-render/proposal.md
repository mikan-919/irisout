# render()前の通常のconst

ルート部品の`render()`より前に、状態を読まない通常の`const`を置けるようにする。ADR-0008の変数ゾーンの定義に合わせ、公開版0.3.7の試用Aで止まった`const requests = { active: true }`の拒否を外す。対象仕様は`component-authoring-zones`。設計判断はADR-0074。
