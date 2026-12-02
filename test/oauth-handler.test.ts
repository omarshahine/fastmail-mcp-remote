import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleGetTokenCallback, handleAuthorize, handleToken } from '../src/oauth-handler';
import { CLIENT_TTL_SECONDS, DEFAULT_SCOPE, hashToken, validateAccessToken } from '../src/oauth-utils';
import { OAuthCodeStore } from '../src/oauth-code-store';

const TEAM_NAME = 'example-team';
const CLIENT_ID = 'access-client-id';

function base64UrlJson(value: unknown): string {
	const base64 = Buffer.from(JSON.stringify(value)).toString('base64');
	return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unsignedIdToken(): string {
	const issuer = `https://${TEAM_NAME}.cloudflareaccess.com/cdn-cgi/access/sso/oidc/${CLIENT_ID}`;
	return `${base64UrlJson({ alg: 'none', typ: 'JWT' })}.${base64UrlJson({
		iss: issuer,
		aud: CLIENT_ID,
		exp: Math.floor(Date.now() / 1000) + 300,
		sub: 'forged-subject',
		email: 'allowed@example.com',
	})}.unsigned`;
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('handleGetTokenCallback', () => {
	it.each(['flag', 'delete'])('issues a valid headless bearer with a revocable backing session (%s)', async (revocation) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
		const keyPair = await crypto.subtle.generateKey({
			name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
		}, true, ['sign', 'verify']) as CryptoKeyPair;
		const issuer = `https://${TEAM_NAME}.cloudflareaccess.com/cdn-cgi/access/sso/oidc/${CLIENT_ID}`;
		const header = base64UrlJson({ alg: 'RS256', typ: 'JWT', kid: 'headless-test-key' });
		const payload = base64UrlJson({
			iss: issuer, aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 300,
			sub: 'user-subject', email: 'allowed@example.com',
		});
		const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(`${header}.${payload}`));
		const idToken = `${header}.${payload}.${Buffer.from(signature).toString('base64url')}`;
		const publicKey = { ...await crypto.subtle.exportKey('jwk', keyPair.publicKey), kid: 'headless-test-key', alg: 'RS256', use: 'sig' };
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url === `${issuer}/token`) return Response.json({ id_token: idToken });
			if (url === `${issuer}/jwks`) return Response.json({ keys: [publicKey] });
			throw new Error('Unexpected provider request');
		}));
		const store = new Map<string, string>([['direct-token-state:state-headless', '{}']]);
		const kv = {
			get: vi.fn(async (key: string, type?: string) => {
				const value = store.get(key);
				return value === undefined ? null : type === 'json' ? JSON.parse(value) : value;
			}),
			put: vi.fn(async (key: string, value: string) => { store.set(key, value); }),
			delete: vi.fn(async (key: string) => { store.delete(key); }),
		};
		const env = {
			OAUTH_KV: kv, ACCESS_TEAM_NAME: TEAM_NAME, ACCESS_CLIENT_ID: CLIENT_ID,
			ACCESS_CLIENT_SECRET: 'test-client-secret', ALLOWED_USERS: 'allowed@example.com',
		} as unknown as Env;
		const url = new URL('https://worker.example/get-token/callback?code=fixture&state=state-headless');
		const response = await handleGetTokenCallback(new Request(url), env, url);
		expect(response.status).toBe(200);
		const html = await response.text();
		const token = html.match(/<code id="token">([^<]+)<\/code>/)?.[1];
		expect(token).toBeTruthy();
		const accessKey = `token:${await hashToken(token!)}`;
		const access = JSON.parse(store.get(accessKey)!);
		expect(access).toMatchObject({ client_id: 'direct-token', user_login: 'allowed@example.com', refresh_token_hash: expect.any(String) });
		const sessionKey = `refresh_token:${access.refresh_token_hash}`;
		const session = JSON.parse(store.get(sessionKey)!);
		expect(session).toMatchObject({ client_id: 'direct-token', access_token_hash: await hashToken(token!) });
		expect(await validateAccessToken(env.OAUTH_KV, token!, env.ALLOWED_USERS!)).toMatchObject({ user_login: 'allowed@example.com' });
		if (revocation === 'delete') store.delete(sessionKey);
		else store.set(sessionKey, JSON.stringify({ ...session, revoked: true }));
		const before = store.get(accessKey);
		kv.put.mockClear();
		vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
		expect(await validateAccessToken(env.OAUTH_KV, token!, env.ALLOWED_USERS!)).toBeNull();
		expect(store.get(accessKey)).toBe(before);
		expect(kv.put).not.toHaveBeenCalled();
	});

	it('rejects forged Access ID tokens before issuing MCP access tokens', async () => {
		const kv = {
			get: vi.fn(async () => JSON.stringify({ team_name: TEAM_NAME })),
			delete: vi.fn(async () => undefined),
			put: vi.fn(async () => undefined),
		};
		const env = {
			OAUTH_KV: kv,
			ACCESS_TEAM_NAME: TEAM_NAME,
			ACCESS_CLIENT_ID: CLIENT_ID,
			ACCESS_CLIENT_SECRET: 'client-secret',
			ALLOWED_USERS: 'allowed@example.com',
		} as unknown as Env;

		vi.stubGlobal(
			'fetch',
			vi.fn(async () => Response.json({ id_token: unsignedIdToken() }))
		);

		const response = await handleGetTokenCallback(
			new Request('https://worker.example/get-token/callback?code=abc&state=state-123'),
			env,
			new URL('https://worker.example/get-token/callback?code=abc&state=state-123')
		);

		expect(response.status).toBe(400);
		expect(await response.text()).toContain('unsupported alg');
		expect(kv.put).not.toHaveBeenCalled();
	});
});

