// lib/sensenova/auth/redirect.ts — 从跳回来的地址里取值。
//
// 登录链有两处要读地址：进门时读 login_challenge，回调时读授权码。地址不对时
// 一律当作没有，调用方会报「上游没给出该给的东西」。

/** 从跳回来的地址里取出登录用的 challenge。 */
export function loginChallengeFrom(location: string): string {
  try {
    return new URL(location).searchParams.get("login_challenge") ?? "";
  } catch {
    return "";
  }
}

/** 从跳回来的地址里取出授权码。 */
export function codeFrom(location: string): string {
  try {
    return new URL(location).searchParams.get("code") ?? "";
  } catch {
    return "";
  }
}
