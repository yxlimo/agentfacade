// pi 侧会话头：只有这一层认识 pi 的头名和 sessionManager 的形状。
//
// pi 自己发的 x-session-id / x-session-affinity 会被 pi-subagents 改写成父会话 id，用来命中
// 父会话的 prompt cache。所以这里不碰那两个头，只补不参与路由的头。
// 父会话 header 里存的是**文件路径**；权威 id 在文件首行的 JSON 里，整文件几十 MB，不能全读。
//
// 两类值分开（core 定形状，这里只取值）：
// - 会话名 = sessionManager.getSessionName() 的真实标题（任意 Unicode），core 归一化后
//   percent-encode 进 agentfacade-session-name；同一个名字还会经 session-meta 同步推给网关。
// - 子代理 role = before_agent_start 的 <active_agent name="…">，拼成 `<cwd 目录名>/<role>`
//   进 agentfacade-subagent-role。role 不冒充会话名，会话名也不被 ASCII 过滤。

import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import {
	buildSessionHeaders,
	normalizeSessionId,
	normalizeSessionName,
	normalizeSubagentRole,
} from "../../core/session-headers.ts";
import type { SessionMetaEntry, SessionMetaPusher } from "../../core/session-meta.ts";

/** 首行足够放下 header JSON；读满仍未换行就当读不到，回退文件名，绝不顺着文件往下吞 */
const FIRST_LINE_LIMIT = 64 * 1024;

export function readFirstLineSync(file: string): string | null {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, "r");
		const buffer = Buffer.allocUnsafe(FIRST_LINE_LIMIT);
		const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
		if (size <= 0) return null;
		const chunk = buffer.subarray(0, size).toString("utf8");
		const end = chunk.search(/[\r\n]/);
		return end < 0 ? chunk : chunk.slice(0, end);
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// 关闭失败无关头的内容，不能让它冒出去打断模型请求
			}
		}
	}
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export type ReadFirstLine = (file: string) => string | null;

export interface ParentSessionIdResolver {
	/** parentSession 可能是相对路径；解析成绝对路径后按路径缓存（含「没解析到」） */
	resolve(parentPath: unknown, cwd?: unknown): string | null;
}

export function createParentSessionIdResolver(readFirstLine: ReadFirstLine = readFirstLineSync): ParentSessionIdResolver {
	const cache = new Map<string, string | null>();
	return {
		resolve(parentPath, cwd) {
			if (typeof parentPath !== "string" || parentPath.trim() === "") return null;
			const base = typeof cwd === "string" && cwd !== "" ? cwd : process.cwd();
			const file = path.resolve(base, parentPath);
			if (cache.has(file)) return cache.get(file) ?? null;

			let id: string | null = null;
			const first = readFirstLine(file);
			if (first !== null) {
				try {
					const header: unknown = JSON.parse(first.trim());
					if (header !== null && typeof header === "object") {
						const raw = (header as Record<string, unknown>).id;
						if (typeof raw === "string" && raw.trim() !== "") id = raw;
					}
				} catch {
					// 首行坏 JSON 是常见形状，直接用文件名里的 uuid 兜底
				}
			}
			if (id === null) {
				const match = UUID.exec(path.basename(file));
				if (match !== null) id = match[0];
			}
			cache.set(file, id);
			return id;
		},
	};
}

const ACTIVE_AGENT = /<active_agent\b[^>]*\bname\s*=\s*"([^"]*)"/;

/** before_agent_start 的 systemPrompt 是权威来源；没有标记时返回 null（这次请求不是子代理） */
export function activeAgentName(systemPrompt: unknown): string | null {
	if (typeof systemPrompt !== "string") return null;
	const match = ACTIVE_AGENT.exec(systemPrompt);
	return match === null ? null : normalizeSubagentRole(match[1]);
}

/**
 * role 头的值：`<目录名>/<role>`。leaf 已带 `/`（上游给的就是完整形状）时原样用；
 * 否则用 cwd 的最后一截目录名当前缀，cwd 拿不到就只用 leaf。
 */
