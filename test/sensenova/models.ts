// test/sensenova/models.ts — SenseNova 的模型清单那一行。
//
//   node --experimental-strip-types test/sensenova/models.ts
//
// 离线：用的数据是编出来的，不碰真账号，也不发任何请求。

import "../shared/data-dir-setup.ts";
import { parseModelRow } from "../../lib/sensenova/models.ts";
import { check, finish } from "../shared/harness.ts";

console.log("");
console.log("模型清单");

const model = parseModelRow({
  id: "sensenova-6.8-flash-lite",
  name: "SenseNova 6.8 Flash Lite",
  context_length: 1048576,
  max_output_length: 65536,
  input_modalities: ["text"],
  output_modalities: ["text"],
  supported_features: ["tools", "reasoning"],
});
check("模型的 id 读到了", model.id === "sensenova-6.8-flash-lite");
check("上下文长度是数字", model.contextLength === 1048576);
check("能力清单读到了", model.features.join(",") === "tools,reasoning");
check("空的一行也不炸", parseModelRow({}).id === "");

finish();
