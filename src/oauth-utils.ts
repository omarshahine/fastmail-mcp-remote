/**
 * OAuth Utilities for MCP Server (KV-based)
 * Adapted from travel-hub for KV storage instead of D1
 */

import type { AccessLevel } from './access-levels';
import type { SignInProof } from './access-signin';

// Configuration
// Add allowed user emails here (lowercase)
// ALLOWED_USERS is now configured via environment variable
// Set ALLOWED_USERS in wrangler.jsonc as comma-separated emails
export const STATE_TTL_SECONDS = 600; // 10 minutes
export const CONSENT_TTL_SECONDS = 600; // 10 minutes to choose on the access screen
export const CODE_TTL_SECONDS = 60; // 1 minute
export const TOKEN_TTL_SECONDS = 86400 * 30; // 30 days
export const CLIENT_TTL_SECONDS = 86400 * 90; // 90 days — bounds unauthenticated /register growth
export const CLIENT_TTL_REFRESH_INTERVAL_SECONDS = 86400; // slide a client record at most once a day
// `mcp:read` is not advertised: nothing enforces a read-only scope, so offering it
// promised a restriction the server does not apply. Requested scopes are still
// accepted as-is, so clients and tokens that carry `mcp:read` keep working.
export const DEFAULT_SCOPE = 'mcp:write';

// Redirect URIs are constrained to a host allowlist at authorize, token, and
// registration time so that open, unauthenticated dynamic client registration
// cannot be used to phish an auth code to an attacker-controlled origin.
// Loopback (native CLI clients) and the worker's own origin are always allowed;
// hosted connectors default to the Anthropic/Claude domains and can be extended
// via the ALLOWED_REDIRECT_HOSTS env var (comma-separated hostnames).
const DEFAULT_REDIRECT_HOSTS = ['claude.ai', 'claude.com', 'anthropic.com'];

/**
 * Loopback hosts for native/CLI clients. Exported so every redirect_uri check
 * shares one definition — the allowlist and the registered-URI matcher must
 * agree on what counts as loopback, or an IPv6 client passes one and fails the
 * other. `URL.hostname` yields the bracketed form for IPv6, so accept both.
 */
export function isLoopbackHost(hostname: string): boolean {
	return (
		hostname === 'localhost' ||
		hostname === '127.0.0.1' ||
		hostname === '::1' ||
		hostname === '[::1]'
	);
}

/**
 * Whether a client redirect_uri may receive an auth code. This is enforced for
 * ALL clients (registered or not) — registration alone can never whitelist a
 * host.
 *
 * Allowed:
 *  - OOB (code is shown on-screen, never auto-redirected)
 *  - http(s) loopback on any port (native/CLI clients)
 *  - the worker's own origin
 *  - https on a host in the allowlist (exact or subdomain match)
 * Everything else (arbitrary external https, custom app schemes) is rejected.
 */
export function isAllowedRedirectUri(
	redirectUri: string,
	workerOrigin: string,
	allowedHostsCsv?: string | null
): boolean {
	if (redirectUri === 'urn:ietf:wg:oauth:2.0:oob' || redirectUri.startsWith('oob:')) {
		return true;
	}

	let u: URL;
	try {
		u = new URL(redirectUri);
	} catch {
		return false;
	}

	const proto = u.protocol;
	if ((proto === 'http:' || proto === 'https:') && isLoopbackHost(u.hostname)) {
		return true;
	}

	// Beyond loopback, only https is permitted.
	if (proto !== 'https:') return false;

	try {
		if (u.host === new URL(workerOrigin).host) return true;
	} catch {
		// workerOrigin malformed — fall through to allowlist check
	}

	const extraHosts = (allowedHostsCsv || '')
		.split(',')
		.map((h) => h.trim().toLowerCase())
		.filter(Boolean);
	const hosts = extraHosts.length > 0 ? extraHosts : DEFAULT_REDIRECT_HOSTS;

	const host = u.hostname.toLowerCase();
	return hosts.some((h) => host === h || host.endsWith(`.${h}`));
}

// A Cloudflare Zero Trust team name is a single DNS label.
const ACCESS_TEAM_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

// Resolve the Access team from deployment configuration only. The team decides
// where the client secret is sent and which issuer and JWKS are trusted, so it
// must never come from a request. Returns null when unset or malformed.
export function resolveAccessTeamName(configured: string | undefined | null): string | null {
	const teamName = configured?.trim();
	if (!teamName || !ACCESS_TEAM_NAME_PATTERN.test(teamName)) return null;
	return teamName;
}

