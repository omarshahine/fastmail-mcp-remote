/**
 * OAuth Handler for MCP Server (KV-based)
 * Adapted from travel-hub for KV storage instead of D1
 *
 * Flow: a client (or /get-token) starts at Access, the callback verifies the
 * person and shows the access screen, and only the answer to that screen makes
 * an authorization code or a token.
 */

import {
	generateState,
	generateCode,
	generateToken,
	hashToken,
	getExpiresAt,
	isExpired,
	isUserAllowed,
	isAllowedRedirectUri,
	isLoopbackHost,
	verifyCodeChallenge,
	validateRefreshToken,
	slideClientRegistrationTtl,
	type DeferWork,
	STATE_TTL_SECONDS,
	CODE_TTL_SECONDS,
	CONSENT_TTL_SECONDS,
	TOKEN_TTL_SECONDS,
	CLIENT_TTL_SECONDS,
	DEFAULT_SCOPE,
	grantKeys,
	REFRESH_TOKEN_USAGE_PREFIX,
	REFRESH_TOKEN_USAGE_TTL_SECONDS,
	resolveAccessTeamName,
	type AccessIdTokenClaims,
	type AccessRequest,
	type ConsentRecord,
	type OAuthStateData,
	type OAuthTokenData,
	type OAuthRefreshTokenData,
	type OAuthRefreshTokenUsage,
	type OAuthClientData,
} from './oauth-utils';
import {
	consumeAuthorizationCode,
	consumeConsent,
	createAuthorizationCode,
	createConsent,
	inspectAuthorizationCode,
	inspectConsent,
} from './oauth-code-store';
import { ACCESS_LEVELS, levelAvailability, type AccessLevel } from './access-levels';
import {
	isFromThisSite,
	ACCESS_TEAM_NAME_ERROR,
	canFinishSignIn,
	finishAccessSignIn,
	isSameBrowser,
	signOutThen,
	startAccessSignIn,
} from './access-signin';
import { cleanClientName, consentPage, describeLevels, leavePage, messagePage, tryAgainPage } from './consent-page';
import { escapeHtml, generateNonce, htmlSecurityHeaders } from './html';
import { readLimitedText } from './mcp-input';
import { getPermissionsConfig, getUserConfig, isReadFailure } from './permissions';

/** Far more than the access form or a token request needs. */
const MAX_FORM_BYTES = 64 * 1024;
/** Real names are far shorter. A sign-in stores the name, and a huge one breaks that. */
const MAX_CLIENT_NAME_LENGTH = 1000;

// Issue a paired access token + refresh token and persist both in KV.
// Refresh tokens have no KV TTL — they live until explicitly revoked.
async function issueTokenPair(
	kv: KVNamespace,
	args: {
		client_id: string;
		client_name?: string | null;
		user_id: string;
		user_login: string;
		scope: string | null;
		levels: AccessLevel[];
	}
): Promise<{ access_token: string; refresh_token: string; expires_in: number }> {
	const accessToken = generateToken();
	const refreshToken = generateToken();
	const accessTokenHash = await hashToken(accessToken);
	const refreshTokenHash = await hashToken(refreshToken);
	const tokenExpiresAt = getExpiresAt(TOKEN_TTL_SECONDS);

	const accessData: OAuthTokenData = {
		client_id: args.client_id,
		user_id: args.user_id,
		user_login: args.user_login,
		scope: args.scope,
		levels: args.levels,
		expires_at: tokenExpiresAt,
		refresh_token_hash: refreshTokenHash,
	};
	const keys = grantKeys(true);
	await kv.put(keys.access + accessTokenHash, JSON.stringify(accessData), {
		expirationTtl: TOKEN_TTL_SECONDS,
	});

	const refreshData: OAuthRefreshTokenData = {
		client_id: args.client_id,
		user_id: args.user_id,
		user_login: args.user_login,
		scope: args.scope,
		levels: args.levels,
		access_token_hash: accessTokenHash,
		created_at: new Date().toISOString(),
	};
	// The metadata makes `wrangler kv key list` a readable list of connections.
	await kv.put(keys.session + refreshTokenHash, JSON.stringify(refreshData), {
		metadata: {
			client: cleanClientName(args.client_name),
			levels: args.levels,
			created_at: refreshData.created_at,
		},
	});

	return {
		access_token: accessToken,
		refresh_token: refreshToken,
		expires_in: TOKEN_TTL_SECONDS,
	};
}

// Keep a client's registration alive after it proves it is in use. Handed to
// `ctx.waitUntil` when the caller has an ExecutionContext, so the KV read (and
// at most one write a day) never sits in the response path; otherwise awaited.
// Failures are swallowed inside slideClientRegistrationTtl.
async function slideClientRegistration(
	env: Env,
	clientId: string | undefined,
	defer?: DeferWork
): Promise<void> {
	const work = slideClientRegistrationTtl(env.OAUTH_KV, clientId);
	// With a deferral hook this returns immediately and the runtime keeps the
	// write alive past the response. Without one (tests, or a caller with no
	// ExecutionContext) it is awaited so the work still completes.
	if (defer) {
		defer(work);
		return;
	}
	await work;
}

// OAuth Discovery Endpoint
export function handleOAuthDiscovery(url: URL): Response {
	const metadata = {
		issuer: url.origin,
		authorization_endpoint: `${url.origin}/mcp/authorize`,
		token_endpoint: `${url.origin}/mcp/token`,
		registration_endpoint: `${url.origin}/register`,
		scopes_supported: ['mcp:write'],
		response_types_supported: ['code'],
		response_modes_supported: ['query'],
		grant_types_supported: ['authorization_code', 'refresh_token'],
		token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
		code_challenge_methods_supported: ['S256'],
		service_documentation: url.origin,
		logo_uri: `${url.origin}/favicon.png`,
	};

	return new Response(JSON.stringify(metadata), {
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': 'public, max-age=3600',
		},
	});
}

