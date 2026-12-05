import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('openclaw/plugin-sdk/plugin-entry', () => ({ definePluginEntry: (entry: unknown) => entry }));
vi.mock('../openclaw-plugin/src/cli-runner', async (original) => ({
  ...await original<typeof import('../openclaw-plugin/src/cli-runner')>(),
  runTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'fake CLI' }] })),
}));
import { runTool } from '../openclaw-plugin/src/cli-runner';

// The Worker typecheck does not install the plugin's optional OpenClaw SDK.
// Load the entry at runtime, where the Vitest SDK alias is available.
const pluginPath = '../openclaw-plugin/index.ts';
const { default: plugin } = await import(pluginPath);

function register(disabledCategories: string[] = []) {
  const tools: any[] = [];
  let beforeToolCall: (event: any) => any;
  plugin.register!({
    pluginConfig: { autoDiscover: false, disabledCategories },
    registerTool: (tool: any) => tools.push(tool),
    on: (name: string, handler: any) => { if (name === 'before_tool_call') beforeToolCall = handler; },
  } as any);
  return { tools, approval: (toolName: string) => beforeToolCall({ toolName, params: {} })?.requireApproval };
}

describe('OpenClaw tool contracts and approval policy', () => {
  beforeEach(() => {
    vi.mocked(runTool).mockClear();
  });

  it('declares every registered tool exactly once', () => {
    const manifest = JSON.parse(readFileSync(new URL('../openclaw-plugin/openclaw.plugin.json', import.meta.url), 'utf8'));
    const names = register().tools.map(tool => tool.name).sort();
    expect([...manifest.contracts.tools].sort()).toEqual(names);
    expect(new Set(names).size).toBe(names.length);
  });

  it('requires warning approval for forward, with the same timeout policy as send and reply', () => {
    const { approval } = register();
    for (const name of ['fastmail_forward_email', 'fastmail_send_email', 'fastmail_reply_to_email']) {
      expect(approval(name), name).toMatchObject({ severity: 'warning', timeoutMs: 120_000, timeoutBehavior: 'deny' });
    }
    expect(runTool).not.toHaveBeenCalled();
  });

  it('gates every registered CLI operation that sends, deletes or moves mail', async () => {
    const { tools, approval } = register();
    const checked: string[] = [];
    for (const tool of tools) {
      vi.mocked(runTool).mockClear();
      await tool.execute('fake-call', {
        emailId: 'fake-email', emailIds: ['fake-email'], mailboxId: 'fake-mailbox',
        memoId: 'fake-memo', to: ['recipient@example.com'], body: 'fake body',
        subject: 'fake subject', sendImmediately: true,
      });
      const args = vi.mocked(runTool).mock.calls[0]?.[0] ?? [];
      if (args.some(arg => /^(send|reply|forward|delete|move)(-|$)/.test(arg))) {
        checked.push(tool.name);
        expect(approval(tool.name), tool.name).toMatchObject({ timeoutMs: 120_000, timeoutBehavior: 'deny' });
      }
    }
    expect(checked).toEqual(expect.arrayContaining(['fastmail_forward_email', 'fastmail_send_email', 'fastmail_reply_to_email', 'fastmail_delete', 'fastmail_move', 'fastmail_bulk_delete', 'fastmail_bulk_move', 'fastmail_delete_memo']));
  });

  it('hides forwarding when the REPLY category is disabled', () => {
    expect(register(['REPLY']).tools.map(tool => tool.name)).not.toContain('fastmail_forward_email');
  });
});