// Build Access base URL from team name (set via ACCESS_TEAM_NAME env var)
export function getAccessBaseUrl(teamName: string): string {
	if (!ACCESS_TEAM_NAME_PATTERN.test(teamName)) {
		throw new Error('Invalid Access team name');
	}
	return `https://${teamName}.cloudflareaccess.com/cdn-cgi/access/sso/oidc`;
}

export interface AccessIdTokenClaims {
	sub: string;
	email: string;
	name?: string;
	iss: string;
	aud: string | string[];
	exp: number;
	iat?: number;
	nonce?: string;
}

interface AccessJsonWebKey extends JsonWebKey {
	kid?: string;
	alg?: string;
	use?: string;
}

interface AccessJwks {
	keys: AccessJsonWebKey[];
}

const JWT_CLOCK_SKEW_SECONDS = 60;

function base64UrlToBytes(value: string): Uint8Array {
	const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
	const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

function decodeJwtPart(value: string): unknown {
	const bytes = base64UrlToBytes(value);
	const json = new TextDecoder().decode(bytes);
	return JSON.parse(json);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function assertStringClaim(claims: Record<string, unknown>, name: string): string {
	const value = claims[name];
	if (typeof value !== 'string' || value.length === 0) {
		throw new Error(`Access ID token missing ${name}`);
	}
	return value;
}

function assertNumberClaim(claims: Record<string, unknown>, name: string): number {
	const value = claims[name];
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new Error(`Access ID token missing ${name}`);
	}
	return value;
}

function validateAudience(audience: unknown, clientId: string): string | string[] {
	if (typeof audience === 'string') {
		if (audience !== clientId) {
			throw new Error('Access ID token audience mismatch');
		}
		return audience;
	}
	if (Array.isArray(audience) && audience.every((item) => typeof item === 'string')) {
		if (!audience.includes(clientId)) {
			throw new Error('Access ID token audience mismatch');
		}
		return audience;
	}
	throw new Error('Access ID token missing aud');
}

async function importAccessSigningKey(jwk: AccessJsonWebKey): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		'jwk',
		jwk,
		{
			name: 'RSASSA-PKCS1-v1_5',
			hash: 'SHA-256',
		},
		false,
		['verify']
	);
}

export async function verifyAccessIdToken(
	idToken: string,
	args: { teamName: string; clientId: string; now?: Date }
): Promise<AccessIdTokenClaims> {
	const parts = idToken.split('.');
	if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
		throw new Error('Access ID token must be a signed JWT');
	}

	const header = decodeJwtPart(parts[0]);
	const payload = decodeJwtPart(parts[1]);
	if (!isRecord(header) || !isRecord(payload)) {
		throw new Error('Access ID token is malformed');
	}

	if (header.alg !== 'RS256') {
		throw new Error('Access ID token uses unsupported alg');
	}
	const kid = assertStringClaim(header, 'kid');

	const accessBaseUrl = getAccessBaseUrl(args.teamName);
	const issuer = `${accessBaseUrl}/${args.clientId}`;
	const jwksUrl = `${issuer}/jwks`;
	const jwksResponse = await fetch(jwksUrl, {
		headers: { Accept: 'application/json' },
	});
	if (!jwksResponse.ok) {
		throw new Error(`Failed to fetch Access JWKs: ${jwksResponse.status}`);
	}

	const jwks = (await jwksResponse.json()) as AccessJwks;
	const jwk = jwks.keys?.find((key) => key.kid === kid);
	if (!jwk) {
		throw new Error('Access ID token signing key not found');
	}

	const key = await importAccessSigningKey(jwk);
	const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
	const signature = base64UrlToBytes(parts[2]);
	const validSignature = await crypto.subtle.verify(
		'RSASSA-PKCS1-v1_5',
		key,
		signature,
		signedData
	);
	if (!validSignature) {
		throw new Error('Access ID token signature invalid');
	}

	const tokenIssuer = assertStringClaim(payload, 'iss');
	if (tokenIssuer !== issuer) {
		throw new Error('Access ID token issuer mismatch');
	}

	const aud = validateAudience(payload.aud, args.clientId);
	const exp = assertNumberClaim(payload, 'exp');
	const nowSeconds = Math.floor((args.now ?? new Date()).getTime() / 1000);
	if (exp <= nowSeconds - JWT_CLOCK_SKEW_SECONDS) {
		throw new Error('Access ID token expired');
	}

	let iat: number | undefined;
	if (payload.iat !== undefined) {
		iat = assertNumberClaim(payload, 'iat');
		if (iat > nowSeconds + JWT_CLOCK_SKEW_SECONDS) {
			throw new Error('Access ID token issued in the future');
		}
	}

	return {
		sub: assertStringClaim(payload, 'sub'),
		email: assertStringClaim(payload, 'email'),
		name: typeof payload.name === 'string' ? payload.name : undefined,
		iss: tokenIssuer,
		aud,
		exp,
		iat,
		nonce: typeof payload.nonce === 'string' ? payload.nonce : undefined,
	};
}