// Authorization Endpoint
export async function handleAuthorize(request: Request, env: Env, url: URL): Promise<Response> {
	if (!env.OAUTH_KV) {
		return new Response('KV namespace not available', { status: 500 });
	}

	if (!env.ACCESS_CLIENT_ID) {
		return new Response('OAuth not configured', { status: 500 });
	}

	// Parse OAuth request parameters
	const clientId = url.searchParams.get('client_id');
	const redirectUri = url.searchParams.get('redirect_uri');
	const responseType = url.searchParams.get('response_type');
	const clientState = url.searchParams.get('state');
	const scope = url.searchParams.get('scope') || DEFAULT_SCOPE;
	const codeChallenge = url.searchParams.get('code_challenge');
	const codeChallengeMethod = url.searchParams.get('code_challenge_method');

	// Validate required parameters
	if (!clientId) {
		return new Response('Missing client_id parameter', { status: 400 });
	}
	if (!redirectUri) {
		return new Response('Missing redirect_uri parameter', { status: 400 });
	}
	if (responseType && responseType !== 'code') {
		return new Response('Invalid response_type, only "code" is supported', { status: 400 });
	}

	// PKCE: only S256 is accepted. `plain` is rejected because it offers no
	// protection against an intercepted authorization code.
	if (codeChallenge && codeChallengeMethod !== 'S256') {
		return new Response('Only code_challenge_method=S256 is supported', { status: 400 });
	}

	// Validate redirect URI against the host allowlist. This is enforced for
	// ALL clients — registered or not — so open dynamic registration can never
	// whitelist an attacker-controlled origin and phish an auth code to it
	// (the unregistered→any-https fallback that made this exploitable is gone).
	const isOOBUri = isOutOfBand(redirectUri);
	if (!isAllowedRedirectUri(redirectUri, url.origin, env.ALLOWED_REDIRECT_HOSTS)) {
		return new Response('Invalid redirect_uri', { status: 400 });
	}
	const lookup = env.OAUTH_KV.get(`client:${clientId}`);
	// The manual flow needs only the name, and its client_id can be longer than a KV key.
	const clientJson = isOOBUri ? await lookup.catch(() => null) : await lookup;
	const client = clientJson ? (JSON.parse(clientJson) as OAuthClientData) : null;
	if (!isOOBUri) {
		// Every redirecting client must be registered. The host allowlist is a
		// deployment boundary, not a substitute for binding a client_id to its
		// declared callbacks. OOB remains available for explicit manual flows.
		if (!client) {
			return new Response('Invalid client_id', { status: 400 });
		}
		// Loopback URIs match on scheme+host+path but ignore the port because
		// native/CLI clients bind an ephemeral port at runtime (RFC 8252 §7.3).
		if (!redirectUriMatchesRegistered(redirectUri, client.redirect_uris)) {
			return new Response('Invalid redirect_uri', { status: 400 });
		}
	}

	// Require PKCE (S256) for every non-OOB flow. Without this, an intercepted
	// authorization code alone is enough to mint a full-scope token. OOB is
	// exempt because its code is shown on-screen and never auto-redirected.
	if (!isOOBUri && (!codeChallenge || codeChallengeMethod !== 'S256')) {
		return new Response('PKCE (code_challenge with S256) is required for non-OOB flows', { status: 400 });
	}

	return startFlow(request, env, url.origin, CLIENT_FLOW, {
		client_id: clientId,
		// The manual flow accepts any client_id. Show the name only for an app that registered this flow.
		client_name: client && (!isOOBUri || client.redirect_uris.includes(redirectUri)) ? client.client_name : null,
		redirect_uri: redirectUri,
		client_state: clientState,
		scope,
		code_challenge: codeChallenge,
		code_challenge_method: codeChallengeMethod,
	});
}

// The two ways in. Each has its own callback, registered in the Access app, and
// its own state records, so an answer for one cannot finish the other. A version
// from before levels reads `state:` and `direct-token-state:`, and would finish
// the sign-in without the access screen, so these names are different.
interface Flow {
	statePrefix: string;
	callbackPath: string;
}
const CLIENT_FLOW: Flow = { statePrefix: 'level_state:', callbackPath: '/mcp/callback' };
const DIRECT_FLOW: Flow = { statePrefix: 'level_direct_state:', callbackPath: '/get-token/callback' };

const DIRECT_REQUEST: AccessRequest = {
	client_id: 'direct-token',
	client_name: 'A command-line token',
	redirect_uri: null,
	client_state: null,
	scope: DEFAULT_SCOPE,
	code_challenge: null,
	code_challenge_method: null,
};

/** Store the request with its sign-in proof, and go to Access. */
async function startFlow(
	request: Request,
	env: Env,
	origin: string,
	flow: Flow,
	accessRequest: AccessRequest,
	options: { signOutFirst?: boolean } = {},
): Promise<Response> {
	// The Access team comes only from deployment config. A `team_name` query
	// parameter (sent by older CLI versions) is ignored.
	if (!resolveAccessTeamName(env.ACCESS_TEAM_NAME)) {
		return new Response(ACCESS_TEAM_NAME_ERROR, { status: 500 });
	}
	const state = generateState();
	const { proof, location, cookie } = await startAccessSignIn(request, env, {
		callbackUrl: origin + flow.callbackPath,
		state,
	});
	const record: OAuthStateData = { ...accessRequest, ...proof, expires_at: getExpiresAt(STATE_TTL_SECONDS) };
	await env.OAUTH_KV.put(flow.statePrefix + state, JSON.stringify(record), { expirationTtl: STATE_TTL_SECONDS });

	const response = options.signOutFirst
		? leavePage(signOutThen(location), 'Signing out', 'Next, sign in with the account that you want to use.')
		: new Response(null, { status: 302, headers: { Location: location } });
	response.headers.set('Set-Cookie', cookie);
	return response;
}

