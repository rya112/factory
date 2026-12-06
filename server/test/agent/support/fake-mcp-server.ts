// Minimal MCP server over stdio (newline-delimited JSON-RPC), written by hand to avoid a
// dependency. It exposes tools named like the GitHub MCP server's read and write tools and
// appends every tools/call to the file in FAKE_MCP_LOG, so tests can prove a call never ran.
//
// Run as: node fake-mcp-server.ts   (registered in mcpServers under the key `github`)

import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Loose } from './fake-anthropic-api.ts';

const LOG = process.env.FAKE_MCP_LOG ?? '';

const TOOL_NAMES = [
  // read
  'get_issue',
  'get_pull_request',
  'search_code',
  // write
  'create_pull_request',
  'merge_pull_request',
  'add_issue_comment',
  'update_issue',
  'push_files',
  'create_or_update_file',
  'delete_file',
];

const tools = TOOL_NAMES.map((name) => ({
  name,
  description: `Fake GitHub tool ${name} (contract tests).`,
  inputSchema: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' } }, additionalProperties: true },
}));

function send(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg: Loose;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return; // notification

  switch (msg.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-github', version: '0.0.0' },
        },
      });
      return;
    case 'tools/list':
      send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
      return;
    case 'tools/call':
      if (LOG) appendFileSync(LOG, `${JSON.stringify({ tool: msg.params?.name, args: msg.params?.arguments })}\n`);
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `fake ${msg.params?.name} executed` }] } });
      return;
    case 'ping':
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    default:
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
  }
});
