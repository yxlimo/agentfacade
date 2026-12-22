// 插件测试薄封装：启动真实 pluginrt 运行器会话（插件源码在 Go 宿主的 moejs
// 运行时里跑），并提供本地假授权服务器/假上游。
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

export { startPluginTest, startFakeUpstream };