// Callback Endpoint
export function handleCallback(request: Request, env: Env, url: URL): Promise<Response> {
	return finishFlow(request, env, url, CLIENT_FLOW);
}

/** The callback of both flows: verify the person, then show the access screen. */
async function finishFlow(request: Request, env: Env, url: URL, flow: Flow): Promise<Response> {
	if (!env.OAUTH_KV) {
		return new Response('KV namespace not available', { status: 500 });
	}
	if (!env.ACCESS_CLIENT_ID || !env.ACCESS_CLIENT_SECRET) {
		return new Response('OAuth not configured', { status: 500 });
	}

	const error = url.searchParams.get('error');
	if (error) {
		return messagePage('Sign-in not completed', `Cloudflare Access answered: ${error.slice(0, 100)}`, 400);
	}
	const code = url.searchParams.get('code');
	const state = url.searchParams.get('state');
	if (!code || !state) {
		return messagePage('Sign-in not completed', 'Missing code or state parameter.', 400);
	}

	const stateKey = flow.statePrefix + state;
	const stateJson = await env.OAUTH_KV.get(stateKey);
	const record = stateJson ? (JSON.parse(stateJson) as OAuthStateData) : null;
	if (!record || !record.nonce || isExpired(record.expires_at)) {
		return messagePage('This page is no longer valid', 'The sign-in took too long or was already used. Start again from your app.', 400);
	}
	// Never answer the client here: whoever holds this address may not be the
	// person who started the sign-in.
	if (!(await canFinishSignIn(request, record))) {
		return messagePage('Start again', 'This sign-in was started in another browser. Start again from your app.', 400);
	}
	// Read this first: without it the screen cannot be right, and the sign-in is not used up yet.
	const config = await getPermissionsConfig(env.OAUTH_KV);
	if (isReadFailure(config)) {
		return messagePage('Try again', 'The server could not read the settings of your account. Nothing was allowed. Wait a moment, then reload this page.', 503, { keepOpener: true });
	}
	await env.OAUTH_KV.delete(stateKey);

	let identity: AccessIdTokenClaims;
	try {
		identity = await finishAccessSignIn(env, { callbackUrl: url.origin + flow.callbackPath, code, proof: record });
	} catch (err) {
		return answerClient(record, { error: 'server_error', error_description: err instanceof Error ? err.message : 'Unknown error' });
	}
	if (!isUserAllowed(identity.email, env.ALLOWED_USERS || '')) {
		return answerClient(record, NOT_ALLOWED);
	}

	const token = generateState();
	const userConfig = getUserConfig(config, identity.email);
	const levels = levelAvailability(userConfig);
	const consent: ConsentRecord = {
		kind: 'consent',
		client_id: record.client_id,
		client_name: record.client_name,
		redirect_uri: record.redirect_uri,
		client_state: record.client_state,
		scope: record.scope,
		code_challenge: record.code_challenge,
		code_challenge_method: record.code_challenge_method,
		user_id: identity.sub,
		user_login: identity.email,
		browser: record.browser,
		read_offered: levels.read !== 'none',
		expires_at: getExpiresAt(CONSENT_TTL_SECONDS),
	};
	await createConsent(env, token, consent);
	return consentPage({
		clientId: consent.client_id,
		clientName: cleanClientName(consent.client_name),
		destination: describeDestination(consent.redirect_uri),
		userLogin: consent.user_login,
		token,
		levels,
		texts: describeLevels(env, userConfig),
	});
}

const NOT_ALLOWED = { error: 'access_denied', error_description: 'This user is not allowed to use this server' };

function isOutOfBand(redirectUri: string): boolean {
	return redirectUri === 'urn:ietf:wg:oauth:2.0:oob' || redirectUri.startsWith('oob:');
}

function describeDestination(redirectUri: string | null): string {
	if (redirectUri === null) return 'This page. The token is shown here for you to copy.';
	if (isOutOfBand(redirectUri)) return 'This page. A code is shown here for you to copy.';
	const url = new URL(redirectUri);
	return isLoopbackHost(url.hostname) ? `${url.host} (an app on this computer)` : url.host;
}

/** The client's redirect address with an OAuth answer in it. Null when there is none. */
function clientAnswerUrl(
	target: Pick<AccessRequest, 'redirect_uri' | 'client_state'>,
	answer: Record<string, string>,
): string | null {
	if (target.redirect_uri === null || isOutOfBand(target.redirect_uri)) return null;
	const url = new URL(target.redirect_uri);
	for (const [name, value] of Object.entries(answer)) url.searchParams.set(name, value);
	if (target.client_state) url.searchParams.set('state', target.client_state);
	return url.toString();
}

/** End a sign-in without an access screen. */
function answerClient(
	target: Pick<AccessRequest, 'redirect_uri' | 'client_state'>,
	answer: { error: string; error_description: string },
): Response {
	const location = clientAnswerUrl(target, answer);
	return location
		? new Response(null, { status: 302, headers: { Location: location } })
		: renderDirectTokenError(answer.error_description);
}

interface Choice {
	decision: 'allow' | 'cancel' | 'switch';
	/** What was ticked. Read has no box to post. */
	picked: AccessLevel[];
}

/** Read the form strictly. A field, value or repeat that the screen never sends is a refusal. */
function readChoice(form: URLSearchParams, clientId: string): Choice | null {
	const picked = new Set<string>();
	for (const [name, value] of form.entries()) {
		if (name === 'level') {
			if ((value !== 'write' && value !== 'send') || picked.has(value)) return null;
			picked.add(value);
		} else if (!['request', 'client', 'decision'].includes(name) || form.getAll(name).length !== 1) {
			return null;
		}
	}
	if (form.get('client') !== clientId) return null;
	const decision = form.get('decision');
	if (decision !== 'allow' && decision !== 'cancel' && decision !== 'switch') return null;
	return { decision, picked: ACCESS_LEVELS.filter((level) => picked.has(level)) };
}

