// test/admin/service/platforms.ts — 平台增删改这一层（lib/admin/service/platforms.ts）：
// 删平台的时候连带清掉的东西。
//
//   node --experimental-strip-types test/admin/service/platforms.ts
//
// 离线：临时数据目录，不发真请求，不碰真凭据。
//
// 被测的是 deletePlatform：平台没了，它名下那些「按平台 id 记着的东西」也一起没了
// —— 人工写的模型元数据、上游会话映射。留着的话，下次用同一个 id 把平台建回来，它
// 会凭空继承旧设置：用户从没为这个新平台填过任何东西。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, section, finish } from "../../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "admin-service-platforms-"));
process.env.FACADE_DATA_DIR = tmp;

const { adminService } = await import("../../../lib/admin/service.ts");
const { store } = await import("../../../lib/store/index.ts");
const { createOpenPlatform } = await import("../../../lib/platform/open-platforms.ts");
const { listModelOverrides, upsertModelOverrides } = await import("../../../lib/catalog/model-overrides.ts");
const { upstreamSessionId } = await import("../../../lib/upstream/upstream-session.ts");

/** 这个平台名下的人工元数据有几行。 */
function overridesOf(platformId: string): number {
  return Number(
    (store()
      .prepare("SELECT COUNT(*) AS n FROM platform_model_override WHERE platform_id = ?")
      .get(platformId) as any)?.n ?? 0,
  );
}

/** 这个上游名下的会话映射有几行。 */
function sessionsOf(upstream: string): number {
  return Number(
    (store().prepare("SELECT COUNT(*) AS n FROM session_map WHERE upstream = ?").get(upstream) as any)?.n ?? 0,
  );
}

section("摆好要删的东西");

createOpenPlatform({ id: "residue-demo", label: "Residue Demo", baseUrl: "https://api.residue.test/v1" });
createOpenPlatform({ id: "keep-demo", label: "Keep Demo", baseUrl: "https://api.keep.test/v1" });

upsertModelOverrides("residue-demo", [{ id: "m-1", displayName: "自定义模型", contextWindow: 12345 }]);
upsertModelOverrides("keep-demo", [{ id: "m-2", displayName: "别人的" }]);
const keepBefore = overridesOf("keep-demo");

upstreamSessionId("residue-demo", "client-session-1");
// 先读一次：把人工元数据那份缓存读热，删平台之后「读回来是空的」才钉得住缓存
// 作废这件事（不预读的话，读的就是刚写完的那份）。
listModelOverrides("residue-demo");

section("删平台");

await (adminService as any).deletePlatform({ id: "residue-demo" }, {});

check("人工元数据没了", overridesOf("residue-demo") === 0, String(overridesOf("residue-demo")));
check("会话映射没了", sessionsOf("residue-demo") === 0, String(sessionsOf("residue-demo")));
check("面板读回来是空的", listModelOverrides("residue-demo").length === 0, String(listModelOverrides("residue-demo").length));
check("别的平台的人工条目还在", overridesOf("keep-demo") === 1, String(overridesOf("keep-demo")));

section("同 id 重建：不继承旧设置");

createOpenPlatform({ id: "residue-demo", label: "Residue Demo Again", baseUrl: "https://api.residue2.test/v1" });
check("重建之后人工条目是空的", listModelOverrides("residue-demo").length === 0, String(listModelOverrides("residue-demo").length));
check("别人的条目没被动", overridesOf("keep-demo") === keepBefore, String(overridesOf("keep-demo")));

// 面板那一层（走 admin service 的 listModelOverrides）：读回来也得是空的。
const listed = await (adminService as any).listModelOverrides({ platformId: "residue-demo" }, {});
check("面板接口读回来是空的", (listed?.overrides ?? []).length === 0, String((listed?.overrides ?? []).length));

finish();
