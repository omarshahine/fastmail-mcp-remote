/** Shared helpers for the HTML pages this Worker serves. */

// Security headers for every HTML page this worker serves. These pages can
// carry a bearer token or authorization code, so:
//  - Referrer-Policy stops the URL leaking to any third party via Referer
//  - CSP denies by default; there is no connect/frame surface at all, so
//    even a hypothetical injection has no network path to exfiltrate the token
//  - scripts run only under a per-response nonce (no 'unsafe-inline'), and not
//    at all without one
//  - `keepOpener` lets a client that opened the sign-in in a popup keep its link to
//    that window. The sign-in routes cut it on every other page
//  - forms are off unless the page has one, and then post only to this site
export function htmlSecurityHeaders(options: { scriptNonce?: string; form?: boolean; keepOpener?: boolean } = {}): Record<string, string> {
	return {
		'Content-Type': 'text/html; charset=utf-8',
		'Cache-Control': 'no-store',
		'Referrer-Policy': 'no-referrer',
		'X-Content-Type-Options': 'nosniff',
		'X-Frame-Options': 'DENY',
		...(options.keepOpener && { 'Cross-Origin-Opener-Policy': 'unsafe-none' }),
		'Content-Security-Policy': [
			"default-src 'none'",
			"style-src 'unsafe-inline'",
			`script-src ${options.scriptNonce ? `'nonce-${options.scriptNonce}'` : "'none'"}`,
			"img-src 'self'",
			"base-uri 'none'",
			`form-action ${options.form ? "'self'" : "'none'"}`,
			"frame-ancestors 'none'",
		].join('; '),
	};
}

// Per-response CSP nonce.
export function generateNonce(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return btoa(String.fromCharCode(...bytes)).replace(/=+$/, '');
}

// Escape HTML special characters to prevent XSS
export function escapeHtml(str: string | null | undefined): string {
	if (!str) return '';
	return str
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}
