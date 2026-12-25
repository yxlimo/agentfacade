// 会话头的形状与归一化：头名是本插件自己的线路契约，宿主只交待解析的值，
// 外加「这次请求发往谁」这一格 —— 只有发往我们自己那条线路时才发头。
//
// 两类值严格分开，别混：
// - 会话名（sessionName）是给用户看的真实标题：任意 Unicode，只剔控制字符、
//   按 rune 截断到 128，传输时 UTF-8 percent-encoding（网关解码）。它不是标识符，
//   不许按 ASCII 标识符过滤（「会话 A」不该被削成空）。
// - 子代理 role（subagentRole）是机器读的标识：`<repo>/<role>` 之类的安全字符形状，
//   归一化只留 [A-Za-z0-9._/-]。它不进 session-name 头，网关按 role 头单独归属。
//
// 每格各自独立：解析到就写，解析不到就省略。根会话也能拿到自己的 id 与名字；
// 父 id 缺失只代表「没有父 id 这一格」，不能当成整批不发的理由。

const ID_MAX = 128;
/** 会话名上限：按 rune（码点）数，不是字节、不是 UTF-16 code unit */
const SESSION_NAME_MAX = 128;
const ROLE_MAX = 128;
/** 剔除 C0 控制字符与 DEL（不可打印，不进头也不进同步报文） */
function stripControl(value: string): string {
	let out = "";
	for (const ch of value) {
		const code = ch.codePointAt(0) ?? 0;
		if (code > 0x1f && code !== 0x7f) out += ch;
	}
	return out;
}
const ROLE_KEEP = /[^A-Za-z0-9._/-]/g;

function textOf(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** 按 rune 截断：先展开码点再切，代理对不会被切成半个字符 */
function truncateRunes(value: string, max: number): string {
	return [...value].slice(0, max).join("");
}

/** 会话 id：空白与控制字符都不进头；空串当未解析，长度上限按字符数截 */
export function normalizeSessionId(value: unknown): string | null {
	const cleaned = stripControl(textOf(value).trim());
	if (cleaned === "") return null;
	return cleaned.slice(0, ID_MAX);
}

/**
 * 真实会话名：任意 Unicode，只剔控制字符、去首尾空白、按 rune 截断到 128。
 * 中文 / 空格 / 标点一律原样保留。空（或全是控制字符/空白）→ 未解析（null），不写空头。
 */
export function normalizeSessionName(value: unknown): string | null {
	const cleaned = stripControl(textOf(value)).trim();
	if (cleaned === "") return null;
	return truncateRunes(cleaned, SESSION_NAME_MAX);
}

/**
 * 把已归一化的会话名编码进 HTTP 头：UTF-8 percent-encoding。
 * ASCII 安全字符（unreserved: A-Za-z0-9._~-）原样，其余字节一律 %XX（大写十六进制）。
 * 网关侧按 percent-decoding 还原（如 decodeURIComponent）。
 */
export function encodeSessionNameHeader(value: string): string {
	let out = "";
	for (const byte of new TextEncoder().encode(value)) {
		const ch = String.fromCharCode(byte);
		out += /[A-Za-z0-9._~-]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
	}
	return out;
}

/**
 * 子代理 role：机器读的标识，只留 [A-Za-z0-9._/-]（含 `<repo>/<role>` 的分隔符），
 * 去首尾 `/`，按 rune 截断。削完没有字母数字（只剩符号/斜杠）→ 未解析，不写空头。
 */
export function normalizeSubagentRole(value: unknown): string | null {
	const cleaned = stripControl(textOf(value))
		.replace(ROLE_KEEP, "")
		.replace(/^\/+/, "")
		.replace(/\/+$/, "");
	if (!/[A-Za-z0-9]/.test(cleaned)) return null;
	return truncateRunes(cleaned, ROLE_MAX);
}

/** 插件自己发往网关的头名；宿主只认识钩子的形状，不重复声明头名 */
export const SESSION_HEADERS = {
	sessionId: "agentfacade-session-id",
	parentSessionId: "agentfacade-parent-session-id",
	sessionName: "agentfacade-session-name",
	subagentRole: "agentfacade-subagent-role",
} as const;

export interface SessionIdentity {
	readonly sessionId?: unknown;
	readonly parentSessionId?: unknown;
	/** 真实会话标题（任意 Unicode）；进头前由 core 归一化 + percent-encoding */
	readonly sessionName?: unknown;
	/** 子代理 role 标识（`<repo>/<role>` 形状）；与 sessionName 互不替代 */
	readonly subagentRole?: unknown;
}

/**
 * 会话头只发往本插件自己的那条线路：宿主交来「这次请求实际发往谁」（id）与「我们自己注册的名字」（name）。
 * 两个不是同一个，就说明这次请求走的是别人的线路，一个头都不发。
 */
export interface HeaderTarget {
	/** 这次请求实际发往的目标标识；不是字符串就当「没解析到」 */
	readonly id: unknown;
	/** 我们自己注册的名字；与 id 对不上就不发 */
	readonly name: string;
}

/**
 * 唯一的会话头出口：gate 与格式化都在这里，宿主不自己判断该不该发。
 *
 * 为什么只有这一个出口：gate 若散在各个宿主里，漏掉一处就等于把会话头发给了别人的线路 ——
 * 那是别人的请求，不该看到我们的会话 id。所以判定只留在这一处，宿主只负责取值。
 *
 * 每格独立判定；解析不到就省略，绝不写空值 —— 空头只会把网关带偏。
 * 会话名单独走 percent-encoding；role 是 ASCII 安全字符形状，原样进头。
 */
export function buildSessionHeaders(identity: SessionIdentity, target: HeaderTarget): Record<string, string> {
	if (typeof target.id !== "string") return {};
	if (target.name === "" || target.id !== target.name) return {};
	const headers: Record<string, string> = {};
	const sessionId = normalizeSessionId(identity.sessionId);
	if (sessionId !== null) headers[SESSION_HEADERS.sessionId] = sessionId;
	const parentSessionId = normalizeSessionId(identity.parentSessionId);
	if (parentSessionId !== null) headers[SESSION_HEADERS.parentSessionId] = parentSessionId;
	const sessionName = normalizeSessionName(identity.sessionName);
	if (sessionName !== null) headers[SESSION_HEADERS.sessionName] = encodeSessionNameHeader(sessionName);
	const subagentRole = normalizeSubagentRole(identity.subagentRole);
	if (subagentRole !== null) headers[SESSION_HEADERS.subagentRole] = subagentRole;
	return headers;
}
