/** HTML of the access screen and the short pages around it. No scripts. */

import type { AccessLevel, LevelAvailability } from './access-levels';
import { escapeHtml, htmlSecurityHeaders } from './html';
import { inlineReplyApprovalEnabled } from './inline-approval';
import { isToolAllowed, type UserConfig } from './permissions';
import { getSendApprovalMode } from './send-approval';

const MAX_CLIENT_NAME_LENGTH = 60;

/**
 * A client picks its own name, so treat it as hostile text: no control, format
 * or direction characters (they can hide or reorder words), one line, limited
 * length. The caller still escapes it.
 */
export function cleanClientName(name: unknown): string {
	const text = (typeof name === 'string' ? name : '')
		.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ')
		.replace(/\p{C}/gu, '')
		.trim();
	const characters = [...text];
	if (characters.length === 0) return 'An app without a name';
	return characters.length > MAX_CLIENT_NAME_LENGTH
		? `${characters.slice(0, MAX_CLIENT_NAME_LENGTH).join('').trimEnd()}…`
		: text;
}

const STYLE = `
	:root {
		color-scheme: light dark;
		--page: #f3f1ec; --card: #fffefb; --text: #22252b; --soft: #5c616b; --line: #d9d5cb;
		--accent: #1f5c4d; --on-accent: #ffffff; --focus: #b4540a;
	}
	@media (prefers-color-scheme: dark) {
		:root {
			--page: #15171a; --card: #1f2226; --text: #eceae4; --soft: #a9adb5; --line: #3b4047;
			--accent: #8fd3bf; --on-accent: #10231d; --focus: #ffb366;
		}
	}
	* { box-sizing: border-box; }
	body {
		margin: 0; min-height: 100vh; min-height: 100dvh; padding: 24px 16px;
		display: grid; place-items: center;
		background: var(--page); color: var(--text);
		font: 1rem/1.5 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
	}
	main {
		width: 100%; max-width: 30rem; padding: 32px;
		background: var(--card); border: 1px solid var(--line); border-radius: 14px;
	}
	h1 { margin: 0 0 12px; font-size: 1.375rem; line-height: 1.3; font-weight: 650; text-wrap: balance; overflow-wrap: anywhere; }
	p { margin: 0; overflow-wrap: anywhere; }
	.soft { color: var(--soft); font-size: .9375rem; }
	.who { margin: 0; padding: 12px 0; border-block: 1px solid var(--line); }
	.who div { display: flex; flex-wrap: wrap; gap: 0 12px; padding: 2px 0; }
	.who dt { flex: 0 0 6.5rem; color: var(--soft); }
	.who dd { margin: 0; flex: 1 1 12rem; min-width: 0; overflow-wrap: anywhere; }
	fieldset { margin: 20px 0; padding: 0; border: 0; }
	legend { padding: 0; margin-bottom: 4px; font-weight: 650; }
	.level { display: grid; grid-template-columns: 24px 1fr; gap: 0 12px; padding: 12px 0; }
	.level + .level { border-top: 1px solid var(--line); }
	.level input { width: 22px; height: 22px; margin: 1px 0 0; accent-color: var(--accent); }
	.level label { font-weight: 600; min-height: 24px; }
	.level p { grid-column: 2; color: var(--soft); font-size: .9375rem; }
	.level .state { color: var(--text); font-weight: 500; }
	.off label { color: var(--soft); }
	.buttons { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 24px; }
	button { font: inherit; cursor: pointer; }
	.buttons button {
		min-height: 48px; padding: 8px 16px; border-radius: 10px; font-weight: 650;
		border: 1px solid var(--line); background: transparent; color: var(--text);
	}
	.buttons .allow { border-color: var(--accent); background: var(--accent); color: var(--on-accent); }
	.switch { margin-top: 0; }
	.switch button {
		min-height: 32px; padding: 0; border: 0; background: none;
		color: var(--accent); text-decoration: underline; text-underline-offset: 3px;
	}
	:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; border-radius: 4px; }
	@media (max-width: 30rem) { main { padding: 24px 20px; } }
`;

function page(title: string, body: string, options: { status?: number; head?: string; form?: boolean; keepOpener?: boolean } = {}): Response {
	const html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no">
	${options.head ?? ''}
	<title>${escapeHtml(title)}</title>
	<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;
	return new Response(html, {
		status: options.status ?? 200,
		headers: htmlSecurityHeaders({ form: options.form, keepOpener: options.keepOpener }),
	});
}

