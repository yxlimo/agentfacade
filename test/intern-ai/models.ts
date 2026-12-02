// test/intern-ai/models.ts — 书生·端砚的模型清单：两份清单怎么合、能力名怎么认。
//
//   node --experimental-strip-types test/intern-ai/models.ts
//
// 离线：只调纯函数，不碰网关。

import "../shared/data-dir-setup.ts";
import { check, section, finish } from "../shared/harness.ts";
import { mergeCatalogModels, hasCapability, parseModelList, parseModelRow } from "../../lib/intern-ai/models.ts";

section("两份清单合起来");

const inferenceOnly = [{ id: "intern-s2", name: "intern-s2", contextLength: 0, inputTypes: [], capabilities: [], capabilitiesEn: [], supportedProtocols: [] }];
const consoleList = [
  {
    id: "intern-s2",
    name: "Intern S2",
    contextLength: 131072,
    inputTypes: ["text"],
    capabilities: ["深度思考", "工具调用"],
    capabilitiesEn: ["reasoning", "tool_call"],
    supportedProtocols: ["openai_chat"],
  },
];
const merged = mergeCatalogModels(inferenceOnly, consoleList);
check("推理端的清单说了算：有哪些模型", merged.length === 1 && merged[0]?.id === "intern-s2");
check("上下文来自控制台那份清单", merged[0]?.contextLength === 131072, String(merged[0]?.contextLength));
check("中文的能力名认得出来", merged[0]?.toolCall === true && merged[0]?.reasoning === true);
check("名字用控制台那份的（推理端只给 id）", merged[0]?.name === "Intern S2", String(merged[0]?.name));

const noConsole = mergeCatalogModels(inferenceOnly, []);
check("控制台那份没有的时候，上下文就是不知道", noConsole[0]?.contextLength === 0);
check("控制台那份没有的时候，工具调用按有算（推理端就是 OpenAI 的接口）", noConsole[0]?.toolCall === true);

check("英文的能力名认得出来", hasCapability(["tool_call"], "tool") && hasCapability(["reasoning"], "reasoning"));
check("中文的能力名认得出来", hasCapability(["工具调用"], "tool") && hasCapability(["深度思考"], "reasoning"));
check("没有就说没有", hasCapability([], "tool") === false && hasCapability(["json_mode"], "reasoning") === false);

section("模型清单");

const modelList = parseModelList({
  object: "list",
  data: [{ id: "intern-s2", object: "model" }],
  models: [{ name: "intern-decision-4b", description: "决策模型", release_date: "2026-01-01" }],
});
check("生成模型读到了", modelList.models.length === 1 && modelList.models[0]!.id === "intern-s2");
check("决策模型是并列的另一个数组", modelList.decisionModels.length === 1);
check("决策模型的 id 在 name 里", modelList.decisionModels[0]!.name === "intern-decision-4b");
check("决策模型的发布日期读到了", modelList.decisionModels[0]!.releaseDate === "2026-01-01");
check("空的回答不炸", parseModelList(null).models.length === 0);

const row = parseModelRow({
  id: "deepseek-v4-pro-0813",
  display_name: "DeepSeek-V4-Pro-0813",
  context_length: 1048576,
  input_types: ["text", "image"],
  capabilities: ["工具调用", "科学推理"],
  supported_protocols: ["openai_chat", "anthropic_messages", "openai_responses"],
});
check("模型的 id 读到了", row.id === "deepseek-v4-pro-0813");
check("上下文长度是数字", row.contextLength === 1048576);
check("输入模态读到了", row.inputTypes.join(",") === "text,image");
check("能力读到了", row.capabilities.length === 2);
check("支持的协议读到了", row.supportedProtocols.length === 3);
check("空的一行也不炸", parseModelRow({}).id === "");

finish();
