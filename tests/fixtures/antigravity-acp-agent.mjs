// Replies as `agy acp` 1.6.5 does before and after login; a prompt then prints the key it was given.
import { createInterface } from 'node:readline';

const key = process.env.GEMINI_API_KEY;
let loggedIn = process.env.FAKE_GOOGLE_LOGIN === '1';
let method = loggedIn ? 'google' : 'none';
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const update = (sessionId, body) => send({ method: 'session/update', params: { sessionId, update: body } });
const say = (sessionId, text) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method: call, params } = JSON.parse(line);
  if (call === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: 'oauth-personal' }, { id: 'gemini-api-key' }] } });
  } else if (call === 'authenticate') {
    if (params.methodId !== 'gemini-api-key' || !key) {
      send({ id, error: { code: -32602, message: 'GEMINI_API_KEY is not set' } });
      return;
    }
    loggedIn = true;
    method = 'api-key';
    send({ id, result: {} });
  } else if (call === 'session/new' || call === 'session/load') {
    if (loggedIn) send({ id, result: { sessionId: params.sessionId ?? 's1' } });
    else send({ id, error: { code: -32000, message: 'Authentication required' } });
  } else if (call === 'session/prompt') {
    const { sessionId } = params;
    say(sessionId, `login=${method} keyInEnv=${key !== undefined}`);
    if (key) {
      say(sessionId, ` key ${key.slice(0, 5)}`);
      say(sessionId, key.slice(5, 9));
      say(sessionId, `${key.slice(9)} end`);
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: `echo ${key}`, kind: 'execute', status: 'completed', rawOutput: { env: [`GEMINI_API_KEY=${key}`] } });
      process.stderr.write(`using ${key}\n`);
    }
    if (process.env.FAKE_PROMPT_ERROR === '1') send({ id, error: { code: -32603, message: `request with ${key} failed` } });
    else send({ id, result: { stopReason: 'end_turn' } });
  } else if (id !== undefined) send({ id, result: {} });
});