/** POST /mcp/consent: the answer to the access screen. */
export async function handleConsent(request: Request, env: Env, url: URL): Promise<Response> {
	const refuse = (status: number, text: string) => messagePage('Nothing was allowed', text, status);
	if (!isFromThisSite(request, url)) {
		return refuse(403, 'The answer did not come from the access page.');
	}
	if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
		return refuse(415, 'The answer has the wrong format.');
	}
	const body = await readLimitedText(request, MAX_FORM_BYTES);
	if (body === null) return refuse(413, 'The answer is too large.');
	const form = new URLSearchParams(body);
	const token = form.get('request') ?? '';
	const waiting = await inspectConsent(env, token);
	if (!waiting) {
		return refuse(400, 'This page was already used or has expired. Start again from your app.');
	}
	if (!(await isSameBrowser(request, waiting.browser))) {
		return refuse(403, 'This page belongs to another browser. Start again from your app.');
	}
	const choice = readChoice(form, waiting.client_id);
	// The account may have changed while the page was open.
	const config = await getPermissionsConfig(env.OAUTH_KV);
	if (choice?.decision === 'allow' && isReadFailure(config)) return tryAgainPage([...form.entries()]);
	// From here on the page is used up, whatever the answer is.
	const consent = await consumeConsent(env, token);
	if (!consent) {
		return refuse(400, 'This page was already used or has expired. Start again from your app.');
	}
	if (!choice) {
		return refuse(400, 'The answer does not match the access page. Start again from your app.');
	}

	const isDirect = consent.redirect_uri === null;
	if (choice.decision === 'switch') {
		const { client_id, client_name, redirect_uri, client_state, scope, code_challenge, code_challenge_method } = consent;
		return startFlow(
			request, env, url.origin, isDirect ? DIRECT_FLOW : CLIENT_FLOW,
			{ client_id, client_name, redirect_uri, client_state, scope, code_challenge, code_challenge_method },
			{ signOutFirst: true },
		);
	}
	const goBack = (answer: Record<string, string>, title: string): Response | null => {
		const target = clientAnswerUrl(consent, answer);
		return target === null
			? null
			: leavePage(target, title, 'Going back to your app. If nothing happens, open the app again.');
	};
	if (choice.decision === 'cancel') {
		return goBack({ error: 'access_denied', error_description: 'The user did not allow access' }, 'Not connected')
			?? messagePage('Nothing was allowed', 'No access was given. You can close this page.');
	}

	if (!isUserAllowed(consent.user_login, env.ALLOWED_USERS || '')) {
		return goBack(NOT_ALLOWED, 'Not connected') ?? refuse(403, NOT_ALLOWED.error_description);
	}
	const available = levelAvailability(getUserConfig(config, consent.user_login));
	if (choice.picked.some((level) => available[level] === 'none')) {
		return refuse(400, 'The answer asks for access that this account does not have. Start again from your app.');
	}
	// Read is always on, but only when the screen offered it and the account still has it.
	const levels = ACCESS_LEVELS.filter((level) =>
		choice.picked.includes(level) || (level === 'read' && consent.read_offered && available.read !== 'none'));
	if (levels.length === 0) {
		return refuse(400, 'No access was picked that this account has. Start again from your app.');
	}

	if (consent.redirect_uri === null) {
		// Direct clients receive only the bearer, but it still needs the shared
		// refresh record as its revocable session, just like OAuth-issued tokens.
		const pair = await issueTokenPair(env.OAUTH_KV, { ...consent, levels });
		const expiry = new Date(getExpiresAt(pair.expires_in)).toLocaleDateString('en-US', {
			month: 'long', day: 'numeric', year: 'numeric',
		});
		return renderDirectTokenSuccess(pair.access_token, consent.user_login, expiry, url.origin, levels);
	}

	const authCode = generateCode();
	await createAuthorizationCode(env, authCode, {
		client_id: consent.client_id,
		client_name: consent.client_name,
		user_id: consent.user_id,
		user_login: consent.user_login,
		user_email: consent.user_login,
		scope: consent.scope,
		levels,
		redirect_uri: consent.redirect_uri,
		code_challenge: consent.code_challenge,
		code_challenge_method: consent.code_challenge_method,
		expires_at: getExpiresAt(CODE_TTL_SECONDS),
		used: false,
	});
	// Without a redirect address, show the code for manual copy-paste (SSH/headless flow).
	return goBack({ code: authCode }, 'Connected') ?? renderOOBPage(authCode, consent.client_state);
}