describe('handleAuthorize — redirect_uri allowlist + PKCE enforcement', () => {
	function makeEnv(registration?: { clientId: string; redirectUris: string[] }) {
		const kv = {
			get: vi.fn(async (key: string) =>
				registration && key === `client:${registration.clientId}`
					? JSON.stringify({
						client_id: registration.clientId,
						client_name: 'test client',
						redirect_uris: registration.redirectUris,
					})
					: null
			),
			put: vi.fn(async () => undefined),
			delete: vi.fn(async () => undefined),
		};
		const env = {
			OAUTH_KV: kv,
			ACCESS_TEAM_NAME: TEAM_NAME,
			ACCESS_CLIENT_ID: CLIENT_ID,
		} as unknown as Env;
		return { env, kv };
	}

	function authorizeRequest(params: Record<string, string>) {
		const url = new URL('https://worker.example/mcp/authorize');
		for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
		return { request: new Request(url.toString()), url };
	}

	it('rejects an attacker-controlled redirect_uri for an unregistered client (the exploit)', async () => {
		const { env, kv } = makeEnv();
		const { request, url } = authorizeRequest({
			client_id: 'attacker-random-id',
			redirect_uri: 'https://evil.example/cb',
			response_type: 'code',
			code_challenge: 'a'.repeat(43),
			code_challenge_method: 'S256',
		});

		const response = await handleAuthorize(request, env, url);

		expect(response.status).toBe(400);
		expect(await response.text()).toContain('Invalid redirect_uri');
		// No state persisted — the flow never reached the CF Access redirect.
		expect(kv.put).not.toHaveBeenCalled();
	});

	it('rejects a non-OOB authorize request with no PKCE challenge', async () => {
		const { env, kv } = makeEnv({
			clientId: 'some-client',
			redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
		});
		const { request, url } = authorizeRequest({
			client_id: 'some-client',
			redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
			response_type: 'code',
		});

		const response = await handleAuthorize(request, env, url);

		expect(response.status).toBe(400);
		expect(await response.text()).toContain('PKCE');
		expect(kv.put).not.toHaveBeenCalled();
	});

	it('rejects a plain PKCE method (downgrade attempt)', async () => {
		const { env } = makeEnv({
			clientId: 'some-client',
			redirectUris: ['https://claude.ai/cb'],
		});
		const { request, url } = authorizeRequest({
			client_id: 'some-client',
			redirect_uri: 'https://claude.ai/cb',
			response_type: 'code',
			code_challenge: 'verifier-as-challenge',
			code_challenge_method: 'plain',
		});

		const response = await handleAuthorize(request, env, url);

		expect(response.status).toBe(400);
		expect(await response.text()).toContain('S256');
	});

	it('accepts an allowlisted https redirect with S256 PKCE and 302s to CF Access', async () => {
		const { env, kv } = makeEnv({
			clientId: 'some-client',
			redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
		});
		const { request, url } = authorizeRequest({
			client_id: 'some-client',
			redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
			response_type: 'code',
			code_challenge: 'a'.repeat(43),
			code_challenge_method: 'S256',
		});

		const response = await handleAuthorize(request, env, url);

		expect(response.status).toBe(302);
		expect(response.headers.get('Location')).toContain('cloudflareaccess.com');
		expect(kv.put).toHaveBeenCalledOnce();
	});

	it('accepts a loopback redirect on an ephemeral port with S256 PKCE', async () => {
		const { env } = makeEnv({
			clientId: 'cli-client',
			redirectUris: ['http://127.0.0.1/callback'],
		});
		const { request, url } = authorizeRequest({
			client_id: 'cli-client',
			redirect_uri: 'http://127.0.0.1:53187/callback',
			response_type: 'code',
			code_challenge: 'a'.repeat(43),
			code_challenge_method: 'S256',
		});

		const response = await handleAuthorize(request, env, url);

		expect(response.status).toBe(302);
	});

	it.each([
		['allowlisted HTTPS', 'https://claude.ai/api/mcp/auth_callback'],
		['loopback', 'http://127.0.0.1:53187/callback'],
	])('rejects an unregistered client using an otherwise valid %s redirect', async (_kind, redirectUri) => {
		const { env, kv } = makeEnv();
		const { request, url } = authorizeRequest({
			client_id: 'unknown-client',
			redirect_uri: redirectUri,
			response_type: 'code',
			code_challenge: 'a'.repeat(43),
			code_challenge_method: 'S256',
		});

		const response = await handleAuthorize(request, env, url);

		expect(response.status).toBe(400);
		expect(await response.text()).toContain('Invalid client_id');
		expect(kv.put).not.toHaveBeenCalled();
	});

	// RFC 8252 §7.3: a REGISTERED client's loopback callback must still match
	// when the runtime port differs, since native clients bind ephemeral ports.
	// This is exactly how the fastmail CLI behaves: it registers a portless
	// loopback URI, then authorizes on whatever port it got.
	describe('registered-client loopback matching ignores the port', () => {
		function makeRegisteredEnv(registeredUris: string[]) {
			const kv = {
				get: vi.fn(async (key: string) =>
					key.startsWith('client:')
						? JSON.stringify({ client_id: 'cli', client_name: 'cli', redirect_uris: registeredUris })
						: null
				),
				put: vi.fn(async () => undefined),
				delete: vi.fn(async () => undefined),
			};
			return {
				OAUTH_KV: kv,
				ACCESS_TEAM_NAME: TEAM_NAME,
				ACCESS_CLIENT_ID: CLIENT_ID,
			} as unknown as Env;
		}

		it.each([
			['IPv4', 'http://127.0.0.1/callback', 'http://127.0.0.1:53187/callback'],
			['localhost', 'http://localhost/callback', 'http://localhost:53187/callback'],
			['IPv6', 'http://[::1]/callback', 'http://[::1]:53187/callback'],
		])('allows a %s loopback callback on a different port', async (_label, registered, requested) => {
			const env = makeRegisteredEnv([registered]);
			const { request, url } = authorizeRequest({
				client_id: 'cli',
				redirect_uri: requested,
				response_type: 'code',
				code_challenge: 'a'.repeat(43),
				code_challenge_method: 'S256',
			});

			const response = await handleAuthorize(request, env, url);

			expect(response.status).toBe(302);
		});

		it('still rejects a loopback callback whose path differs from the registered one', async () => {
			const env = makeRegisteredEnv(['http://127.0.0.1/callback']);
			const { request, url } = authorizeRequest({
				client_id: 'cli',
				redirect_uri: 'http://127.0.0.1:53187/evil',
				response_type: 'code',
				code_challenge: 'a'.repeat(43),
				code_challenge_method: 'S256',
			});

			const response = await handleAuthorize(request, env, url);

			expect(response.status).toBe(400);
		});
	});
});

