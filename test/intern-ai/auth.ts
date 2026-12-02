// test/intern-ai/auth.ts — 书生·端砚的登录这一层：错误怎么归类、登录体长什么样、
// 密码怎么加密、token 里读得出什么。
//
//   node --experimental-strip-types test/intern-ai/auth.ts
//
// 离线：只调纯函数，不碰网关。

import "../shared/data-dir-setup.ts";
import {
  captchaHeaders,
  classify,
  cookieHeader,
  encryptSecret,
  loginBody,
  pemFromRawPublicKey,
  ssoUidFromToken,
  tokenExpiryMs,
} from "../../lib/intern-ai/auth.ts";
import { check, finish, section } from "../shared/harness.ts";

section("错误的归类");

const captchaError = classify(200, { msgCode: "B0501", msg: "Human verification failed" }, "登录");
check("人机校验是单独一类", captchaError.kind === "captcha", captchaError.kind);
check("人机校验的错误说清楚了要什么", captchaError.message.includes("确认您不是机器人"), captchaError.message);
check("人机校验不是重试能解决的", captchaError.status === 503, String(captchaError.status));

check("401 是会话过期", classify(401, {}, "测试").kind === "auth");
check("A0202 也是会话过期", classify(200, { msgCode: "A0202" }, "测试").kind === "auth");
check("403 是没有权限", classify(403, {}, "测试").kind === "forbidden");
check("429 是限流", classify(429, {}, "测试").kind === "rate");
check("400 是请求不对", classify(400, {}, "测试").kind === "request");
check("A0101 是参数不对", classify(200, { msgCode: "A0101" }, "测试").kind === "request");
check("404 是接口不对", classify(404, {}, "测试").kind === "request");
check("500 是上游的问题", classify(500, {}, "测试").kind === "upstream");
check("错误信息里带着上游说的", classify(400, { msg: "字段不对" }, "测试").message.includes("字段不对"));
check("错误信息是中文", /[一-龥]/.test(classify(401, {}, "测试").message));

section("登录");

check("邮箱的 type 是 1", loginBody("a@b.com", "enc").type === "1"); // privacy:allow — 编造的样例 (fabricated sample)
check("手机号的 type 是 2", loginBody("13800000000", "enc").type === "2");
check("登录体里有账号", loginBody("13800000000", "enc").account === "13800000000");
check("登录体里是加密后的密码", loginBody("13800000000", "enc").password === "enc");
check("登录体记得住我", loginBody("13800000000", "enc").autoLogin === true);

check("没有人机校验就一个头都不带", Object.keys(captchaHeaders()).length === 0);
const capHeaders = captchaHeaders({ captchaVerifyParam: "p", sceneId: "s", prefix: "x" });
check("人机校验带三个头", Object.keys(capHeaders).length === 3, String(Object.keys(capHeaders).length));
check("人机校验的头名对", capHeaders.captchaVerifyParam === "p" && capHeaders.sceneId === "s" && capHeaders.prefix === "x");

// 公钥的包装：服务端给的是裸 base64 的 DER
const raw = "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCOst3X5k3uqRpKtFOfLQdh5ZyakdP0fnP6CyPs";
const pem = pemFromRawPublicKey(raw);
check("裸公钥补上了 PEM 头", pem.startsWith("-----BEGIN PUBLIC KEY-----"));
check("裸公钥补上了 PEM 尾", pem.trim().endsWith("-----END PUBLIC KEY-----"));
check("PEM 里有原来的内容", pem.replace(/\s+/g, "").includes(raw));
check("本来就是 PEM 的不动", pemFromRawPublicKey(pem) === pem);

// 密码加密：解开来必须是「账号||密码+时间戳」
const { constants, generateKeyPairSync, privateDecrypt } = await import("node:crypto");
const pair = generateKeyPairSync("rsa", { modulusLength: 1024 });
const pubPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
const encrypted = encryptSecret(pubPem, "13800000000", "s3cret");
const plain = privateDecrypt(
  { key: pair.privateKey, padding: constants.RSA_PKCS1_PADDING },
  Buffer.from(encrypted, "base64"),
).toString();
check("加密出来的是 base64", /^[A-Za-z0-9+/]+=*$/.test(encrypted));
check("解开是「账号||密码」", plain.startsWith("13800000000||s3cret"), plain.slice(0, 8));
const stamp = plain.slice("13800000000||s3cret".length);
check("解开的是十位 unix 秒", /^\d{10}$/.test(stamp), stamp);

section("token");

// 一个编出来的 JWT：载荷里 jti 是账号 id，exp 是到期时刻
const fakeJwt = (payload: Record<string, unknown>) =>
  `${Buffer.from(JSON.stringify({ typ: "JWT", alg: "HS512" })).toString("base64url")}.${Buffer.from(
    JSON.stringify(payload),
  ).toString("base64url")}.sig`;
const jwt = fakeJwt({ jti: "100000001", exp: 1793867171 });
check("从 token 里读出账号 id", ssoUidFromToken(jwt) === "100000001", ssoUidFromToken(jwt));
check("到期时刻是毫秒", tokenExpiryMs(jwt) === 1793867171000, String(tokenExpiryMs(jwt)));
check("不是 token 的时候不炸", ssoUidFromToken("not-a-jwt") === "");
check("坏 token 的到期时刻是 0", tokenExpiryMs("not-a-jwt") === 0);

section("cookie");

const jar = ["uaa-token=abc; Path=/; HttpOnly; Secure", "acw_tc=def; Path=/; HttpOnly"];
check("cookie 头是分号隔开的", cookieHeader(jar) === "uaa-token=abc; acw_tc=def", cookieHeader(jar));
check("属性不混进值里", !cookieHeader(jar).includes("HttpOnly"));

finish();
