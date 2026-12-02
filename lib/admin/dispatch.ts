// lib/admin/dispatch.ts — 按契约在进程内调一次管理方法。
//
// 为什么有它：契约测试原本只能起服务（HTTP + 令牌）才拿得到答复，于是「答复跟契约
// 一致」这件事挂在一个很重的架子上：起网关、发请求、读令牌。这里把服务实现直接调
// 起来 —— adminService 本身就是纯 request→response 的函数（见 lib/admin/service.ts），
// 答复按线上同一份 JSON 选项序列化，所以进程内看到的形状就是线上看到的形状。
//
// 序列化选项只有一份（ADMIN_JSON_OPTIONS）：http.ts 也用它。两边各写一份字面量，
// 迟早有一边改了而另一边没改，于是测试与线上悄悄漂开 —— 那正是这个模块要防的事。

import { Code, ConnectError } from "@connectrpc/connect";
import { fromJson, toJson } from "@bufbuild/protobuf";
import { AdminService } from "../gen/agentfacade/admin/v1/admin_pb.ts";
import { adminService } from "./service.ts";
import { ADMIN_ERROR_HEADER } from "./error-codes.ts";

/**
 * 线上答复的 JSON 选项。
 *
 * 零值也写出来：proto3 默认不写零值，可面板上「待重启：否」与「这个字段没有」是
 * 两回事。http.ts 的 Connect 路由用的是同一份。
 */
export const ADMIN_JSON_OPTIONS = { alwaysEmitImplicit: true } as const;

/**
 * 解析请求的选项。
 *
 * 没见过的字段忽略：线上 Connect 的 JSON 解析器也是这个默认（拼错的字段名被当成
 * 没有给，不是 400），这里必须一样，否则进程内与线上的差别就成了测试自己造的。
 */
const ADMIN_READ_OPTIONS = { ignoreUnknownFields: true };

/** 一次调用的结果。失败是服务层抛出来的 Connect 错误，不是异常。 */
export type AdminCallResult =
  { ok: true; body: unknown } | { ok: false; code: Code; machineCode: string | null; message: string };

/**
 * 按方法名、用 proto 契约的 JSON 形状在进程内调一次管理方法。
 *
 * 方法名可以是契约里的名字（GetSystemStatus），也可以是实现上的名字
 * （getSystemStatus）。请求按契约解析，答复按契约序列化。
 *
 * 失败有两种：请求解析不了（invalid_argument，跟线上一致，没有机器码），与服务方法
 * 自己报的错（带机器码）不是一回事。别的异常原样抛出去 —— 那是真 bug，
 * 不该被这里吞掉。
 */
export async function callAdminMethod(method: string, requestJson: unknown): Promise<AdminCallResult> {
  const desc = AdminService.methods.find((m) => m.name === method || m.localName === method);
  if (!desc) {
    throw new Error(`没有这个管理方法：${method}`);
  }
  // SAFETY: adminService 的键就是契约里的 localName（Partial<ServiceImpl<>> 把每个方法
  // 都标成可选，TypeScript 没法从字符串键推出它是哪一个）
  const impl = (adminService as unknown as Record<string, unknown>)[desc.localName];
  if (typeof impl !== "function") {
    throw new Error(`管理方法没有实现：${desc.localName}`);
  }
  // 请求解析失败也是「一次失败的调用」，不是一个异常：线上 Connect 会把解析失败
  // 变成 invalid_argument 的错误答复（400），进程内要是抛出去，两边就对不上了 ——
  // 这条接缝本该防住的正是这种漂移。
  let request: unknown;
  try {
    request = fromJson(desc.input, (requestJson ?? {}) as never, ADMIN_READ_OPTIONS);
  } catch (err) {
    return {
      ok: false,
      code: Code.InvalidArgument,
      machineCode: null,
      message: String((err as Error)?.message ?? err),
    };
  }
  try {
    // 服务方法一个也不读 handler context（rg 查过 lib/admin/service/），但签名要一个。
    // 给一个最小的：方法描述 + 没有取消信号。
    const response = await (impl as (req: unknown, ctx: unknown) => unknown | Promise<unknown>)(request, {
      method: desc,
      signal: undefined,
    });
    return { ok: true, body: toJson(desc.output, response as never, ADMIN_JSON_OPTIONS) };
  } catch (err) {
    if (err instanceof ConnectError) {
      return {
        ok: false,
        code: err.code,
        machineCode: err.metadata.get(ADMIN_ERROR_HEADER) ?? null,
        message: err.rawMessage,
      };
    }
    throw err;
  }
}
