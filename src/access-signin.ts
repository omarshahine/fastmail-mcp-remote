/**
 * Sign-in through Cloudflare Access, tied to the browser that started it.
 *
 * Every flow that goes to Access uses this module. It keeps three one-time
 * values in the flow's state record:
 *
 *   - `browser`: the hash of a random id in a cookie. Only the browser that
 *     started a sign-in can finish it.
 *   - `nonce`: checked here in the signed ID token, so a code from another
 *     sign-in is refused. It fails closed when Access returns none.
 *   - `code_verifier`: PKCE S256. Access checks it only when PKCE is on for the
 *     Access app, which this Worker cannot see. So it is an extra, not the proof.
 *
 * Nothing here depends on the identity provider behind Access. The Worker needs
 * only `sub` and `email` in the ID token that Access signs.
 */

import {
	CONSENT_TTL_SECONDS,
	STATE_TTL_SECONDS,
	generateCodeChallenge,
	generateRandomString,
	getAccessBaseUrl,
	hashToken,
	resolveAccessTeamName,
	verifyAccessIdToken,
	type AccessIdTokenClaims,
} from './oauth-utils';

export const ACCESS_TEAM_NAME_ERROR = 'ACCESS_TEAM_NAME is not configured or is not a valid Cloudflare Access team name';

/** Kept in the state record. Absent on a record made before these checks existed. */
export interface SignInProof {
	browser: string;
	nonce: string;
	code_verifier: string;
}

const BROWSER_COOKIE_NAME = '__Host-fm_browser';
// Long enough for a slow sign-in followed by a slow choice on the screen.
const BROWSER_COOKIE_MAX_AGE = STATE_TTL_SECONDS + CONSENT_TTL_SECONDS;

function readBrowserId(request: Request): string | null {
	for (const part of (request.headers.get('Cookie') ?? '').split(';')) {
		const cookie = part.trim();
		if (!cookie.startsWith(`${BROWSER_COOKIE_NAME}=`)) continue;
		const id = cookie.slice(BROWSER_COOKIE_NAME.length + 1);
		return /^[0-9a-f]{64}$/.test(id) ? id : null;
	}
	return null;
}

export async function isSameBrowser(request: Request, browser: unknown): Promise<boolean> {
	const id = readBrowserId(request);
	return id !== null && (await hashToken(id)) === browser;
}

/**
 * Whether a page of this site sent this form. Our pages use `no-referrer`, and
 * browsers then send `Origin: null` with a form post. In that case the browser's
 * own Sec-Fetch-Site header, which no page can set, has to say same-origin.
 */
export function isFromThisSite(request: Request, url: URL): boolean {
	const origin = request.headers.get('Origin');
	if (origin !== null && origin !== 'null') return origin === url.origin;
	return request.headers.get('Sec-Fetch-Site') === 'same-origin';
}

/**
 * Start a sign-in. All tabs share one browser id, so a second start does not
 * break the first. Throws when the Access team is not configured.
 */
export async function startAccessSignIn(
	request: Request,
	env: Env,
	options: { callbackUrl: string; state: string },
): Promise<{ proof: SignInProof; location: string; cookie: string }> {
	const teamName = resolveAccessTeamName(env.ACCESS_TEAM_NAME);
	if (!teamName) throw new Error(ACCESS_TEAM_NAME_ERROR);

	let codeVerifier: string;
	let challenge: string;
	do {
		codeVerifier = generateRandomString(32);
		challenge = await generateCodeChallenge(codeVerifier);
		// Cloudflare warns that a challenge with a leading `-` or `_` can fail to parse.
	} while (!/^[A-Za-z0-9]/.test(challenge));
	const nonce = generateRandomString(32);
	const browserId = readBrowserId(request) ?? generateRandomString(32);

	const params = new URLSearchParams({
		client_id: env.ACCESS_CLIENT_ID,
		redirect_uri: options.callbackUrl,
		response_type: 'code',
		scope: 'openid email profile',
		state: options.state,
		nonce,
		code_challenge: challenge,
		code_challenge_method: 'S256',
	});
	return {
		proof: { browser: await hashToken(browserId), nonce, code_verifier: codeVerifier },
		location: `${getAccessBaseUrl(teamName)}/${env.ACCESS_CLIENT_ID}/authorization?${params}`,
		cookie: `${BROWSER_COOKIE_NAME}=${browserId}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${BROWSER_COOKIE_MAX_AGE}`,
	};
}

/**
 * The address that ends the Access session and then opens `location`. Access
 * accepts a return address on its own team domain, which `location` always is.
 */
export function signOutThen(location: string): string {
	const url = new URL('/cdn-cgi/access/logout', location);
	url.searchParams.set('returnTo', location);
	return url.toString();
}

/** Whether this callback may use the record: it is complete, and from this browser. */
export async function canFinishSignIn<T extends Partial<SignInProof>>(
	request: Request,
	record: T,
): Promise<boolean> {
	return Boolean(record.nonce && record.code_verifier) && isSameBrowser(request, record.browser);
}

/** Exchange the Access code and return the verified identity. */
export async function finishAccessSignIn(
	env: Env,
	options: { callbackUrl: string; code: string; proof: Partial<SignInProof> },
): Promise<AccessIdTokenClaims> {
	const { nonce, code_verifier: codeVerifier } = options.proof;
	if (!nonce || !codeVerifier) throw new Error('The sign-in record is incomplete');
	const teamName = resolveAccessTeamName(env.ACCESS_TEAM_NAME);
	if (!teamName) throw new Error(ACCESS_TEAM_NAME_ERROR);

	const response = await fetch(`${getAccessBaseUrl(teamName)}/${env.ACCESS_CLIENT_ID}/token`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			client_id: env.ACCESS_CLIENT_ID,
			client_secret: env.ACCESS_CLIENT_SECRET,
			code: options.code,
			redirect_uri: options.callbackUrl,
			code_verifier: codeVerifier,
		}),
	});
	if (!response.ok) throw new Error(`Cloudflare Access refused the sign-in code (${response.status})`);
	const data = (await response.json()) as { id_token?: string; error?: string };
	if (data.error || !data.id_token) throw new Error('Cloudflare Access did not return an identity token');

	const identity = await verifyAccessIdToken(data.id_token, { teamName, clientId: env.ACCESS_CLIENT_ID });
	if (identity.nonce === undefined) throw new Error('Access returned no nonce in the ID token');
	if (identity.nonce !== nonce) throw new Error('The ID token belongs to another sign-in');
	return identity;
}