export function messagePage(title: string, text: string, status = 200, options: { keepOpener?: boolean } = {}): Response {
	return page(title, `	<h1>${escapeHtml(title)}</h1>\n	<p class="soft">${escapeHtml(text)}</p>`, { status, ...options });
}

/** Allow could not be checked. The access screen is not used up: this posts the same answer again. */
export function tryAgainPage(answer: [string, string][]): Response {
	return page('Try again', `	<h1>Nothing was allowed yet</h1>
	<p class="soft">The server could not read the settings of your account. Wait a moment, then try again.</p>
	<form method="post" action="/mcp/consent">
${answer.map(([name, value]) => `		<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`).join('\n')}
		<div class="buttons"><button class="allow" type="submit">Try again</button></div>
	</form>`, { status: 503, form: true, keepOpener: true });
}

/**
 * Leave a form post for another address. This is a page and not a redirect,
 * because Chromium applies `form-action` to every redirect that follows a form
 * post, also to the ones that the client makes later. The address is never
 * shown as a link.
 */
export function leavePage(target: string, title: string, text: string): Response {
	return page(title, `	<h1>${escapeHtml(title)}</h1>\n	<p class="soft">${escapeHtml(text)}</p>`, {
		head: `<meta http-equiv="refresh" content="0;url=${escapeHtml(target)}">`,
		keepOpener: true,
	});
}

/** What a level means for one account: what is on, and sentences about what is off. */
export interface LevelText {
	on: string;
	off: string;
}