// Token Endpoint
export async function handleToken(request: Request, env: Env, defer?: DeferWork): Promise<Response> {
	if (!env.OAUTH_KV) {
		return jsonError('server_error', 'KV namespace not available', 500);
	}

	let body: {
		grant_type?: string;
		code?: string;
		redirect_uri?: string;
		client_id?: string;
		code_verifier?: string;
		refresh_token?: string;
	};

	// Parse request body (support both JSON and form-urlencoded)
	const contentType = request.headers.get('Content-Type') || '';
	const text = await readLimitedText(request, MAX_FORM_BYTES);
	if (text === null) return jsonError('invalid_request', 'Request body is too large', 413);
	if (contentType.includes('application/json')) {
		body = JSON.parse(text);
	} else if (contentType.includes('application/x-www-form-urlencoded')) {
		const formData = new URLSearchParams(text);
		body = {
			grant_type: formData.get('grant_type') as string,
			code: formData.get('code') as string,
			redirect_uri: formData.get('redirect_uri') as string | undefined,
			client_id: formData.get('client_id') as string | undefined,
			code_verifier: formData.get('code_verifier') as string | undefined,
			refresh_token: formData.get('refresh_token') as string | undefined,
		};
	} else {
		return jsonError('invalid_request', 'Unsupported Content-Type', 400);
	}

	if (body.grant_type === 'refresh_token') {
		return handleRefreshTokenGrant(body, env, defer);
	}

	if (body.grant_type !== 'authorization_code') {
		return jsonError('unsupported_grant_type', 'Only authorization_code and refresh_token grants are supported', 400);
	}

	if (!body.code) {
		return jsonError('invalid_request', 'Missing code parameter', 400);
	}
	if (!body.client_id) {
		return jsonError('invalid_request', 'Missing client_id parameter', 400);
	}
	if (!body.redirect_uri) {
		return jsonError('invalid_request', 'Missing redirect_uri parameter', 400);
	}

	// Inspect without consuming so invalid client binding or PKCE attempts do not
	// burn a valid code. A successful request atomically consumes it below.
	const authCode = await inspectAuthorizationCode(env, body.code);
	if (!authCode) {
		return jsonError('invalid_grant', 'Invalid or expired authorization code', 400);
	}
	// Every code comes from the access screen, so one without levels is not ours.
	if (isExpired(authCode.expires_at) || authCode.used || !Array.isArray(authCode.levels)) {
		return jsonError('invalid_grant', 'Invalid or expired authorization code', 400);
	}

	// Validate client_id matches
	if (body.client_id !== authCode.client_id) {
		return jsonError('invalid_grant', 'client_id mismatch', 400);
	}

	// Validate redirect_uri matches
	if (body.redirect_uri !== authCode.redirect_uri) {
		return jsonError('invalid_grant', 'redirect_uri mismatch', 400);
	}

	// Defense in depth: re-check the bound redirect_uri against the host
	// allowlist at token time, so a code minted before an allowlist change
	// (or via any future authorize-side gap) still cannot be redeemed for a
	// token destined to a disallowed origin.
	if (!isAllowedRedirectUri(authCode.redirect_uri, new URL(request.url).origin, env.ALLOWED_REDIRECT_HOSTS)) {
		return jsonError('invalid_grant', 'redirect_uri not permitted', 400);
	}

	// Validate PKCE if code challenge was provided. Only S256 is accepted —
	// `plain` offers no protection against an intercepted code.
	if (authCode.code_challenge) {
		if (authCode.code_challenge_method !== 'S256') {
			return jsonError('invalid_grant', 'Only S256 PKCE is supported', 400);
		}
		if (!body.code_verifier) {
			return jsonError('invalid_request', 'Missing code_verifier for PKCE', 400);
		}

		const isValid = await verifyCodeChallenge(body.code_verifier, authCode.code_challenge, 'S256');
		if (!isValid) {
			return jsonError('invalid_grant', 'Invalid code_verifier', 400);
		}
	}

	// Only one concurrent redeemer can win this serialized consume operation.
	const consumedCode = await consumeAuthorizationCode(env, body.code);
	if (!consumedCode) {
		return jsonError('invalid_grant', 'Invalid or expired authorization code', 400);
	}

	// Issue paired access + refresh tokens
	const pair = await issueTokenPair(env.OAUTH_KV, {
		client_id: consumedCode.client_id,
		client_name: consumedCode.client_name,
		user_id: consumedCode.user_id,
		user_login: consumedCode.user_login,
		scope: consumedCode.scope,
		levels: consumedCode.levels,
	});

	// The client is demonstrably in use — keep its registration from lapsing.
	// Deferred where the runtime allows it: the token is already durably stored,
	// so this must not add KV latency to the response.
	await slideClientRegistration(env, consumedCode.client_id, defer);

	return new Response(
		JSON.stringify({
			access_token: pair.access_token,
			refresh_token: pair.refresh_token,
			token_type: 'Bearer',
			expires_in: pair.expires_in,
			scope: consumedCode.scope,
			access_levels: consumedCode.levels,
			user_login: consumedCode.user_login,
		}),
		{
			status: 200,
			headers: {
				'Content-Type': 'application/json',
				'Cache-Control': 'no-store',
				Pragma: 'no-cache',
			},
		}
	);
}

