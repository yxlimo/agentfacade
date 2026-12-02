// test/sensenova/auth.ts — SenseNova 登录这一段：pkce、cookie 的拼法、错误的归类。
//
//   node --experimental-strip-types test/sensenova/auth.ts
//
// 离线：不发任何请求，也不碰真账号。

import "../shared/data-dir-setup.ts";
import {
  classify,
  cookieHeader,
  cookieValue,
  codeFrom,
  loginBody,
  loginChallengeFrom,
  pkcePair,
} from "../../lib/sensenova/auth.ts";
import { check, finish } from "../shared/harness.ts";

console.log("");
console.log("登录");

const pair = pkcePair();
check("verifier 是 base64url", /^[A-Za-z0-9_-]+$/.test(pair.codeVerifier), pair.codeVerifier.slice(0, 12));
check("challenge 也是 base64url", /^[A-Za-z0-9_-]+$/.test(pair.codeChallenge));
check("verifier 和 challenge 不是一回事", pair.codeVerifier !== pair.codeChallenge);
check("两次造出来的 verifier 不一样", pkcePair().codeVerifier !== pair.codeVerifier);

check(
  "challenge 从跳转地址里取",
  loginChallengeFrom("https://iam.example.cn/iam/authn/v1/auth/login?login_challenge=abc123") === "abc123",
);
check("地址不对时不炸", loginChallengeFrom("not a url") === "");
check("授权码从回调地址里取", codeFrom("https://platform.example.cn/?code=xyz&state=1") === "xyz");
check("回调地址里没有码就是空", codeFrom("https://platform.example.cn/") === "");

const body = loginBody("someone", "secret", "chal");
check("登录体有账号", body.username === "someone");
check("登录体有密码", body.password === "secret");
check("登录体有 challenge", body.challenge === "chal");
check("密码明文发，所以加密标志是 false", body.is_encrypt === false);

console.log("");
console.log("cookie");

const jar = [
  "oauth2_authentication_session=abc; Path=/; HttpOnly; Secure; SameSite=Lax",
  "oauth2_authentication_csrf=def; Path=/; HttpOnly; Secure",
];
check("取得到 cookie 的值", cookieValue(jar, "oauth2_authentication_session") === "abc");
check("取不到就是空", cookieValue(jar, "nope") === "");
check("属性不混进值里", !cookieValue(jar, "oauth2_authentication_csrf").includes("Path"));
check("cookie 头是分号隔开的", cookieHeader(jar) === "oauth2_authentication_session=abc; oauth2_authentication_csrf=def");

console.log("");
console.log("错误的归类");

const authError = classify(401, { message: "expired" }, "测试");
check("401 是会话过期", authError.kind === "auth", authError.kind);
check("403 是没有权限", classify(403, {}, "测试").kind === "forbidden");
check("429 是限流", classify(429, {}, "测试").kind === "rate");
check("400 是请求不对", classify(400, { message: "bad" }, "测试").kind === "request");
check("404 是接口不对", classify(404, {}, "测试").kind === "request");
check("500 是上游的问题", classify(500, {}, "测试").kind === "upstream");
check("错误信息里带着上游说的", classify(400, { message: "字段不对" }, "测试").message.includes("字段不对"));
check("错误信息是中文", /[一-龥]/.test(classify(401, {}, "测试").message));
check(
  "平台那套 details 里的理由也读得出来",
  classify(401, { code: 16, details: [{ reason: "Invalid access token" }] }, "测试").message.includes(
    "Invalid access token",
  ),
);

finish();