// Generate cryptographically secure random string
export function generateRandomString(length: number): string {
	const array = new Uint8Array(length);
	crypto.getRandomValues(array);
	return Array.from(array, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Generate OAuth state
export function generateState(): string {
	return generateRandomString(32);
}

// Generate authorization code
export function generateCode(): string {
	return generateRandomString(32);
}

// Generate access token
export function generateToken(): string {
	return generateRandomString(48);
}

// Hash token using SHA-256
export async function hashToken(token: string): Promise<string> {
	const encoder = new TextEncoder();
	const data = encoder.encode(token);
	const hashBuffer = await crypto.subtle.digest('SHA-256', data);
	const hashArray = Array.from(new Uint8Array(hashBuffer));
	return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Calculate expiration timestamp
export function getExpiresAt(ttlSeconds: number): string {
	const now = new Date();
	now.setSeconds(now.getSeconds() + ttlSeconds);
	return now.toISOString();
}

// Check if timestamp has expired
export function isExpired(expiresAt: string): boolean {
	return new Date(expiresAt) < new Date();
}

// Check if user is allowed (by email)
// allowedUsers is a comma-separated string from env var
export function isUserAllowed(email: string, allowedUsers: string): boolean {
	if (!allowedUsers) return false;
	const allowed = new Set(allowedUsers.split(',').map(e => e.trim().toLowerCase()));
	return allowed.has(email.toLowerCase());
}

// PKCE: Generate code challenge from verifier
export async function generateCodeChallenge(verifier: string): Promise<string> {
	const encoder = new TextEncoder();
	const data = encoder.encode(verifier);
	const hashBuffer = await crypto.subtle.digest('SHA-256', data);
	const hashArray = new Uint8Array(hashBuffer);
	const base64 = btoa(String.fromCharCode(...hashArray));
	return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// PKCE: Verify code verifier against challenge
export async function verifyCodeChallenge(verifier: string, challenge: string, method: string): Promise<boolean> {
	if (method === 'plain') {
		return verifier === challenge;
	}
	if (method === 'S256') {
		const computed = await generateCodeChallenge(verifier);
		return computed === challenge;
	}
	return false;
}

// KV data types
/** What a client (or the /get-token page) asked for, before anyone signed in. */
export interface AccessRequest {
	client_id: string;
	/** As registered. Untrusted: clean it before it is shown. */
	client_name: string | null;
	/** Null for /get-token, which shows the token on its own page. */
	redirect_uri: string | null;
	client_state: string | null;
	scope: string;
	code_challenge: string | null;
	code_challenge_method: string | null;
}

export interface OAuthStateData extends AccessRequest, SignInProof {
	expires_at: string;
}

/** A signed-in person who has not chosen yet. One use, like a code. */
export interface ConsentRecord extends AccessRequest {
	kind: 'consent';
	user_id: string;
	user_login: string;
	browser: string;
	/** The screen showed Read as available. */
	read_offered: boolean;
	expires_at: string;
}

export interface OAuthCodeData {
	client_id: string;
	client_name?: string | null;
	user_id: string;
	user_login: string;
	user_email: string;
	scope: string | null;
	/** Chosen on the access screen. A code without levels is refused. */
	levels: AccessLevel[];
	redirect_uri: string;
	code_challenge: string | null;
	code_challenge_method: string | null;
	expires_at: string;
	used: boolean;
}

/**
 * Schedules best-effort follow-up work. Pass a Worker's `ctx.waitUntil` so a
 * KV write does not sit in the request's critical path; callers without an
 * ExecutionContext can omit it and the work is awaited inline.
 */
export type DeferWork = (work: Promise<unknown>) => void;

export interface OAuthTokenData {
	client_id: string;
	user_id: string;
	user_login: string;
	scope: string | null;
	/** Absent only on a grant made before levels existed. See access-levels.ts. */
	levels?: AccessLevel[];
	expires_at: string;
	/** Shared revocation record. Missing on legacy access tokens, which must renew or reauthenticate. */
	refresh_token_hash?: string;
	/**
	 * Last time this token's use slid the client registration TTL. Stamped on
	 * the token record — which is rewritten on every validation anyway — so the
	 * common path costs no extra client-registration read.
	 */
	client_ttl_slid_at?: string;
}

// Refresh tokens never expire (no expires_at). `revoked` is the kill switch.
// `access_token_hash` pairs the refresh token with the access token minted
// alongside it. Later refreshes record their usage under
// `refresh_token_usage:<hash>` instead, so this record is written only at issue
// time and an operator's revocation can never be overwritten.
export interface OAuthRefreshTokenData {
	client_id: string;
	user_id: string;
	user_login: string;
	scope: string | null;
	/** Absent only on a grant made before levels existed. See access-levels.ts. */
	levels?: AccessLevel[];
	access_token_hash: string;
	created_at: string;
	last_used_at?: string;
	revoked?: boolean;
}

export const REFRESH_TOKEN_USAGE_PREFIX = 'refresh_token_usage:';
// Rewritten on every refresh, so an active token's entry never lapses.
export const REFRESH_TOKEN_USAGE_TTL_SECONDS = 90 * 24 * 60 * 60;

// Most recent use of a refresh token (audit/revoke chaining).
export interface OAuthRefreshTokenUsage {
	access_token_hash: string;
	last_used_at: string;
}

export interface OAuthClientData {
	client_id: string;
	client_name: string;
	redirect_uris: string[];
	/** Last time the record's TTL was slid, so the write can be throttled. */
	ttl_refreshed_at?: string;
}

/**
 * Whether the once-a-day throttle for sliding a client registration has
 * elapsed. A missing or unparseable stamp counts as elapsed. So does a stamp
 * in the future (clock skew, a migrated or backfilled record): without that
 * guard a negative age always reads as "just slid", which would silently
 * disable sliding for that record forever and let it lapse at 90 days despite
 * continuous use.
 */
function isThrottleElapsed(stamp: string | undefined): boolean {
	const age = Date.now() - (stamp ? Date.parse(stamp) : NaN);
	if (!Number.isFinite(age)) return true;
	return age < 0 || age >= CLIENT_TTL_REFRESH_INTERVAL_SECONDS * 1000;
}

/**
 * Slide a client registration's TTL when the client proves it is still in use.
 *
 * CLIENT_TTL_SECONDS is a hard KV expiry that bounds growth from the open,
 * unauthenticated /register endpoint. That bound is about *unused* records:
 * a client that keeps exchanging tokens is continuously active, yet nothing on
 * its hot path touched `client:{id}`, so it lapsed at 90 days and silently lost
 * the exact registered-redirect_uri check at /authorize (validation then falls
 * back to host-allowlist matching alone).
 *
 * The slide is deliberately bound to the token endpoint. /authorize is reachable
 * by any unauthenticated caller, so refreshing there would let anyone keep a
 * spam registration alive forever and defeat the growth bound. A token exchange
 * requires a valid authorization code or refresh token, which means a real user
 * has authenticated for this client — exactly the signal the TTL should track.
 *
 * Best-effort by construction: never throws, and never blocks token issuance.
 */
export async function slideClientRegistrationTtl(
	kv: KVNamespace,
	clientId: string | undefined | null
): Promise<void> {
	if (!clientId) return;
	try {
		const key = `client:${clientId}`;
		const data = await kv.get<OAuthClientData>(key, 'json');
		// No record: the client is unregistered or already lapsed. Re-registration
		// is the recovery path — recreating it here would resurrect a record that
		// the growth bound intentionally dropped.
		if (!data) return;

		// One write per client per day at most. Access tokens are long-lived, but
		// a client that re-exchanges aggressively should not write on every call.
		if (!isThrottleElapsed(data.ttl_refreshed_at)) return;

		data.ttl_refreshed_at = new Date().toISOString();
		await kv.put(key, JSON.stringify(data), { expirationTtl: CLIENT_TTL_SECONDS });
	} catch (e) {
		console.warn(`[oauth] Failed to slide client registration TTL (non-fatal): ${e}`);
	}
}

/**
 * KV names of a grant's records. A grant with access levels has names of its
 * own: a version from before levels does not find it and refuses it, instead of
 * giving it the full rights of the account after a rollback.
 */
export function grantKeys(hasLevels: boolean): { access: string; session: string } {
	return hasLevels
		? { access: 'level_token:', session: 'level_session:' }
		: { access: 'token:', session: 'refresh_token:' };
}

async function readGrantRecord<T extends { levels?: unknown }>(
	kv: KVNamespace,
	kind: 'access' | 'session',
	hash: string,
): Promise<{ key: string; data: T } | null> {
	for (const hasLevels of [true, false]) {
		const key = grantKeys(hasLevels)[kind] + hash;
		const data = await kv.get<T>(key, 'json');
		// Under a levels name, a record without levels is damaged: no rights.
		if (data) return { key, data: hasLevels && data.levels === undefined ? { ...data, levels: [] } : data };
	}
	return null;
}

/** The session record behind a grant, or null when it is gone or revoked. */
export async function readSession(kv: KVNamespace, sessionHash: string): Promise<OAuthRefreshTokenData | null> {
	const session = (await readGrantRecord<OAuthRefreshTokenData>(kv, 'session', sessionHash))?.data;
	return session && !session.revoked ? session : null;
}

// Validate access token (KV-based) with sliding window renewal.
// Each successful validation extends the token TTL by TOKEN_TTL_SECONDS,
// so tokens only expire if unused for 30 consecutive days.
// Callers should surface `expiresAt` back to clients (e.g. via an
// X-Token-Expires-At response header) so the client cache can track the
// renewed expiry instead of staying frozen at mint time.
//
// This is also where most clients prove they are still in use. The first-party
// CLI keeps only the access token (`cli/auth.ts` never stores `refresh_token`),
// so after the initial `fastmail auth` it never calls /mcp/token again — the
// token endpoint alone is not a sufficient liveness signal for the client
// registration TTL. A valid bearer token is the same "a real user authenticated
// for this client" proof the token grants carry, so slide the registration here
// too, throttled by a stamp on the token record so the common request pays no
// extra client-registration read. Session revocation is checked on every use.
export async function validateAccessToken(
	kv: KVNamespace,
	token: string,
	allowedUsers: string,
	defer?: DeferWork
): Promise<{
	user_id: string;
	user_login: string;
	scope: string | null;
	expiresAt: string;
	/** The session record's hash: identifies the grant. */
	grantId: string;
	/** As stored on the grant. Read it with parseLevels. */
	levels?: unknown;
} | null> {
	const tokenHash = await hashToken(token);
	const stored = await readGrantRecord<OAuthTokenData>(kv, 'access', tokenHash);
	if (!stored || isExpired(stored.data.expires_at)) {
		return null;
	}
	const { key: tokenKey, data } = stored;

	// ALLOWED_USERS is the deployment's immediate revocation control. Check it
	// before either sliding TTL so a removed identity cannot keep its bearer
	// token or client registration alive through continued use.
	if (!isUserAllowed(data.user_login, allowedUsers)) {
		try {
			await kv.delete(tokenKey);
		} catch (e) {
			console.warn(`[oauth] Failed to delete token for unauthorized user (non-fatal): ${e}`);
		}
		return null;
	}

	// Every access descendant uses the same immutable refresh record as its
	// session kill switch. Never slide a bearer whose session is gone or revoked.
	// Old unlinked bearers cannot be safely assigned to a family; fail closed.
	if (!data.refresh_token_hash) return null;
	const session = await readSession(kv, data.refresh_token_hash);
	if (!session || session.client_id !== data.client_id ||
		session.user_id !== data.user_id || session.user_login !== data.user_login || session.scope !== data.scope ||
		JSON.stringify(session.levels) !== JSON.stringify(data.levels)) {
		return null;
	}

	const slideClient = isThrottleElapsed(data.client_ttl_slid_at);

	// Sliding window: extend expiry on each use (best-effort, never blocks auth)
	try {
		data.expires_at = getExpiresAt(TOKEN_TTL_SECONDS);
		if (slideClient) data.client_ttl_slid_at = new Date().toISOString();
		await kv.put(tokenKey, JSON.stringify(data), {
			expirationTtl: TOKEN_TTL_SECONDS,
		});
	} catch (e) {
		console.warn(`[oauth] Failed to renew token TTL (non-fatal): ${e}`);
	}

	if (slideClient) {
		const work = slideClientRegistrationTtl(kv, data.client_id);
		if (defer) defer(work);
		else await work;
	}

	return {
		user_id: data.user_id,
		user_login: data.user_login,
		scope: data.scope,
		expiresAt: data.expires_at,
		grantId: data.refresh_token_hash,
		levels: session.levels,
	};
}

// Validate refresh token (KV-based). Refresh tokens never expire — only
// `revoked=true` (or deleting the record) invalidates them. Returns the KV
// record plus the computed `token_hash`. Callers must not write the record
// back: that would overwrite a revocation made after this read.
export async function validateRefreshToken(
	kv: KVNamespace,
	token: string
): Promise<{ data: OAuthRefreshTokenData; token_hash: string } | null> {
	const tokenHash = await hashToken(token);
	const data = await readSession(kv, tokenHash);
	if (!data) return null;

	return { data, token_hash: tokenHash };
}
