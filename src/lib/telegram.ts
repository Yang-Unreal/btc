import { Agent, type Dispatcher, ProxyAgent } from "undici";

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
// Keep the TLS connection to api.telegram.org warm so a notification never
// pays for a TCP/TLS handshake (or a proxy CONNECT) before being delivered.
const KEEP_ALIVE_MS = 10 * 60 * 1000;

function proxyUrl(): string | undefined {
	return (
		process.env.HTTPS_PROXY ||
		process.env.https_proxy ||
		process.env.HTTP_PROXY ||
		process.env.http_proxy ||
		process.env.ALL_PROXY ||
		process.env.all_proxy ||
		undefined
	);
}

let dispatcher: Dispatcher | undefined;

function getDispatcher(): Dispatcher {
	if (dispatcher) return dispatcher;
	// Node's global fetch ignores HTTP(S)_PROXY, so route through it explicitly
	// when configured. Without a proxy, use a keep-alive agent.
	const proxy = proxyUrl();
	const options = {
		connections: 1,
		keepAliveTimeout: KEEP_ALIVE_MS,
		keepAliveMaxTimeout: KEEP_ALIVE_MS,
	};
	dispatcher = proxy
		? new ProxyAgent({ uri: proxy, ...options })
		: new Agent(options);
	return dispatcher;
}

type TelegramFetchInit = RequestInit & { dispatcher: Dispatcher };

function apiUrl(method: string): string {
	return `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;
}

function telegramFetch(method: string, payload?: unknown): Promise<Response> {
	const init: TelegramFetchInit = {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload ?? {}),
		dispatcher: getDispatcher(),
	};
	return fetch(apiUrl(method), init as RequestInit);
}

/**
 * Sends a Telegram message. Returns false when not configured or when the
 * request failed; never throws, so callers can fire-and-forget on hot paths.
 */
export async function sendTelegramMessage(
	message: string,
	tag = "telegram",
): Promise<boolean> {
	if (!BOT_TOKEN || !CHAT_ID) {
		console.log(`[${tag}] Telegram not configured, skipping`);
		return false;
	}

	try {
		const res = await telegramFetch("sendMessage", {
			chat_id: CHAT_ID,
			text: message,
			parse_mode: "HTML",
		});
		const text = await res.text();
		if (!res.ok) {
			console.error(`[${tag}] Telegram error:`, res.status, text.slice(0, 200));
			return false;
		}
		return true;
	} catch (e) {
		console.error(`[${tag}] Telegram error:`, e);
		return false;
	}
}

/**
 * Opens the pooled connection ahead of time (no message is sent). Call once at
 * startup so the first alert is not slowed down by DNS/TLS setup.
 */
export async function warmUpTelegram(tag = "telegram"): Promise<void> {
	if (!BOT_TOKEN) return;
	try {
		const res = await telegramFetch("getMe");
		await res.text();
		if (!res.ok) {
			console.error(`[${tag}] Telegram warm-up failed:`, res.status);
		}
	} catch (e) {
		console.error(`[${tag}] Telegram warm-up failed:`, e);
	}
}
