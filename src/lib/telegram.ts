import { Agent, type Dispatcher, ProxyAgent } from "undici";

// Keep TLS connections to api.telegram.org warm so notifications never pay for
// a fresh TCP/TLS handshake (or proxy CONNECT) before delivery.
const KEEP_ALIVE_MS = 10 * 60 * 1000;
const SEND_TIMEOUT_MS = 10_000;
const WARMUP_TIMEOUT_MS = 6_000;
const MAX_ATTEMPTS = 3;
const MAX_RETRY_AFTER_MS = 15_000;
const ABORT_RETRY_AFTER_MS = 30_000;

function botToken(): string {
	return process.env.TELEGRAM_BOT_TOKEN || "";
}

function chatId(): string {
	return process.env.TELEGRAM_CHAT_ID || "";
}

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
		connections: 2,
		keepAliveTimeout: KEEP_ALIVE_MS,
		keepAliveMaxTimeout: KEEP_ALIVE_MS,
	};
	dispatcher = proxy
		? new ProxyAgent({ uri: proxy, ...options })
		: new Agent(options);
	return dispatcher;
}

type TelegramFetchInit = RequestInit & { dispatcher: Dispatcher };

function apiUrl(token: string, method: string): string {
	return `https://api.telegram.org/bot${token}/${method}`;
}

async function telegramFetch(
	token: string,
	method: string,
	timeoutMs: number,
	payload?: unknown,
): Promise<Response> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const init: TelegramFetchInit = {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload ?? {}),
			signal: controller.signal,
			dispatcher: getDispatcher(),
		};
		return await fetch(apiUrl(token, method), init as RequestInit);
	} finally {
		clearTimeout(timeout);
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sends a Telegram message. Returns false when not configured or when the
 * request failed; never throws, so callers can safely fire-and-forget on hot paths.
 */
export async function sendTelegramMessage(
	message: string,
	tag = "telegram",
): Promise<boolean> {
	const token = botToken();
	const targetChatId = chatId();
	if (!token || !targetChatId) {
		console.log(`[${tag}] Telegram not configured, skipping`);
		return false;
	}

	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		try {
			const res = await telegramFetch(token, "sendMessage", SEND_TIMEOUT_MS, {
				chat_id: targetChatId,
				text: message,
				parse_mode: "HTML",
			});
			const text = await res.text();
			if (res.ok) return true;

			// 429 carries the exact retry delay; 5xx is worth a retry too.
			const retryable = res.status === 429 || res.status >= 500;
			console.error(`[${tag}] Telegram error:`, res.status, text.slice(0, 200));
			if (!retryable || attempt === MAX_ATTEMPTS) return false;

			let retryAfterMs = 0;
			try {
				const body = JSON.parse(text) as {
					parameters?: { retry_after?: number };
				};
				const seconds = body.parameters?.retry_after;
				if (
					typeof seconds === "number" &&
					Number.isFinite(seconds) &&
					seconds > 0
				) {
					const rawDelay = Math.round(seconds * 1000);
					if (rawDelay > ABORT_RETRY_AFTER_MS) {
						console.error(
							`[${tag}] Telegram retry_after=${seconds}s exceeds abort threshold, skipping retry`,
						);
						return false;
					}
					retryAfterMs = Math.min(MAX_RETRY_AFTER_MS, rawDelay);
				}
			} catch {
				// keep the default backoff
			}
			await sleep(retryAfterMs || 500 * attempt);
		} catch (e) {
			console.error(`[${tag}] Telegram error:`, e);
			if (attempt === MAX_ATTEMPTS) return false;
			await sleep(500 * attempt);
		}
	}
	return false;
}

/**
 * Opens the pooled connection ahead of time (no message is sent). Call once at
 * startup so the first alert is not slowed down by DNS/TLS setup.
 */
export async function warmUpTelegram(tag = "telegram"): Promise<void> {
	const token = botToken();
	if (!token) return;
	try {
		const res = await telegramFetch(token, "getMe", WARMUP_TIMEOUT_MS);
		await res.text();
		if (!res.ok) {
			console.error(`[${tag}] Telegram warm-up failed:`, res.status);
		}
	} catch (e) {
		console.error(`[${tag}] Telegram warm-up failed:`, e);
	}
}
