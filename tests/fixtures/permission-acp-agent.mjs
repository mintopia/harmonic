import { createInterface } from 'node:readline';

const kind = process.argv[2];
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const options = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
];
let promptId;

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (message.method === 'session/new') send({ id: message.id, result: { sessionId: 's1' } });
  else if (message.method === 'session/prompt') {
    promptId = message.id;
    const params = kind === 'malformed' ? { sessionId: 's1' } : { sessionId: 's1', toolCall: { toolCallId: 't1', title: 'tool', kind }, options };
    send({ id: 'permission', method: 'session/request_permission', params });
  } else if (message.id === 'permission') {
    send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(message.result) } } } });
    send({ id: promptId, result: { stopReason: 'end_turn' } });
  } else if (message.id !== undefined) send({ id: message.id, result: {} });
});
