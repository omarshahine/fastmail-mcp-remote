/**
 * Access levels: what one connection (grant) may do.
 *
 * The person picks the levels on the access screen. They are stored on the
 * grant, and every use is checked against BOTH the grant and the account config
 * in `permissions.ts`. The account config stays the upper limit.
 *
 * This module is the only place that combines the two. Tool calls on every
 * endpoint, `tools/list`, send approvals, action URLs and attachment links all
 * ask here.
 */

import { isUserAllowed, readSession } from './oauth-utils';
import {
	getPermissionsConfig,
	getUserConfig,
	getVisibleTools,
	isReadFailure,
	isToolAllowed,
	type PermissionResult,
	type UserConfig,
} from './permissions';

export const ACCESS_LEVELS = ['read', 'write', 'send'] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

/**
 * The level each tool needs. Every tool must be listed: a tool that is missing
 * here needs the highest level, and a test fails. Do not derive this from the
 * category: CONTACTS, for example, would also hold a tool that changes contacts.
 */
export const TOOL_LEVELS: Record<string, AccessLevel> = {
	list_mailboxes: 'read',
	list_emails: 'read',
	get_email: 'read',
	search_emails: 'read',
	get_recent_emails: 'read',
	get_email_attachments: 'read',
	download_attachment: 'read',
	advanced_search: 'read',
	get_thread: 'read',
	get_mailbox_stats: 'read',
	get_account_summary: 'read',
	get_inbox_updates: 'read',
	list_identities: 'read',
	get_memo: 'read',
	ui_get_email_view: 'read',
	list_contacts: 'read',
	get_contact: 'read',
	search_contacts: 'read',
	list_calendars: 'read',
	list_calendar_events: 'read',
	get_calendar_event: 'read',
	check_function_availability: 'read',

	mark_email_read: 'write',
	flag_email: 'write',
	delete_email: 'write',
	move_email: 'write',
	bulk_mark_read: 'write',
	bulk_move: 'write',
	bulk_delete: 'write',
	bulk_flag: 'write',
	create_memo: 'write',
	delete_memo: 'write',
	create_draft: 'write',
	update_draft: 'write',
	// Without guests. With guests it needs `send` too: see requiredLevels.
	create_calendar_event: 'write',
	generate_email_action_urls: 'write',
	// As a draft. With sendImmediately they need `send`: see requiredLevels.
	reply_to_email: 'write',
	forward_email: 'write',

	send_email: 'send',
	send_copy: 'send',
	ui_get_send_review: 'send',
	ui_approve_send: 'send',
};

/** Tools that make a draft, or send at once when `sendImmediately` is true. */
const DRAFT_OR_SEND_TOOLS = new Set(['reply_to_email', 'forward_email']);
const SEND_NOW = { sendImmediately: true };

/** A calendar server may email an invitation to every guest of a new event. */
function invitesGuests(toolName: string, args?: Record<string, unknown>): boolean {
	const guests = args?.participants;
	return toolName === 'create_calendar_event' && guests !== undefined && !(Array.isArray(guests) && guests.length === 0);
}

/** Every level that this call needs. */
export function requiredLevels(toolName: string, args?: Record<string, unknown>): AccessLevel[] {
	if (DRAFT_OR_SEND_TOOLS.has(toolName) && args?.sendImmediately === true) return ['send'];
	if (invitesGuests(toolName, args)) return ['write', 'send'];
	const level = TOOL_LEVELS[toolName];
	return [ACCESS_LEVELS.includes(level) ? level : 'send'];
}

/**
 * One connection. `levels` is absent only on a grant made before levels
 * existed; such a grant keeps the rights of its account.
 */
export interface Grant {
	/** Hash of the refresh token: the session record that revokes the grant. */
	id: string;
	userLogin: string;
	levels?: AccessLevel[];
}

/** Read stored levels. Anything unreadable gives no rights, never more. */
export function parseLevels(stored: unknown): AccessLevel[] | undefined {
	if (stored === undefined) return undefined;
	return Array.isArray(stored) ? ACCESS_LEVELS.filter((level) => stored.includes(level)) : [];
}

function levelResult(grant: Pick<Grant, 'levels'>, toolName: string, args?: Record<string, unknown>): PermissionResult {
	const { levels } = grant;
	const needed = levels && requiredLevels(toolName, args).find((level) => !levels.includes(level));
	if (!needed) return { allowed: true };
	let hint = '';
	if (needed === 'send' && levels.includes('write')) {
		if (DRAFT_OR_SEND_TOOLS.has(toolName)) hint = ` Use '${toolName}' without sendImmediately:true to create a draft instead.`;
		if (invitesGuests(toolName, args)) hint = ' Guests can get an invitation by email. Leave out participants to create the event without guests.';
	}
	return {
		allowed: false,
		error: `Permission denied: '${toolName}' needs the ${needed} access level, which this connection does not have.${hint} To change its access, connect again. This connection keeps its access until it is removed.`,
	};
}

