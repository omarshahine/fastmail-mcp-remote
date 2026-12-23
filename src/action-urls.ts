/**
 * HMAC-SHA256 signed action URLs for reading digest email actions.
 *
 * Generates time-limited, tamper-proof URLs that let the digest HTML page
 * archive/delete emails directly without needing MCP OAuth tokens.
 *
 * Signature payload: "{action}:{emailId}:{mid}:{exp}:{id}". The random id gives
 * every URL its own signature, so that no two connections can share one. A URL
 * made before the id existed has none; those last 24 hours at most.
 * Uses Web Crypto API (native in Cloudflare Workers).
 */

import type { GrantRef } from './access-levels';

const ACTION_URL_TTL = 86400; // 24 hours

// ─── Helpers ─────────────────────────────────────────────────────────────────

function hexToBuffer(hex: string): ArrayBuffer {
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < hex.length; i += 2) {
		bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
	}
	return bytes.buffer;
}

function bufferToHex(buffer: ArrayBuffer): string {
	return Array.from(new Uint8Array(buffer))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
}

// ─── Signing ─────────────────────────────────────────────────────────────────

async function importKey(signingKey: string): Promise<CryptoKey> {
	if (!/^[0-9a-f]{64}$/i.test(signingKey)) {
		throw new Error('ACTION_SIGNING_KEY must be exactly 64 hexadecimal characters (256 bits)');
	}
	return crypto.subtle.importKey(
		'raw',
		hexToBuffer(signingKey),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign', 'verify'],
	);
}

function buildPayload(action: string, emailId: string, mid: string, exp: number, id: string): string {
	return `${action}:${emailId}:${mid}:${exp}${id && `:${id}`}`;
}

export async function signAction(
	action: string,
	emailId: string,
	mid: string,
	exp: number,
	signingKey: string,
	id = '',
): Promise<string> {
	const key = await importKey(signingKey);
	const payload = buildPayload(action, emailId, mid, exp, id);
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
	return bufferToHex(sig);
}

export async function verifyAction(
	action: string,
	emailId: string,
	mid: string,
	exp: number,
	sig: string,
	signingKey: string,
	id = '',
): Promise<boolean> {
	// Check expiry first
	if (Date.now() / 1000 > exp) return false;

	// Reject anything that isn't a well-formed HMAC-SHA256 hex digest before
	// decoding — hexToBuffer would otherwise produce NaN bytes for junk input.
	if (!/^[0-9a-f]{64}$/i.test(sig)) return false;

	const key = await importKey(signingKey);
	const payload = buildPayload(action, emailId, mid, exp, id);

	// Verify the CALLER's signature against the payload. crypto.subtle.verify
	// does the digest comparison internally in constant time, so no signature
	// bytes are compared with a short-circuiting JS `===`.
	return crypto.subtle.verify(
		'HMAC',
		key,
		hexToBuffer(sig),
		new TextEncoder().encode(payload),
	);
}

// ─── URL Generation ──────────────────────────────────────────────────────────

export interface ActionUrls {
	archiveUrl: string;
	deleteUrl: string;
}

/** KV key for a single-use action nonce. Deleted on first use. */
export function nonceKey(sig: string): string {
	return `action-nonce:${sig}`;
}

export async function generateActionUrls(
	emailIds: string[],
	archiveMailboxId: string,
	workerUrl: string,
	signingKey: string,
	kv: KVNamespace,
	owner: GrantRef,
): Promise<Record<string, ActionUrls>> {
	const exp = Math.floor(Date.now() / 1000) + ACTION_URL_TTL;
	const result: Record<string, ActionUrls> = {};
	// The nonce remembers which connection made the URL, so that its rights can
	// be checked again when the URL is used.
	const nonce = JSON.stringify(owner);

	for (const emailId of emailIds) {
		const id = crypto.randomUUID();
		const archiveSig = await signAction('archive', emailId, archiveMailboxId, exp, signingKey, id);
		const deleteSig = await signAction('delete', emailId, '', exp, signingKey, id);

		// Store nonces in KV — consumed on first use, auto-expire with TTL
		await kv.put(nonceKey(archiveSig), nonce, { expirationTtl: ACTION_URL_TTL });
		await kv.put(nonceKey(deleteSig), nonce, { expirationTtl: ACTION_URL_TTL });

		result[emailId] = {
			archiveUrl: `${workerUrl}/api/action/archive/${encodeURIComponent(emailId)}?mid=${encodeURIComponent(archiveMailboxId)}&exp=${exp}&id=${id}&sig=${archiveSig}`,
			deleteUrl: `${workerUrl}/api/action/delete/${encodeURIComponent(emailId)}?exp=${exp}&id=${id}&sig=${deleteSig}`,
		};
	}

	return result;
}
