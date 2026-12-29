// Replays turns recorded from `agy acp` 1.6.5: each message carries `step-N`, and only real replies reach the transcript as step N.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const { FAKE_BRAIN: brain, FAKE_TURN } = process.env;
appendFileSync(join(brain, 'spawns'), '.');
const spawns = readFileSync(join(brain, 'spawns')).length;
const scripted = FAKE_TURN.split(',');
const turn = scripted[Math.min(spawns, scripted.length) - 1];
const ERROR = '⚠ agent executor error: generating and executing: Error 400, Message: API key not valid.';
const USAGE = { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 110 };

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
let sessionId;
let step = 0;
const update = (body) => send({ method: 'session/update', params: { sessionId, update: body } });
const say = (text, at) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId: `step-${at}` });
const log = (row) => {
  const file = join(brain, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ status: 'DONE', created_at: '2026-12-29T22:40:29Z', ...row })}\n`);
};
const logReply = (content, at) => log({ step_index: at, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, content });
const reply = (chunks) => {
  const at = step++;
  for (const chunk of chunks) say(chunk, at);
  logReply(chunks.join(''), at);
};
const fail = () => say(`\n${ERROR}\n`, step++);

const turns = {
  error: fail,
  'work-then-error': () => {
    reply(['{"verdict":"pass",', '"summary":"looks good"}']);
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'run_command', kind: 'execute', status: 'completed' });
    step++;
    fail();
  },
  'quote-then-error': () => {
    reply([ERROR]);
    fail();
  },
  'held-error': async () => {
    appendFileSync(join(brain, 'holding'), '');
    while (!existsSync(join(brain, 'release'))) await new Promise((done) => setTimeout(done, 20));
    fail();
  },
  'ends-like-key': () => {
    reply(['OPTION A']);
    fail();
  },
  quote: () => reply([ERROR.slice(0, 20), `${ERROR.slice(20)} That is what it said.`]),
  'late-quote': () => {
    const at = step++;
    say(ERROR, at);
    setTimeout(() => logReply(ERROR, at), 300);
  },
  'mentions-error': () => reply([`The log says: ${ERROR}`]),
};

createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (method === 'session/new' || method === 'session/load') {
    sessionId = params.sessionId ?? `s${spawns}`;
    send({ id, result: { sessionId } });
  } else if (method === 'session/prompt') {
    if (turn !== 'unreadable-log') log({ step_index: step++, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'prompt' });
    await turns[turn === 'unreadable-log' ? 'error' : turn]();
    send({ id, result: { stopReason: 'end_turn', ...(turn === 'work-then-error' ? { usage: USAGE } : {}) } });
  } else if (id !== undefined) send({ id, result: {} });
});