/** "email, contacts and calendars", or with commas inside the items: "draft emails and replies, and add events". */
function list(items: string[], and = ' and '): string {
	return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')}${and}${items[items.length - 1]}`;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** One sentence for each part that is off, for example "Drafts are". */
function offSentences(parts: string[]): string {
	return parts.filter(Boolean).map((part) => `${part} off for this account`).join('. ');
}

/**
 * The text of each row of the access screen. It names only what the account
 * config really allows, and must stay true for every approval mode.
 */
export function describeLevels(env: Env, userConfig: UserConfig): Record<AccessLevel, LevelText> {
	const can = (tool: string, args?: Record<string, unknown>) => isToolAllowed(userConfig, tool, args).allowed;

	// META is not a part here: its one tool reads no email, contacts or calendars. It gives the
	// functions, the sign-in address and the role, which the row says when nothing else is on.
	const readable: [string, boolean][] = [
		['email', can('get_email')],
		['contacts', can('list_contacts')],
		['calendars', can('list_calendars')],
	];
	const readOn = readable.filter(([, on]) => on).map(([name]) => name);
	const readOff = readable.filter(([, on]) => !on).map(([name]) => name);

	const drafts = can('create_draft');
	const replies = can('reply_to_email');
	const organize = can('move_email');
	const events = can('create_calendar_event');
	const writeOn = [
		drafts && replies ? 'draft emails and replies' : replies ? 'draft replies and forwards' : drafts ? 'draft new emails' : '',
		organize ? 'move, delete and organize your email' : '',
		events ? 'add events to your calendars' : '',
	].filter(Boolean);
	const writeOff = [
		!drafts && !replies ? 'Drafts are'
			: !drafts ? 'Creating new drafts and editing drafts is'
			: !replies ? 'Creating reply and forward drafts is' : '',
		organize ? '' : 'Moving, deleting and organizing email is',
		events ? '' : 'Adding calendar events is',
	];

	const sendNew = can('send_email');
	const sendReplies = can('reply_to_email', { sendImmediately: true });
	// An event with guests needs the right to send new email too.
	const invitations = events && sendNew
		? '. Invitations to guests of calendar events (with Write) go out without your approval'
		: '';
	const sendNewOff = events
		? 'Sending new emails and copies, and inviting guests to calendar events, is'
		: 'Sending new emails and copies is';

	// "Email is off" is true only when Write and Send have nothing for it either.
	// Not "reading" for email: Send can still load the review of an email that it sends.
	const emailUsed = readOff.includes('email') && (drafts || replies || organize || sendNew);
	const otherOff = emailUsed ? readOff.filter((name) => name !== 'email') : readOff;
	const onlyReadingOff = otherOff.includes('calendars') && events;
	return {
		read: {
			on: readOn.length ? `Search and read your ${list(readOn)}` : 'See which functions it may use, your sign-in address and your role',
			off: offSentences([
				emailUsed ? 'Searching and opening email is' : '',
				otherOff.length === 0 ? ''
					: onlyReadingOff ? `Reading ${list(otherOff)} is`
					: `${capitalize(list(otherOff))} ${otherOff.join() === 'email' ? 'is' : 'are'}`,
			]),
		},
		write: { on: capitalize(list(writeOn, ', and ')), off: offSentences(writeOff) },
		send: {
			on: describeEmailSending(env, sendNew, sendReplies) + invitations,
			off: offSentences([sendNew ? '' : sendNewOff, sendReplies ? '' : 'Sending replies and forwards is']),
		},
	};
}

function describeEmailSending(env: Env, sendNew: boolean, sendReplies: boolean): string {
	const all = sendNew && sendReplies;
	const emails = all ? 'emails' : sendNew ? 'new emails and copies' : 'replies and forwards';
	const send = `Send ${all ? 'email' : emails} on your behalf`;
	switch (getSendApprovalMode(env)) {
		case 'required': {
			const wait = `${capitalize(emails)} wait for your approval on a web page that we open for you`;
			// The review card needs both rights.
			return all && inlineReplyApprovalEnabled(env)
				? `${wait}, but the app itself can approve replies to people you have emailed before`
				: wait;
		}
		case 'client':
			return `${send}. This server does not ask you first: the app decides if it asks`;
		case 'off':
			return `${send}, without asking you first`;
	}
}

const LEVEL_NAMES: Record<AccessLevel, string> = { read: 'Read', write: 'Write', send: 'Send' };

function levelRow(level: AccessLevel, availability: LevelAvailability, text: LevelText): string {
	const none = availability === 'none';
	const about = none ? '' : text.on;
	const state = none ? ['Not available for this account'] : [level === 'read' ? 'Always on' : '', text.off].filter(Boolean);
	const attributes = level === 'read'
		? `disabled${none ? '' : ' checked'}`
		: `name="level" value="${level}"${none ? ' disabled' : ''}`;
	return `			<div class="level${none ? ' off' : ''}">
				<input type="checkbox" id="level-${level}" ${attributes} aria-describedby="about-${level}">
				<label for="level-${level}">${LEVEL_NAMES[level]}</label>
				<p id="about-${level}">${[about, state.length ? `<span class="state">${state.join('. ')}.</span>` : ''].filter(Boolean).join('. ')}</p>
			</div>`;
}

export function consentPage(options: {
	clientId: string;
	/** Already cleaned with cleanClientName. */
	clientName: string;
	/** Where the answer goes, as plain text. */
	destination: string;
	userLogin: string;
	token: string;
	levels: Record<AccessLevel, LevelAvailability>;
	texts: Record<AccessLevel, LevelText>;
}): Response {
	const hidden = `<input type="hidden" name="request" value="${escapeHtml(options.token)}">
		<input type="hidden" name="client" value="${escapeHtml(options.clientId)}">`;
	// Cancel comes first: Enter in a checkbox uses the first button of a form.
	return page(`${options.clientName} wants access`, `	<h1><bdi>${escapeHtml(options.clientName)}</bdi> wants to access your Fastmail account</h1>
	<dl class="who">
		<div><dt>Goes to</dt><dd>${escapeHtml(options.destination)}</dd></div>
		<div><dt>Signed in as</dt><dd>
			<bdi>${escapeHtml(options.userLogin)}</bdi>
			<form class="switch" method="post" action="/mcp/consent">
		${hidden}
				<button type="submit" name="decision" value="switch">Switch user</button>
			</form>
		</dd></div>
	</dl>
	<form method="post" action="/mcp/consent" autocomplete="off">
		${hidden}
		<fieldset>
			<legend>What it may do</legend>
${levelRow('read', options.levels.read, options.texts.read)}
${levelRow('write', options.levels.write, options.texts.write)}
${levelRow('send', options.levels.send, options.texts.send)}
		</fieldset>
		<p class="soft">It gets no other data from your account. If you connected this app before, that connection keeps its access until you remove it.</p>
		<div class="buttons">
			<button type="submit" name="decision" value="cancel">Cancel</button>
			<button class="allow" type="submit" name="decision" value="allow">Allow</button>
		</div>
	</form>`, { form: true, keepOpener: true });
}
