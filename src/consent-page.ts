/** HTML of the access screen and the short pages around it. No scripts. */

import type { AccessLevel, LevelAvailability } from './access-levels';
import { escapeHtml, htmlSecurityHeaders } from './html';
import { inlineReplyApprovalEnabled } from './inline-approval';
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

/** What Send means on this server. It must stay true for every approval mode. */
export function describeSending(env: Env): string {
	return `${describeEmailSending(env)}. Invitations to guests of calendar events (with Write) go out without your approval`;
}

function describeEmailSending(env: Env): string {
	switch (getSendApprovalMode(env)) {
		case 'required':
			return inlineReplyApprovalEnabled(env)
				? 'Emails wait for your approval on a web page that we open for you, but the app itself can approve replies to people you have emailed before'
				: 'Emails wait for your approval on a web page that we open for you';
		case 'client':
			return 'Send email on your behalf. This server does not ask you first: the app decides if it asks';
		case 'off':
			return 'Send email on your behalf, without asking you first';
	}
}

const LEVEL_TEXT: Record<'read' | 'write', { name: string; text: string }> = {
	read: { name: 'Read', text: 'Search and read your email, contacts and calendars' },
	write: {
		name: 'Write',
		text: 'Draft replies, move, delete and organize your email, and add events to your calendars',
	},
};

function levelRow(level: AccessLevel, availability: LevelAvailability, sendText: string): string {
	const { name, text } = level === 'send' ? { name: 'Send', text: sendText } : LEVEL_TEXT[level];
	const none = availability === 'none';
	const state = none
		? 'Not available for this account'
		: [level === 'read' ? 'Always on' : '', availability === 'partial' ? 'Partly turned off for this account' : '']
			.filter(Boolean).join('. ');
	const attributes = level === 'read'
		? `disabled${none ? '' : ' checked'}`
		: `name="level" value="${level}"${none ? ' disabled' : ''}`;
	return `			<div class="level${none ? ' off' : ''}">
				<input type="checkbox" id="level-${level}" ${attributes} aria-describedby="about-${level}">
				<label for="level-${level}">${name}</label>
				<p id="about-${level}">${text}${state ? `. <span class="state">${state}.</span>` : ''}</p>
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
	/** From describeSending. */
	sendText: string;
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
${levelRow('read', options.levels.read, options.sendText)}
${levelRow('write', options.levels.write, options.sendText)}
${levelRow('send', options.levels.send, options.sendText)}
		</fieldset>
		<p class="soft">It gets no other data from your account. If you connected this app before, that connection keeps its access until you remove it.</p>
		<div class="buttons">
			<button type="submit" name="decision" value="cancel">Cancel</button>
			<button class="allow" type="submit" name="decision" value="allow">Allow</button>
		</div>
	</form>`, { form: true, keepOpener: true });
}
