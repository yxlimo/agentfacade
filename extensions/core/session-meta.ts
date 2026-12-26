// 会话名同步：把各宿主的真实会话标题批量推给网关的 POST /v1/session-meta。
//
// 这条链路与模型请求是同一把 API key、同一个网关地址，所以宿主只交「现在往哪、
// 用什么 key」和「哪些会话叫什么名」；路径、报文形状、批量切分、失败降级都在这里。
// 失败只 warn 不抛：会话名同步是附加信息，网关不可达不该弄坏宿主的任何路径。

import { gatewayUrl, DEFAULT_TIMEOUT_MS } from "./gateway.ts";
import { normalizeSessionId, normalizeSessionName } from "./session-headers.ts";

/** 同步接口路径：与模型请求同一网关根之下 */
export const SESSION_META_PATH = "/v1/session-meta";

/** 单批上限：一次 POST 最多带多少条，省得历史回填一次塞出超大报文 */
export const SESSION_META_BATCH_SIZE = 100;

/** 一条待同步的会话名。name 进报文前由这里归一化（去控制字符、去首尾空白、截 128 rune），是原始 Unicode，不做 percent-encoding —— 那只用于 HTTP 头 */
export interface SessionMetaEntry {
	readonly sessionId: string;
	readonly name: string;
}

/** 归一化前的输入形状：宿主交什么都行，解析不到的那条直接丢掉 */
export interface SessionMetaEntryLike {
	readonly sessionId?: unknown;
	readonly name?: unknown;
}

export interface SessionMetaOptions {
	/** 网关密钥；有就带 `Authorization: Bearer <key>`，没有就不带（public 模式不校验 key） */
	readonly apiKey?: string;
	/** 注入 fetch，测试靠它断言上游实际收到的请求 */
	readonly fetchImpl?: typeof fetch;
	/** 单批超时预算 */
	readonly timeoutMs?: number;
	/** 单批条数上限，缺省 SESSION_META_BATCH_SIZE */
	readonly batchSize?: number;
	/** 失败去哪：只报告，不中断调用方 */
	readonly warn?: (message: string) => void;
}

export type SessionMetaResult =
	| { ok: true; updated: number; sent: number }
	| { ok: false; sent: number; error: string };

/**
 * 输入清洗：逐条归一化 id 与名字，解析不到就丢；同 id 重复出现时后写者赢
 * （改名事件与历史回填可能给同一会话两条，后到的是更新的事实），顺序按首次出现排。
 */
export function normalizeSessionMetaEntries(entries: readonly SessionMetaEntryLike[]): SessionMetaEntry[] {
	const byId = new Map<string, SessionMetaEntry>();
	for (const entry of entries) {
		if (entry === null || typeof entry !== "object") continue;
		const sessionId = normalizeSessionId(entry.sessionId);
		const name = normalizeSessionName(entry.name);
		if (sessionId === null || name === null) continue;
		byId.set(sessionId, { sessionId, name });
	}
	return [...byId.values()];
}

/**
 * 批量推送：切成 batchSize 大小的批，逐批 POST { sessions: [{ sessionId, name }] }。
 * 任一批失败就停在那里 warn 并返回失败（已发出的批不重发）；整函数不抛 ——
 * 同步失败只是「面板上暂时看不到新名字」，不许变成宿主的启动/请求失败。
 */
export async function pushSessionMeta(
	gateway: string,
	entries: readonly SessionMetaEntryLike[],
	options: SessionMetaOptions = {},
): Promise<SessionMetaResult> {
	const warn = options.warn ?? ((): void => {});
	const cleaned = normalizeSessionMetaEntries(entries);
	if (cleaned.length === 0) return { ok: true, updated: 0, sent: 0 };
	const batchSize = Math.max(1, options.batchSize ?? SESSION_META_BATCH_SIZE);
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const run = options.fetchImpl ?? fetch;
	const url = gatewayUrl(gateway, SESSION_META_PATH);
	let sent = 0;
	let updated = 0;
	try {
		for (let start = 0; start < cleaned.length; start += batchSize) {
			const chunk = cleaned.slice(start, start + batchSize);
			const headers: Record<string, string> = {
				accept: "application/json",
				"content-type": "application/json",
			};
			if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			let response: Response;
			try {
				response = await run(url, {
					method: "POST",
					headers,
					body: JSON.stringify({ sessions: chunk }),
					signal: controller.signal,
				});
			} catch (error) {
				clearTimeout(timer);
				const message = `session-meta push to ${url} failed: ${error instanceof Error ? error.message : String(error)}`;
				warn(message);
				return { ok: false, sent, error: message };
			}
			clearTimeout(timer);
			if (!response.ok) {
				const message = `session-meta push to ${url} answered HTTP ${response.status}`;
				warn(message);
				return { ok: false, sent, error: message };
			}
			const payload: unknown = await response.json().catch(() => undefined);
			const reported =
				typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>).updated : undefined;
			updated += typeof reported === "number" && Number.isFinite(reported) ? reported : chunk.length;
			sent += chunk.length;
		}
	} catch (error) {
		// 兜底：JSON.stringify 之类抛错同样不许穿出去
		const message = `session-meta push to ${url} failed: ${error instanceof Error ? error.message : String(error)}`;
		warn(message);
		return { ok: false, sent, error: message };
	}
	return { ok: true, updated, sent };
}

/** 推送目标：宿主在调用时现解析（地址配置、key 都可能在运行时变），解析不出来给 null */
export interface SessionMetaTarget {
	readonly gateway: string;
	readonly apiKey?: string;
}

export type SessionMetaPusher = (entries: readonly SessionMetaEntryLike[]) => Promise<SessionMetaResult>;

/**
 * 给宿主钩子用的现成推送器：每次调用先解析目标，解析不出来就 warn 跳过。
 * 返回值恒不抛（pushSessionMeta 已保证），钩子可以放心 fire-and-forget。
 */
export function createSessionMetaPusher(
	resolve: () => SessionMetaTarget | null,
	options: Omit<SessionMetaOptions, "apiKey"> = {},
): SessionMetaPusher {
	return async (entries) => {
		const target = resolve();
		if (target === null) {
			const message = "session-meta push skipped: gateway unresolved";
			options.warn?.(message);
			return { ok: false, sent: 0, error: message };
		}
		return pushSessionMeta(target.gateway, entries, { ...options, apiKey: target.apiKey });
	};
}
