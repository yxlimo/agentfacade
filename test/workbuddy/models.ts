// test/workbuddy/models.ts — WorkBuddy 的思考档位（clampEffort）。
//
//   node --experimental-strip-types test/workbuddy/models.ts
//
// 离线：纯函数，不连上游。

import "../shared/data-dir-setup.ts";
import { check, finish } from "../shared/harness.ts";

const { clampEffort } = await import("../../lib/workbuddy/models.ts");
console.log("");
console.log("the thinking level");

check("a level the model supports is kept", clampEffort("high", ["low", "high", "max"]) === "high");
check("a level above the supported ones steps down", clampEffort("medium", ["low", "high", "max"]) === "low");
check("the level below the asked one is used", clampEffort("xhigh", ["low", "high", "max"]) === "high");
check("a level that is not a level falls back to the smallest", clampEffort("wild", ["low", "high"]) === "low");
check("max becomes high when the model lists no levels", clampEffort("max", []) === "high");
check("xhigh becomes high when the model lists no levels", clampEffort("xhigh", []) === "high");
check("low stays low when the model lists no levels", clampEffort("low", []) === "low");

finish();