// Handle grant_type=refresh_token: validate the presented refresh token,
// re-check the user against ALLOWED_USERS (so the env var remains a real
// kill switch — removing an email must cut off refresh too, not just new
// auth-code flows), and mint a new access token. The refresh token itself
// is non-rotating: the same token value is returned, paired with a new
// access token. Revocation happens either via ALLOWED_USERS changes or by
// setting `revoked: true` on the KV entry.
async function handleRefreshTokenGrant(
	body: { refresh_token?: string; client_id?: string },
	env: Env,
	defer?: DeferWork
): Promise<Response> {
	if (!env.OAUTH_KV) {
		return jsonError('server_error', 'KV namespace not available', 500);
	}
	if (!body.refresh_token) {
		return jsonError('invalid_request', 'Missing refresh_token parameter', 400);
	}

	const validated = await validateRefreshToken(env.OAUTH_KV, body.refresh_token);
	if (!validated) {
		return jsonError('invalid_grant', 'Invalid or revoked refresh token', 400);
	}
	const { data: refreshData, token_hash: refreshTokenHash } = validated;

	// Re-check allowlist on every refresh. Without this, removing a user
	// from ALLOWED_USERS would only block new auth-code flows — an existing
	// refresh token could mint access tokens indefinitely.
	if (!isUserAllowed(refreshData.user_login, env.ALLOWED_USERS || '')) {
		// RFC 6749 §5.2: all token-endpoint error responses use HTTP 400.
		return jsonError('invalid_grant', 'User no longer authorized', 400);
	}

	if (body.client_id && body.client_id !== refreshData.client_id) {
		return jsonError('invalid_grant', 'client_id mismatch', 400);
	}

	// Mint a fresh access token. Reuse the caller's refresh token (non-rotating).
	const accessToken = generateToken();
	const accessTokenHash = await hashToken(accessToken);
	const tokenExpiresAt = getExpiresAt(TOKEN_TTL_SECONDS);

	const accessData: OAuthTokenData = {
		client_id: refreshData.client_id,
		user_id: refreshData.user_id,
		user_login: refreshData.user_login,
		scope: refreshData.scope,
		// Copied, never chosen: a refresh cannot add a level.
		...(refreshData.levels !== undefined && { levels: refreshData.levels }),
		expires_at: tokenExpiresAt,
		refresh_token_hash: refreshTokenHash,
	};
	await env.OAUTH_KV.put(grantKeys(refreshData.levels !== undefined).access + accessTokenHash, JSON.stringify(accessData), {
		expirationTtl: TOKEN_TTL_SECONDS,
	});

	// Record the new access_token_hash link and last_used_at stamp under a
	// separate key. The refresh-token record itself is never rewritten here:
	// writing back the snapshot read above would undo a `revoked: true` (or
	// re-create a deleted record) set by an operator in the meantime.
	// Best-effort: the access token above is what the client receives.
	try {
		const usage: OAuthRefreshTokenUsage = {
			access_token_hash: accessTokenHash,
			last_used_at: new Date().toISOString(),
		};
		await env.OAUTH_KV.put(`${REFRESH_TOKEN_USAGE_PREFIX}${refreshTokenHash}`, JSON.stringify(usage), {
			expirationTtl: REFRESH_TOKEN_USAGE_TTL_SECONDS,
		});
	} catch (e) {
		console.warn(`[oauth] Failed to update refresh token metadata (non-fatal): ${e}`);
	}

	// A refresh-token-only client never reaches /authorize, so this and token
	// validation are the only places its registration can be kept alive.
	await slideClientRegistration(env, refreshData.client_id, defer);

	return new Response(
		JSON.stringify({
			access_token: accessToken,
			refresh_token: body.refresh_token,
			token_type: 'Bearer',
			expires_in: TOKEN_TTL_SECONDS,
			scope: refreshData.scope,
			...(refreshData.levels !== undefined && { access_levels: refreshData.levels }),
			user_login: refreshData.user_login,
		}),
		{
			status: 200,
			headers: {
				'Content-Type': 'application/json',
				'Cache-Control': 'no-store',
				Pragma: 'no-cache',
			},
		}
	);
}

// Client Registration Endpoint
export async function handleRegister(request: Request, env: Env): Promise<Response> {
	if (request.method !== 'POST') {
		return new Response('Method not allowed', { status: 405 });
	}

	if (!env.OAUTH_KV) {
		return jsonError('server_error', 'KV namespace not available', 500);
	}

	let body: { client_name?: string; redirect_uris?: string[] };
	try {
		body = await request.json();
	} catch {
		return jsonError('invalid_request', 'Invalid JSON body', 400);
	}

	if (!body.client_name) {
		return jsonError('invalid_request', 'Missing client_name', 400);
	}
	const name: unknown = body.client_name;
	if ((typeof name === 'string' ? name : JSON.stringify(name)).length > MAX_CLIENT_NAME_LENGTH) {
		return jsonError('invalid_client_metadata', `client_name is too long (at most ${MAX_CLIENT_NAME_LENGTH} characters)`, 400);
	}

	if (!body.redirect_uris || !Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) {
		return jsonError('invalid_request', 'Missing or invalid redirect_uris', 400);
	}

	// Reject registration outright if any redirect_uri is outside the host
	// allowlist, so unauthenticated registration cannot stage a phishing target.
	const workerOrigin = new URL(request.url).origin;
	for (const uri of body.redirect_uris) {
		if (typeof uri !== 'string' || !isAllowedRedirectUri(uri, workerOrigin, env.ALLOWED_REDIRECT_HOSTS)) {
			return jsonError('invalid_redirect_uri', `redirect_uri not permitted: ${uri}`, 400);
		}
	}

	// Generate client credentials
	const clientId = generateState();

	const clientData: OAuthClientData = {
		client_id: clientId,
		client_name: body.client_name,
		redirect_uris: body.redirect_uris,
	};

	// TTL-bounded so open, unauthenticated registration cannot grow OAUTH_KV
	// without limit. Clients re-register transparently once a record lapses.
	await env.OAUTH_KV.put(`client:${clientId}`, JSON.stringify(clientData), {
		expirationTtl: CLIENT_TTL_SECONDS,
	});

	return new Response(
		JSON.stringify({
			client_id: clientId,
			client_name: body.client_name,
			redirect_uris: body.redirect_uris,
		}),
		{
			status: 201,
			headers: { 'Content-Type': 'application/json' },
		}
	);
}

// Whether a requested redirect_uri is covered by a client's registered set.
// Exact string match, except loopback URIs match on scheme+host+path while
// ignoring the port, per RFC 8252 §7.3 — native/CLI clients bind an ephemeral
// port that won't equal the one they registered.
//
// Loopback detection MUST come from the shared isLoopbackHost (IPv4, IPv6, and
// localhost). An inline copy here previously omitted IPv6, so a client that
// registered http://[::1]/callback passed the global allowlist but was then
// rejected by this matcher.
function isLoopbackUrl(u: URL): boolean {
	return isLoopbackHost(u.hostname) && (u.protocol === 'http:' || u.protocol === 'https:');
}

function redirectUriMatchesRegistered(redirectUri: string, registered: string[]): boolean {
	if (registered.includes(redirectUri)) return true;

	let reqUrl: URL;
	try {
		reqUrl = new URL(redirectUri);
	} catch {
		return false;
	}
	if (!isLoopbackUrl(reqUrl)) return false;

	return registered.some((entry) => {
		try {
			const regUrl = new URL(entry);
			return (
				isLoopbackUrl(regUrl) &&
				regUrl.protocol === reqUrl.protocol &&
				regUrl.hostname === reqUrl.hostname &&
				regUrl.pathname === reqUrl.pathname
			);
		} catch {
			return false;
		}
	});
}