export function subagentRoleFor(cwd: unknown, agentName: string | null): string | null {
	const leaf = normalizeSubagentRole(agentName);
	if (leaf === null) return null;
	if (leaf.includes("/")) return leaf;
	if (typeof cwd !== "string" || cwd.trim() === "") return leaf;
	const trimmed = cwd.replace(/[\\/]+$/, "");
	const base = trimmed.split(/[\\/]/).pop() ?? "";
	const prefix = normalizeSubagentRole(base);
	if (prefix === null || prefix === leaf) return leaf;
	// 前缀只保留安全字符段：目录名带空格/中文时 core 归一化后可能为空，空就不用前缀、不编造
	return `${prefix}/${leaf}`;
}

export interface ProviderHeaderEvent {
	headers?: Record<string, string>;
}

export interface AgentStartEvent {
	systemPrompt?: unknown;
}

/** session_start 事件：本插件只借它取 ctx（session id 与已有名字都在 ctx 里），event 本身不读字段 */
export interface SessionStartEvent {
	readonly [key: string]: unknown;
}

/** session_info_changed 事件：新名字在 event.name（形状以 pi 实际事件为准，缺失时回退 getSessionName） */
export interface SessionInfoChangedEvent {
	name?: unknown;
	readonly [key: string]: unknown;
}

export interface SessionHeaderLike {
	parentSession?: string;
	readonly [key: string]: unknown;
}

export interface SessionManagerLike {
	getHeader?(): SessionHeaderLike | undefined;
	getSessionId?(): string | undefined;
	getSessionFile?(): string | undefined;
	getSessionName?(): string | undefined;
	getCwd?(): string | undefined;
}

export interface HookContextLike {
	sessionManager?: SessionManagerLike;
	/**
	 * pi 交给钩子的是裸 ExtensionContext：只有 model 这个属性，没有 getModel()。
	 * model.provider 是本次请求要发的 provider 名（不是模型 id）。
	 */
	model?: { provider?: unknown };
}

export interface SessionHookApi {
	on(name: "before_agent_start", handler: (event: AgentStartEvent, ctx: HookContextLike) => void): void;
	on(name: "before_provider_headers", handler: (event: ProviderHeaderEvent, ctx: HookContextLike) => void): void;
	on(name: "session_start", handler: (event: SessionStartEvent, ctx: HookContextLike) => void): void;
	on(name: "session_info_changed", handler: (event: SessionInfoChangedEvent, ctx: HookContextLike) => void): void;
}

/** 注册会话头钩子需要的东西；pushSessionMeta / sessionHistoryDir 由 index.ts 按 PluginOptions 决定 */
export interface SessionHeaderHookOptions {
	/** 我们注册在 pi 上的 provider 名：只有发往它的请求才带会话头 */
	readonly providerName: string;
	/** 父会话 id 的解析器；测试可注入，生产走默认 */
	readonly resolver?: ParentSessionIdResolver;
	/** 会话名同步推送器（core 的）；缺省则只发头、不推 session-meta */
	readonly pushSessionMeta?: SessionMetaPusher;
	/** 历史会话目录（默认 ~/.pi/agent/sessions 一侧，由 index.ts 传进来）；给了才做启动回填 */
	readonly sessionHistoryDir?: string;
	/** 历史扫描注入点（测试用）；缺省走 scanPiSessionHistory */
	readonly scanHistory?: (dir: string) => SessionMetaEntry[];
	/** 同步失败去哪：只 warn，不抛 */
	readonly warn?: (message: string) => void;
}

function sessionKey(ctx: HookContextLike): string {
	try {
		const id = ctx.sessionManager?.getSessionId?.();
		return typeof id === "string" && id !== "" ? id : "";
	} catch {
		return "";
	}
}

function parentSessionPath(ctx: HookContextLike): string | null {
	try {
		const header: unknown = ctx.sessionManager?.getHeader?.();
		if (header === null || typeof header !== "object") return null;
		const raw = (header as Record<string, unknown>).parentSession;
		return typeof raw === "string" && raw.trim() !== "" ? raw : null;
	} catch {
		return null;
	}
}

// ── 历史回填：扫本机 pi 会话文件里每个文件最新的 session_info.name ───────────────

