// lib/admin/models.ts — 公布的模型（聚合路由）与各上游的模型目录。
//
// 门面：实现在 lib/admin/models/ 下，这里只把对外的名字原样再导出一次，
// 调用方照旧从这一个文件 import。
//
// 公布的模型是面板管的：对外的 id 背后有几个上游模型、怎么分流量。
// 它们的元数据可以留空，留空就是「上游说多少就是多少」—— 两个上游 fronts
// 同一个模型时，面板给的是两者里较小的那个上下文。
export { catalogModels, type CatalogModelView } from "./models/catalog.ts";
export {
  deletePublishedModel,
  publishedModels,
  savePublishedModel,
  type PublishedModelInput,
  type PublishedModelView,
  type PublishedTargetView,
} from "./models/published.ts";
