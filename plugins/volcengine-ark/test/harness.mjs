// 插件测试薄封装：只做三件事——启动真实 pluginrt 运行器会话、提供本地假上游、
// 读 fixtures。插件源码始终在 Go 宿主进程的 moejs 运行时里执行，Node 不 import
// index.js，也不手写 host 桩。
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  startPluginTest,
  startFakeUpstream,
} from "agentfacade-plugin-test-sdk";

export const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));

export async function withPlugin(options, fn) {
  const session = await startPluginTest({ dir: PLUGIN_DIR, ...options });
  try {
    return await fn(session);
  } finally {
    await session.close();
  }
}

export function fixtureText(name) {
  return fs.readFileSync(
    fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)),
    "utf8",
  );
}

export function fixtureJson(name) {
  return JSON.parse(fixtureText(name));
}

export { startPluginTest, startFakeUpstream };