/** 单文件扫描的块大小：会话文件几十 MB，只按块读进内存、逐行判 JSON */
const HISTORY_CHUNK = 64 * 1024;
/** 启动回填最多看多少个会话文件：目录再大也 bounded 地扫，不许无限放大启动成本 */
export const HISTORY_MAX_FILES = 1000;

/** 一个会话文件的元信息：id 取首行 JSON（坏了回退文件名 uuid），name 取最后一个 session_info 行的新名 */
export function readPiSessionFileMeta(file: string): { id: string | null; name: string | null } {
	let fd: number | undefined;
	let id: string | null = null;
	let name: string | null = null;
	try {
		fd = fs.openSync(file, "r");
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.allocUnsafe(HISTORY_CHUNK);
		let carry = "";
		let firstLine = true;
		const handleLine = (line: string): void => {
			const trimmed = line.trim();
			if (trimmed === "") return;
			if (firstLine) {
				firstLine = false;
				try {
					const header: unknown = JSON.parse(trimmed);
					if (header !== null && typeof header === "object") {
						const raw = (header as Record<string, unknown>).id;
						if (typeof raw === "string" && raw.trim() !== "") id = raw;
					}
				} catch {
					// 首行不是会话头的形状时按文件名兜底，下面统一处理
				}
				return;
			}
			if (!trimmed.includes("session_info")) return;
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (parsed === null || typeof parsed !== "object") return;
				const record = parsed as Record<string, unknown>;
				if (record.type !== "session_info") return;
				if (typeof record.name === "string" && record.name.trim() !== "") name = record.name;
			} catch {
				// 半行坏 JSON 跳过：前面的 session_info 已经记下，尾巴坏一行不抹掉它
			}
		};
		for (;;) {
			const size = fs.readSync(fd, buffer, 0, buffer.length, null);
			if (size <= 0) break;
			carry += decoder.write(buffer.subarray(0, size));
			let cut = carry.indexOf("\n");
			while (cut >= 0) {
				handleLine(carry.slice(0, cut));
				carry = carry.slice(cut + 1);
				cut = carry.indexOf("\n");
			}
		}
		carry += decoder.end();
		if (carry !== "") handleLine(carry);
	} catch {
		return { id, name };
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// 关闭失败与扫描结果无关
			}
		}
	}
	if (id === null) {
		const match = UUID.exec(path.basename(file));
		if (match !== null) id = match[0];
	}
	return { id, name };
}

/**
 * 扫一个会话根目录下所有 *.jsonl（递归、路径序确定），每个文件取最新的 session_info.name，
 * 拼成 {sessionId, name} 列表。解析不到 id 或名字的跳过；扫描失败整体返回已收集到的部分，不抛。
 */
export function scanPiSessionHistory(rootDir: string, maxFiles: number = HISTORY_MAX_FILES): SessionMetaEntry[] {
	const files: string[] = [];
	const pending: string[] = [rootDir];
	while (pending.length > 0 && files.length < maxFiles) {
		const dir = pending.pop() as string;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) pending.push(full);
			else if (entry.isFile() && entry.name.endsWith(".jsonl") && files.length < maxFiles) files.push(full);
		}
	}
	files.sort();
	const out = new Map<string, SessionMetaEntry>();
	for (const file of files) {
		const { id, name } = readPiSessionFileMeta(file);
		if (id === null || name === null) continue;
		const sessionId = normalizeSessionId(id);
		const sessionName = normalizeSessionName(name);
		if (sessionId === null || sessionName === null) continue;
		out.set(sessionId, { sessionId, name: sessionName });
	}
	return [...out.values()];
}

function sessionMetaPusherFrom(
	options: SessionHeaderHookOptions
): { pushOne: (sessionId: unknown, rawName: unknown) => void; pushMany: (entries: SessionMetaEntry[]) => void } {
	const pusher = options.pushSessionMeta;
	const pushed = new Map<string, string>();
	const pushOne = (sessionId: unknown, rawName: unknown): void => {
		if (pusher === undefined) return;
		const id = normalizeSessionId(sessionId);
		const name = normalizeSessionName(rawName);
		if (id === null || name === null) return;
		if (pushed.get(id) === name) return;
		pushed.set(id, name);
		void pusher([{ sessionId: id, name }]).catch(() => {
			// pusher 契约是不抛；这层 catch 只是兜住注入的实现，同步失败不许打断钩子
		});
	};
	const pushMany = (entries: SessionMetaEntry[]): void => {
		if (pusher === undefined || entries.length === 0) return;
		const fresh = entries.filter((entry) => pushed.get(entry.sessionId) !== entry.name);
		for (const entry of fresh) pushed.set(entry.sessionId, entry.name);
		if (fresh.length === 0) return;
		void pusher(fresh).catch(() => {});
	};
	return { pushOne, pushMany };
}