/** The answer when KV fails: no rights, but nothing is decided or used up because of it. */
const RIGHTS_UNREADABLE: PermissionResult = {
	allowed: false,
	error: 'The server could not read the rights of your account or connection. Try again.',
	temporary: true,
};

/** May this grant make this call now? Account config AND grant levels. */
export async function authorizeTool(
	env: Env,
	grant: Pick<Grant, 'userLogin' | 'levels'>,
	toolName: string,
	args?: Record<string, unknown>,
): Promise<PermissionResult> {
	const config = await getPermissionsConfig(env.OAUTH_KV);
	const userConfig = getUserConfig(config, grant.userLogin);
	const account = isToolAllowed(userConfig, toolName, args);
	if (isReadFailure(config)) return RIGHTS_UNREADABLE;
	if (!account.allowed) return account;
	// The account config has no rule for guests. A grant from before levels keeps its rights.
	if (grant.levels && invitesGuests(toolName, args) && !isToolAllowed(userConfig, 'send_email').allowed) {
		return {
			allowed: false,
			error: `Permission denied: '${toolName}' with participants needs Send, which is turned off for your account. Leave out participants to create the event without guests.`,
		};
	}
	return levelResult(grant, toolName, args);
}

/** The tools to advertise to this grant: those with at least one call that it may make. */
export async function visibleToolsFor(
	env: Env,
	grant: Pick<Grant, 'userLogin' | 'levels'>,
): Promise<Set<string>> {
	const config = await getPermissionsConfig(env.OAUTH_KV);
	const userConfig = getUserConfig(config, grant.userLogin);
	return new Set([...getVisibleTools(userConfig)].filter((tool) =>
		levelResult(grant, tool).allowed || (
			DRAFT_OR_SEND_TOOLS.has(tool) &&
			levelResult(grant, tool, SEND_NOW).allowed &&
			isToolAllowed(userConfig, tool, SEND_NOW).allowed
		),
	));
}

/**
 * Who made a link or an approval that is used later, without a Bearer token.
 * `grantId` is absent only on one made before levels existed; those expire
 * within 24 hours of the upgrade.
 */
export interface GrantRef {
	grantId?: string;
	userLogin: string;
}

/**
 * KV name of an attachment link. A version from before levels reads `download:`
 * and does not check the connection, so it must not find these. Its own links
 * name no connection and last 5 minutes, so this version does not read them.
 */
export const DOWNLOAD_PREFIX = 'level_download:';

/**
 * May the grant that made this link or approval still do this? Read from the
 * grant itself, so a removed user, a removed connection or a reduced account
 * also stops what was prepared earlier.
 */
export async function authorizeLaterUse(
	env: Env,
	ref: GrantRef,
	toolName: string,
	args?: Record<string, unknown>,
): Promise<PermissionResult> {
	if (!isUserAllowed(ref.userLogin, env.ALLOWED_USERS || '')) {
		return { allowed: false, error: 'User is no longer authorized.' };
	}
	let levels: AccessLevel[] | undefined;
	if (ref.grantId !== undefined) {
		let session: Awaited<ReturnType<typeof readSession>>;
		try {
			session = await readSession(env.OAUTH_KV, ref.grantId);
		} catch (e) {
			console.error(`[access] KV read of a connection failed: ${e}`);
			return RIGHTS_UNREADABLE;
		}
		if (!session || session.user_login !== ref.userLogin) {
			return { allowed: false, error: 'The connection that made this was removed.' };
		}
		levels = parseLevels(session.levels);
	}
	return authorizeTool(env, { userLogin: ref.userLogin, levels }, toolName, args);
}

export type LevelAvailability = 'full' | 'partial' | 'none';

/** How much of each level the account config allows, for the access screen. */
export function levelAvailability(userConfig: UserConfig): Record<AccessLevel, LevelAvailability> {
	const uses: [AccessLevel, boolean][] = Object.entries(TOOL_LEVELS)
		.map(([tool, level]) => [level, isToolAllowed(userConfig, tool).allowed]);
	for (const tool of DRAFT_OR_SEND_TOOLS) uses.push(['send', isToolAllowed(userConfig, tool, SEND_NOW).allowed]);

	const summarize = (level: AccessLevel): LevelAvailability => {
		const allowed = uses.filter(([needed]) => needed === level).map(([, ok]) => ok);
		return allowed.every(Boolean) ? 'full' : allowed.some(Boolean) ? 'partial' : 'none';
	};
	return { read: summarize('read'), write: summarize('write'), send: summarize('send') };
}