describe('handleToken — client registration TTL slides on use', () => {
	const CLIENT_RECORD = {
		client_id: 'registered-client',
		client_name: 'Test Client',
		redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
	};

	// KV fake that serves whatever the handler asks for by key prefix and
	// records every write, so a test can assert on the `client:` write alone.
	function makeKv(overrides: Record<string, unknown> = {}) {
		const store: Record<string, unknown> = {
			'client:registered-client': { ...CLIENT_RECORD },
			...overrides,
		};
		const put = vi.fn(async (key: string, value: string) => {
			store[key] = JSON.parse(value);
		});
		const kv = {
			// `type` is 'json' for the typed reads and undefined for raw string reads.
			get: vi.fn(async (key: string, type?: string) => {
				const value = store[key];
				if (value === undefined) return null;
				return type === 'json' ? value : JSON.stringify(value);
			}),
			put,
			delete: vi.fn(async (key: string) => {
				delete store[key];
			}),
		};
		return { kv, put, store };
	}

	class MemoryStorage {
		private values = new Map<string, unknown>();

		constructor(code?: unknown) {
			if (code) this.values.set('code', structuredClone(code));
		}

		async get<T>(key: string): Promise<T | undefined> {
			return this.values.get(key) as T | undefined;
		}

		async put(key: string, value: unknown): Promise<void> {
			this.values.set(key, structuredClone(value));
		}

		async setAlarm(): Promise<void> {}

		async deleteAll(): Promise<void> {
			this.values.clear();
		}
	}

	class MemoryState {
		readonly storage: MemoryStorage;
		private queue: Promise<unknown> = Promise.resolve();

		constructor(code?: unknown) {
			this.storage = new MemoryStorage(code);
		}

		blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
			const result = this.queue.then(callback);
			this.queue = result.then(() => undefined, () => undefined);
			return result;
		}
	}

	function codeNamespace(records: Record<string, unknown>) {
		const stores = new Map<string, OAuthCodeStore>();
		return {
			getByName(code: string) {
				let codeStore = stores.get(code);
				if (!codeStore) {
					codeStore = new OAuthCodeStore(
						new MemoryState(records[`code:${code}`]) as unknown as DurableObjectState,
						{} as Env,
					);
					stores.set(code, codeStore);
				}
				return {
					fetch: (request: Request | string, init?: RequestInit) =>
						codeStore!.fetch(new Request(request, init)),
				};
			},
		};
	}

	function env(kv: unknown, records: Record<string, unknown> = {}): Env {
		return {
			OAUTH_KV: kv,
			AUTHORIZATION_CODES: codeNamespace(records),
			ALLOWED_USERS: 'allowed@example.com',
		} as unknown as Env;
	}

	function tokenRequest(params: Record<string, string>): Request {
		return new Request('https://worker.example/mcp/token', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams(params).toString(),
		});
	}

	function clientWrites(put: ReturnType<typeof vi.fn>) {
		return put.mock.calls.filter((call: any[]) => String(call[0]).startsWith('client:'));
	}

	it('returns the default mcp:write scope recorded on the code in the token response', async () => {
		// The scope a client omitted at authorize time is carried on the code and
		// echoed here. Guards against the default silently regaining mcp:read.
		const { kv, store } = makeKv({
			'code:auth-code-default': {
				client_id: 'registered-client',
				user_id: 'user-1',
				user_login: 'allowed@example.com',
				user_email: 'allowed@example.com',
				scope: DEFAULT_SCOPE,
				redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
				code_challenge: null,
				code_challenge_method: null,
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				used: false,
			},
		});
		const response = await handleToken(
			tokenRequest({
				grant_type: 'authorization_code',
				code: 'auth-code-default',
				client_id: 'registered-client',
				redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
			}),
			env(kv, store)
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { scope?: string; access_token: string; refresh_token: string };
		expect(body.scope).toBe('mcp:write');
		expect(store[`token:${await hashToken(body.access_token)}`]).toMatchObject({
			refresh_token_hash: await hashToken(body.refresh_token),
		});
	});

	it.each(['flag', 'delete'])('revokes original and refreshed access tokens through the same session record (%s)', async (method) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
		const { kv, put, store } = makeKv({
			'code:session-code': {
				client_id: 'registered-client', user_id: 'user-1', user_login: 'allowed@example.com',
				user_email: 'allowed@example.com', scope: DEFAULT_SCOPE,
				redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
				code_challenge: null, code_challenge_method: null,
				expires_at: new Date(Date.now() + 60_000).toISOString(), used: false,
			},
		});
		const testEnv = env(kv, store);
		const issued = await handleToken(tokenRequest({ grant_type: 'authorization_code', code: 'session-code',
			client_id: 'registered-client', redirect_uri: 'https://claude.ai/api/mcp/auth_callback' }), testEnv);
		expect(issued.status).toBe(200);
		const pair = await issued.json() as { access_token: string; refresh_token: string };
		const refreshKey = `refresh_token:${await hashToken(pair.refresh_token)}`;
		const tokens = [pair.access_token];
		for (let i = 0; i < 2; i++) {
			const renewed = await handleToken(tokenRequest({ grant_type: 'refresh_token', refresh_token: pair.refresh_token }), testEnv);
			expect(renewed.status).toBe(200);
			tokens.push((await renewed.json() as { access_token: string }).access_token);
		}
		for (const token of tokens) {
			expect(await validateAccessToken(kv as unknown as KVNamespace, token, testEnv.ALLOWED_USERS!)).not.toBeNull();
		}
		if (method === 'delete') delete store[refreshKey];
		else store[refreshKey] = { ...(store[refreshKey] as object), revoked: true };
		const before = structuredClone(store);
		put.mockClear();
		vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
		for (const token of tokens) {
			expect(await validateAccessToken(kv as unknown as KVNamespace, token, testEnv.ALLOWED_USERS!)).toBeNull();
		}
		const denied = await handleToken(tokenRequest({ grant_type: 'refresh_token', refresh_token: pair.refresh_token }), testEnv);
		expect(denied.status).toBe(400);
		expect(put).not.toHaveBeenCalled();
		expect(store).toEqual(before);
	});

	it('slides the registration on the authorization_code grant', async () => {
		const { kv, put, store } = makeKv({
			'code:auth-code-1': {
				client_id: 'registered-client',
				user_id: 'user-1',
				user_login: 'allowed@example.com',
				user_email: 'allowed@example.com',
				scope: 'mcp:read mcp:write',
				redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
				code_challenge: null,
				code_challenge_method: null,
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				used: false,
			},
		});

		const response = await handleToken(
			tokenRequest({
				grant_type: 'authorization_code',
				code: 'auth-code-1',
				client_id: 'registered-client',
				redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
			}),
			env(kv, store)
		);

		expect(response.status).toBe(200);
		const writes = clientWrites(put);
		expect(writes).toHaveLength(1);
		expect(writes[0][2]).toEqual({ expirationTtl: CLIENT_TTL_SECONDS });
	});

	it.each([
		[
			'missing client_id',
			{ redirect_uri: 'https://claude.ai/api/mcp/auth_callback' },
			'Missing client_id parameter',
		],
		[
			'missing redirect_uri',
			{ client_id: 'registered-client' },
			'Missing redirect_uri parameter',
		],
		[
			'mismatched client_id',
			{ client_id: 'other-client', redirect_uri: 'https://claude.ai/api/mcp/auth_callback' },
			'client_id mismatch',
		],
		[
			'mismatched redirect_uri',
			{ client_id: 'registered-client', redirect_uri: 'https://claude.ai/other' },
			'redirect_uri mismatch',
		],
	])('rejects %s without consuming the authorization code', async (_name, params, message) => {
		const codeKey = 'code:auth-code-1';
		const { kv, store } = makeKv({
			[codeKey]: {
				client_id: 'registered-client',
				user_id: 'user-1',
				user_login: 'allowed@example.com',
				user_email: 'allowed@example.com',
				scope: 'mcp:read mcp:write',
				redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
				code_challenge: null,
				code_challenge_method: null,
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				used: false,
			},
		});

		const testEnv = env(kv, store);
		const response = await handleToken(
			tokenRequest({ grant_type: 'authorization_code', code: 'auth-code-1', ...params }),
			testEnv,
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error_description: message });
		const inspection = await testEnv.AUTHORIZATION_CODES.getByName('auth-code-1')
			.fetch('https://oauth-code.internal/inspect');
		expect(inspection.status).toBe(200);
	});

	it('allows only one concurrent redemption of an authorization code', async () => {
		const { kv, store } = makeKv({
			'code:auth-code-1': {
				client_id: 'registered-client',
				user_id: 'user-1',
				user_login: 'allowed@example.com',
				user_email: 'allowed@example.com',
				scope: 'mcp:read mcp:write',
				redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
				code_challenge: null,
				code_challenge_method: null,
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				used: false,
			},
		});
		const testEnv = env(kv, store);
		const params = {
			grant_type: 'authorization_code',
			code: 'auth-code-1',
			client_id: 'registered-client',
			redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
		};

		const responses = await Promise.all([
			handleToken(tokenRequest(params), testEnv),
			handleToken(tokenRequest(params), testEnv),
		]);

		expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
	});

	it('slides the registration on the refresh_token grant — the only hot path a refresh-only client touches', async () => {
		const refreshToken = 'refresh-token-value';
		const refreshKey = `refresh_token:${await hashToken(refreshToken)}`;
		const { kv, put } = makeKv({
			[refreshKey]: {
				client_id: 'registered-client',
				user_id: 'user-1',
				user_login: 'allowed@example.com',
				scope: 'mcp:read mcp:write',
				access_token_hash: 'old-hash',
				created_at: new Date(Date.now() - 86_400_000).toISOString(),
			},
		});

		const response = await handleToken(
			tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken }),
			env(kv)
		);

		expect(response.status).toBe(200);
		const writes = clientWrites(put);
		expect(writes).toHaveLength(1);
		expect(writes[0][2]).toEqual({ expirationTtl: CLIENT_TTL_SECONDS });
	});

	it('a refresh racing an operator revocation leaves the revocation in place', async () => {
		const refreshToken = 'refresh-token-value';
		const tokenHash = await hashToken(refreshToken);
		const refreshKey = `refresh_token:${tokenHash}`;
		const { kv, store } = makeKv({
			[refreshKey]: {
				client_id: 'registered-client',
				user_id: 'user-1',
				user_login: 'allowed@example.com',
				scope: 'mcp:read mcp:write',
				access_token_hash: 'old-hash',
				created_at: new Date(Date.now() - 86_400_000).toISOString(),
			},
		});
		// The operator revokes the record after the grant has validated it
		// (i.e. when the new access token is written), before it finishes.
		const put = kv.put;
		kv.put = vi.fn(async (key: string, value: string) => {
			await put(key, value);
			if (key.startsWith('token:')) {
				store[refreshKey] = { ...(store[refreshKey] as object), revoked: true };
			}
		});

		const first = await handleToken(
			tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken }),
			env(kv)
		);
		expect(first.status).toBe(200);
		const firstBody = await first.json() as { access_token: string };
		expect(await validateAccessToken(kv as unknown as KVNamespace, firstBody.access_token, 'allowed@example.com')).toBeNull();

		expect(store[refreshKey]).toMatchObject({ revoked: true, access_token_hash: 'old-hash' });
		expect(store[`refresh_token_usage:${tokenHash}`]).toMatchObject({
			access_token_hash: expect.any(String),
			last_used_at: expect.any(String),
		});

		const second = await handleToken(
			tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken }),
			env(kv)
		);
		expect(second.status).toBe(400);
		expect(await second.json()).toMatchObject({ error: 'invalid_grant' });
	});

	it('a refresh does not re-create a refresh-token record deleted mid-grant', async () => {
		const refreshToken = 'refresh-token-value';
		const refreshKey = `refresh_token:${await hashToken(refreshToken)}`;
		const { kv, store } = makeKv({
			[refreshKey]: {
				client_id: 'registered-client',
				user_id: 'user-1',
				user_login: 'allowed@example.com',
				scope: 'mcp:read mcp:write',
				access_token_hash: 'old-hash',
				created_at: new Date(Date.now() - 86_400_000).toISOString(),
			},
		});
		const put = kv.put;
		kv.put = vi.fn(async (key: string, value: string) => {
			await put(key, value);
			if (key.startsWith('token:')) delete store[refreshKey];
		});

		const response = await handleToken(
			tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken }),
			env(kv)
		);

		expect(response.status).toBe(200);
		expect(store[refreshKey]).toBeUndefined();
		const body = await response.json() as { access_token: string };
		expect(await validateAccessToken(kv as unknown as KVNamespace, body.access_token, 'allowed@example.com')).toBeNull();
	});

	it('still issues a token when the client record has already lapsed', async () => {
		const refreshToken = 'refresh-token-value';
		const refreshKey = `refresh_token:${await hashToken(refreshToken)}`;
		const { kv, put, store } = makeKv({
			[refreshKey]: {
				client_id: 'lapsed-client',
				user_id: 'user-1',
				user_login: 'allowed@example.com',
				scope: null,
				access_token_hash: 'old-hash',
				created_at: new Date(Date.now() - 86_400_000).toISOString(),
			},
		});
		delete store['client:registered-client'];

		const response = await handleToken(
			tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken }),
			env(kv)
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ token_type: 'Bearer' });
		// A lapsed record is never recreated — re-registration is the recovery path.
		expect(clientWrites(put)).toHaveLength(0);
	});
});