/**
 * 挂钩子。before_agent_start 先记住权威 role，before_provider_headers 才补头；
 * session_start / session_info_changed 负责把真实会话名同步给网关（session-meta）；
 * 启动时一次性扫历史会话回填。任何读取/解析失败都吞掉 —— 会话头与同步是附加信息，不能弄坏模型请求。
 *
 * providerName 从 index.ts 传进来：只有发往这个 provider 的请求才带会话头（core 的唯一出口做这个判定）。
 */
export function registerSessionHeaderHooks(pi: SessionHookApi, options: SessionHeaderHookOptions): void {
	const resolver = options.resolver ?? createParentSessionIdResolver();
	const providerName = options.providerName;
	const warn = options.warn ?? ((): void => {});
	const agents = new Map<string, string>();
	const { pushOne, pushMany } = sessionMetaPusherFrom(options);

	// 历史回填只做一次：注册时排一次（微任务里扫，不阻塞 factory 的同步部分）；
	// 扫不到目录 / 推送失败都只 warn，绝不挡启动。
	if (options.pushSessionMeta !== undefined && options.sessionHistoryDir !== undefined) {
		const dir = options.sessionHistoryDir;
		const scan = options.scanHistory ?? scanPiSessionHistory;
		queueMicrotask(() => {
			try {
				const entries = scan(dir);
				if (entries.length > 0) pushMany(entries);
			} catch (error) {
				warn(`session history backfill failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		});
	}

	pi.on("session_start", (_event, ctx) => {
		try {
			// 会话启动/加载：已有 id 与名字时先把初始名字推上去
			pushOne(ctx.sessionManager?.getSessionId?.(), ctx.sessionManager?.getSessionName?.());
		} catch {
			// 同步失败不影响会话本身
		}
	});

	pi.on("session_info_changed", (event, ctx) => {
		try {
			// 改名即推：新名优先取事件自带，取不到回退 manager 的当前名
			const name = typeof event?.name === "string" && event.name.trim() !== "" ? event.name : ctx.sessionManager?.getSessionName?.();
			pushOne(ctx.sessionManager?.getSessionId?.(), name);
		} catch {
			// 同步失败只丢这次推送，下个事件还会再来
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		try {
			const role = subagentRoleFor(ctx.sessionManager?.getCwd?.(), activeAgentName(event.systemPrompt));
			if (role !== null) agents.set(sessionKey(ctx), role);
		} catch {
			// role 解析失败就走「没有 role 头」，会话名不受影响
		}
	});

	pi.on("before_provider_headers", (event, ctx) => {
		try {
			// 根会话也发自己的 id 与名字；父 id 只在路径存在且解析到时补上
			const parent = parentSessionPath(ctx);
			const manager = ctx.sessionManager;
			if (manager === undefined) return;

			const key = sessionKey(ctx);
			const rawSessionName = manager.getSessionName?.();
			// 头与同步同源：这是把初始名字推上去的兜底（session_start 不可用时的 pi 版本也覆盖）
			pushOne(manager.getSessionId?.(), rawSessionName);
			const extra = buildSessionHeaders(
				{
					sessionId: manager.getSessionId?.(),
					parentSessionId: parent === null ? undefined : resolver.resolve(parent, manager.getCwd?.()),
					sessionName: rawSessionName,
					subagentRole: agents.get(key),
				},
				// 只有发往我们这个 provider 的请求才带会话头；不是它就一个头都不发
				{ id: ctx.model?.provider, name: providerName },
			);
			if (Object.keys(extra).length === 0 || event.headers === undefined || event.headers === null) return;
			Object.assign(event.headers, extra);
		} catch {
			// 头的问题绝不让模型请求失败
		}
	});
}
