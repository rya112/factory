// Minimal fake of the Anthropic Messages API, used so contract tests can drive the Claude Agent
// SDK deterministically, offline and at zero cost (moved from the permission spike).
//
// A test gives a "script": the ordered tool calls the fake model will make. For each request of
// the main agent loop the server counts how many scripted tool results are already in the
// conversation and answers with the next scripted call. Once the script is done it answers like a
// model under `outputFormat`: a StructuredOutput call with the scripted final output (or plain
// text when the session offers no StructuredOutput tool). Requests that do not belong to the main
// loop (side requests the CLI may make, e.g. titles) get a plain text answer.
//
// Every request is recorded so tests can inspect what went back to the "model".

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Parsed JSON of unknown shape (request bodies, SDK messages): test-only, read defensively. */
// biome-ignore lint/suspicious/noExplicitAny: arbitrary JSON from the SDK, inspected field by field in tests.
export type Loose = any;

export const SCENARIO_MARKER = 'FACTORY-CONTRACT-SCENARIO';

export interface ScriptedCall {
  name: string;
  input: Record<string, unknown>;
}

export interface RecordedRequest {
  method: string;
  url: string;
  body: Loose;
}

export interface FakeApi {
  url: string;
  requests: RecordedRequest[];
  /** Calls the fake model makes, then the final structured output (default: {}). */
  setScript(calls: ScriptedCall[], finalOutput?: unknown): void;
  /** tool_result blocks the client sent back for scripted calls, keyed by call index. */
  toolResults(): Map<number, { content: string; isError: boolean }>;
  close(): Promise<void>;
}

const MODEL = 'claude-haiku-5-5';

function toolUseId(index: number): string {
  return `toolu_fake_${String(index).padStart(3, '0')}`;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b: Loose) => (b?.type === 'text' ? b.text : typeof b?.content !== 'undefined' ? textOf(b.content) : '')).join('\n');
  }
  return '';
}

function isMainLoop(body: Loose): boolean {
  const first = body?.messages?.[0];
  return first ? textOf(first.content).includes(SCENARIO_MARKER) : false;
}

function offersStructuredOutput(body: Loose): boolean {
  return Array.isArray(body?.tools) && body.tools.some((t: Loose) => t?.name === 'StructuredOutput');
}

function collectToolResults(body: Loose): Map<number, { content: string; isError: boolean }> {
  const out = new Map<number, { content: string; isError: boolean }>();
  for (const msg of body?.messages ?? []) {
    if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block?.type !== 'tool_result') continue;
      const m = /^toolu_fake_(\d+)$/.exec(block.tool_use_id ?? '');
      if (m) out.set(Number(m[1]), { content: textOf(block.content), isError: block.is_error === true });
    }
  }
  return out;
}

type Block = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown };

function sse(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function respond(res: ServerResponse, stream: boolean, block: Block): void {
  const id = `msg_fake_${Date.now()}`;
  const stopReason = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
  const usage = { input_tokens: 10, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id,
        type: 'message',
        role: 'assistant',
        model: MODEL,
        content: [block],
        stop_reason: stopReason,
        stop_sequence: null,
        usage,
      }),
    );
    return;
  }

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  sse(res, 'message_start', {
    type: 'message_start',
    message: { id, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage },
  });
  if (block.type === 'tool_use') {
    sse(res, 'content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
    });
    sse(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
    });
  } else {
    sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: block.text } });
  }
  sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  sse(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 10 },
  });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

async function readBody(req: IncomingMessage): Promise<Loose> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return raw;
  }
}

export async function startFakeApi(): Promise<FakeApi> {
  let script: ScriptedCall[] = [];
  let finalOutput: unknown = {};
  let lastMainBody: Loose;
  const requests: RecordedRequest[] = [];

  const server: Server = createServer(async (req, res) => {
    const body = await readBody(req);
    requests.push({ method: req.method ?? '', url: req.url ?? '', body });
    const path = (req.url ?? '').split('?')[0];

    if (req.method === 'POST' && path === '/v1/messages') {
      const stream = body?.stream === true;
      if (!isMainLoop(body)) {
        respond(res, stream, { type: 'text', text: 'ok' });
        return;
      }
      lastMainBody = body;
      const done = collectToolResults(body).size;
      const next = script[done];
      if (next) {
        respond(res, stream, { type: 'tool_use', id: toolUseId(done), name: next.name, input: next.input });
      } else if (offersStructuredOutput(body)) {
        respond(res, stream, { type: 'tool_use', id: toolUseId(done), name: 'StructuredOutput', input: finalOutput });
      } else {
        respond(res, stream, { type: 'text', text: 'Scenario finished.' });
      }
      return;
    }
    if (req.method === 'POST' && path === '/v1/messages/count_tokens') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: 10 }));
      return;
    }
    // Anything else is unexpected: answer 404 but keep the record for diagnosis.
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'fake api: not implemented' } }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setScript(calls, output = {}) {
      script = calls;
      finalOutput = output;
      lastMainBody = undefined;
      requests.length = 0;
    },
    toolResults() {
      return collectToolResults(lastMainBody);
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
