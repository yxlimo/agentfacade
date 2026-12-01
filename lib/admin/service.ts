// lib/admin/service.ts — 管理接口的 33 个方法。
//
// 数据都从已有的地方取：配置在 lib/system/config.ts，公布的模型在 lib/catalog/aggregate.ts，
// 权益在 lib/system/benefits.ts，凭据与余额在 lib/admin/accounts.ts 与
// lib/admin/upstreams.ts，用量在 lib/admin/usage.ts。这里只做一件事：把它们
// 摆成契约里的形状。
//
// 契约在 proto/agentfacade/admin/v1/admin.proto，生成物在 lib/gen/。改契约之后跑
// `mise run proto` 重新生成，这里跟着改。

import type { ServiceImpl } from "@connectrpc/connect";
import {AdminService} from "../gen/agentfacade/admin/v1/admin_pb.ts";

// 计费的形状在 lib/catalog/catalog-billing.ts 一处定：这一层只把它摆成契约里的样子。






// 视图函数分在 lib/admin/service/ 下：shared（小工具）、quota-view、account-view、
// platform-view、model-view。这里只把它们摆进契约的方法里。
import {quotaMessage} from "./service/quota-view.ts";
import { platformMethods } from "./service/platforms.ts";
import { platformKindMethods } from "./service/platform-kinds.ts";
import { systemMethods } from "./service/system.ts";
import { accountMethods } from "./service/accounts.ts";
import { credentialMethods } from "./service/credentials.ts";
import { loginMethods } from "./service/login.ts";
import { modelMethods } from "./service/models.ts";
import { usageMethods } from "./service/usage.ts";
import { balanceMethods } from "./service/balance.ts";
import { benefitMethods } from "./service/benefits.ts";
import { zcodeMethods } from "./service/zcode.ts";

export { quotaMessage };
/** 管理接口的实现。纯门面：各方法分片按域组合在这里。 */
export const adminService: Partial<ServiceImpl<typeof AdminService>> = {
  ...systemMethods,
  ...platformMethods,
  ...platformKindMethods,
  ...accountMethods,
  ...credentialMethods,
  ...loginMethods,
  ...modelMethods,
  ...usageMethods,
  ...balanceMethods,
  ...benefitMethods,
  ...zcodeMethods,
};