function jsonError(error: string, description: string, status: number): Response {
	return new Response(JSON.stringify({ error, error_description: description }), {
		status,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache' },
	});
}

// Render OOB page for explicit headless/SSH OAuth flow (no redirect attempt)
function renderOOBPage(authCode: string, clientState: string | null): Response {
	const nonce = generateNonce();
	const html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<link rel="icon" href="/favicon.png" type="image/png">
	<title>Fastmail MCP - Authorization Complete</title>
	<style>
		* { box-sizing: border-box; margin: 0; padding: 0; }
		body {
			font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, sans-serif;
			background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
			min-height: 100vh;
			display: flex;
			align-items: center;
			justify-content: center;
			padding: 20px;
		}
		.container {
			background: white;
			border-radius: 16px;
			padding: 40px;
			max-width: 500px;
			width: 100%;
			box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.25);
		}
		.icon {
			width: 64px;
			height: 64px;
			background: linear-gradient(135deg, #10b981 0%, #059669 100%);
			border-radius: 50%;
			display: flex;
			align-items: center;
			justify-content: center;
			margin: 0 auto 24px;
		}
		.icon svg { width: 32px; height: 32px; fill: white; }
		h1 {
			text-align: center;
			color: #1f2937;
			font-size: 24px;
			margin-bottom: 8px;
		}
		.subtitle {
			text-align: center;
			color: #6b7280;
			margin-bottom: 32px;
		}
		.code-label {
			font-size: 14px;
			font-weight: 600;
			color: #374151;
			margin-bottom: 8px;
		}
		.code-box {
			background: #f3f4f6;
			border: 2px solid #e5e7eb;
			border-radius: 8px;
			padding: 16px;
			font-family: 'SF Mono', SFMono-Regular, ui-monospace, Menlo, monospace;
			font-size: 14px;
			word-break: break-all;
			color: #1f2937;
			position: relative;
		}
		.copy-btn {
			position: absolute;
			top: 8px;
			right: 8px;
			background: #4f46e5;
			color: white;
			border: none;
			border-radius: 6px;
			padding: 8px 16px;
			font-size: 12px;
			font-weight: 600;
			cursor: pointer;
			transition: all 0.2s;
		}
		.copy-btn:hover { background: #4338ca; }
		.copy-btn.copied { background: #10b981; }
		.instructions {
			margin-top: 24px;
			padding: 16px;
			background: #fef3c7;
			border-radius: 8px;
			border-left: 4px solid #f59e0b;
		}
		.instructions-title {
			font-weight: 600;
			color: #92400e;
			margin-bottom: 8px;
		}
		.instructions ol {
			color: #78350f;
			padding-left: 20px;
			font-size: 14px;
			line-height: 1.6;
		}
		${clientState ? '.state-info { margin-top: 16px; font-size: 12px; color: #9ca3af; }' : ''}
	</style>
</head>
<body>
	<div class="container">
		<div class="icon">
			<svg viewBox="0 0 24 24"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z"/></svg>
		</div>
		<h1>Authorization Successful</h1>
		<p class="subtitle">Copy this code and paste it into Claude Code</p>

		<div class="code-label">Authorization Code</div>
		<div class="code-box">
			<code id="authCode">${authCode}</code>
			<button class="copy-btn" id="copyBtn">Copy</button>
		</div>

		<div class="instructions">
			<div class="instructions-title">📋 Next Steps</div>
			<ol>
				<li>Copy the code above</li>
				<li>Return to your terminal (SSH session)</li>
				<li>Paste the code when Claude Code prompts for it</li>
				<li>You can close this browser tab</li>
			</ol>
		</div>
		${clientState ? `<div class="state-info">State: ${escapeHtml(clientState)}</div>` : ''}
	</div>

	<script nonce="${nonce}">
		document.getElementById('copyBtn').addEventListener('click', () => {
			const code = document.getElementById('authCode').textContent;
			navigator.clipboard.writeText(code).then(() => {
				const btn = document.getElementById('copyBtn');
				btn.textContent = 'Copied!';
				btn.classList.add('copied');
				setTimeout(() => {
					btn.textContent = 'Copy';
					btn.classList.remove('copied');
				}, 2000);
			});
		});
	</script>
</body>
</html>`;

	return new Response(html, {
		status: 200,
		headers: htmlSecurityHeaders({ scriptNonce: nonce }),
	});
}

// =====================================================
// DIRECT TOKEN FLOW (for SSH/headless scenarios)
// =====================================================
// This flow bypasses Claude Code's OAuth entirely.
// User visits /get-token, authenticates, gets a token to configure manually.

// Initiates direct token flow - redirects to Cloudflare Access
export async function handleGetToken(request: Request, env: Env, url: URL): Promise<Response> {
	if (!env.ACCESS_CLIENT_ID) {
		return new Response('OAuth not configured', { status: 500 });
	}

	return startFlow(request, env, url.origin, DIRECT_FLOW, DIRECT_REQUEST);
}

// Callback for direct token flow. The token is made and shown only after the
// person answers the access screen.
export function handleGetTokenCallback(request: Request, env: Env, url: URL): Promise<Response> {
	return finishFlow(request, env, url, DIRECT_FLOW);
}

function renderDirectTokenSuccess(token: string, email: string, expiry: string, origin: string, levels: AccessLevel[]): Response {
	const nonce = generateNonce();
	const html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<link rel="icon" href="/favicon.png" type="image/png">
	<title>Fastmail MCP - Token Generated</title>
	<style>
		* { box-sizing: border-box; margin: 0; padding: 0; }
		body {
			font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
			background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
			min-height: 100vh;
			display: flex;
			align-items: center;
			justify-content: center;
			padding: 20px;
		}
		.container {
			background: white;
			border-radius: 16px;
			padding: 40px;
			max-width: 700px;
			width: 100%;
			box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.25);
		}
		.icon {
			width: 64px;
			height: 64px;
			background: linear-gradient(135deg, #10b981 0%, #059669 100%);
			border-radius: 50%;
			display: flex;
			align-items: center;
			justify-content: center;
			margin: 0 auto 24px;
		}
		.icon svg { width: 32px; height: 32px; fill: white; }
		h1 { text-align: center; color: #1f2937; font-size: 24px; margin-bottom: 8px; }
		.subtitle { text-align: center; color: #6b7280; margin-bottom: 24px; }
		.user-info {
			text-align: center;
			padding: 12px;
			background: #f0fdf4;
			border-radius: 8px;
			color: #166534;
			margin-bottom: 24px;
			font-size: 14px;
		}
		.section { margin-bottom: 24px; }
		.section-title { font-weight: 600; color: #374151; margin-bottom: 8px; font-size: 14px; }
		.token-box {
			background: #1f2937;
			border-radius: 8px;
			padding: 16px;
			font-family: 'SF Mono', monospace;
			font-size: 12px;
			color: #10b981;
			word-break: break-all;
		}
		.copy-btn {
			margin-top: 8px;
			min-height: 44px;
			background: #4f46e5;
			color: white;
			border: none;
			border-radius: 6px;
			padding: 8px 20px;
			font-size: 14px;
			font-weight: 600;
			cursor: pointer;
		}
		.copy-btn:hover { background: #4338ca; }
		.copy-btn.copied { background: #10b981; }
		.command-box {
			background: #f3f4f6;
			border-radius: 8px;
			padding: 12px 16px;
			font-family: 'SF Mono', monospace;
			font-size: 12px;
			color: #1f2937;
			overflow-x: auto;
			white-space: nowrap;
		}
		.warning {
			padding: 16px;
			background: #fef3c7;
			border-radius: 8px;
			border-left: 4px solid #f59e0b;
			font-size: 14px;
			color: #92400e;
		}
		.warning-title { font-weight: 600; margin-bottom: 4px; }
		.expiry { text-align: center; color: #6b7280; font-size: 13px; margin-top: 16px; }
	</style>
</head>
<body>
	<div class="container">
		<div class="icon">
			<svg viewBox="0 0 24 24"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z"/></svg>
		</div>
		<h1>Token Generated Successfully</h1>
		<p class="subtitle">Use this token to configure Fastmail MCP in Claude Code</p>

		<div class="user-info">✓ Authenticated as ${escapeHtml(email)}</div>

		<div class="section">
			<div class="section-title">Your Access Token</div>
			<div class="token-box">
				<code id="token">${token}</code>
			</div>
			<button class="copy-btn" id="copyBtn">Copy</button>
		</div>

		<div class="section">
			<div class="section-title">Add to Claude Code</div>
			<div class="command-box">
				claude mcp add --transport http fastmail-remote ${origin}/mcp --header "Authorization: Bearer ${token}"
			</div>
		</div>

		<div class="warning">
			<div class="warning-title">⚠️ Keep this token secret</div>
			Anyone who has it can use your Fastmail account with this access: ${levels.map((level) => level[0].toUpperCase() + level.slice(1)).join(', ')}.
		</div>

		<p class="expiry">Token expires: ${expiry}</p>
	</div>

	<script nonce="${nonce}">
		document.getElementById('copyBtn').addEventListener('click', () => {
			navigator.clipboard.writeText(document.getElementById('token').textContent).then(() => {
				const btn = document.getElementById('copyBtn');
				btn.textContent = 'Copied!';
				btn.classList.add('copied');
				setTimeout(() => { btn.textContent = 'Copy'; btn.classList.remove('copied'); }, 2000);
			});
		});
	</script>
</body>
</html>`;

	return new Response(html, {
		status: 200,
		headers: htmlSecurityHeaders({ scriptNonce: nonce }),
	});
}

function renderDirectTokenError(message: string): Response {
	const html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<link rel="icon" href="/favicon.png" type="image/png">
	<title>Fastmail MCP - Error</title>
	<style>
		* { box-sizing: border-box; margin: 0; padding: 0; }
		body {
			font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
			background: linear-gradient(135deg, #ef4444 0%, #dc2626 100%);
			min-height: 100vh;
			display: flex;
			align-items: center;
			justify-content: center;
			padding: 20px;
		}
		.container {
			background: white;
			border-radius: 16px;
			padding: 40px;
			max-width: 500px;
			width: 100%;
			text-align: center;
		}
		.icon {
			width: 64px;
			height: 64px;
			background: #fecaca;
			border-radius: 50%;
			display: flex;
			align-items: center;
			justify-content: center;
			margin: 0 auto 24px;
		}
		.icon svg { width: 32px; height: 32px; fill: #dc2626; }
		h1 { color: #1f2937; font-size: 24px; margin-bottom: 16px; }
		.message { color: #6b7280; margin-bottom: 24px; }
		.retry {
			display: inline-block;
			background: #4f46e5;
			color: white;
			padding: 12px 24px;
			border-radius: 8px;
			text-decoration: none;
			font-weight: 600;
		}
		.retry:hover { background: #4338ca; }
	</style>
</head>
<body>
	<div class="container">
		<div class="icon">
			<svg viewBox="0 0 24 24"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12 19 6.41z"/></svg>
		</div>
		<h1>Token Generation Failed</h1>
		<p class="message">${escapeHtml(message)}</p>
		<a href="/get-token" class="retry">Try Again</a>
	</div>
</body>
</html>`;

	return new Response(html, {
		status: 400,
		headers: htmlSecurityHeaders(),
	});
}
