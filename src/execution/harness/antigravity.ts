import type { HarnessAdapter } from './adapter.js';

export const antigravityAdapter: HarnessAdapter = {
  commandPrefix: '/',
  transcript: null,
  // Undocumented; older versions honour only the exact value `true`.
  spawnEnv: () => ({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }),
  spawnArgs: ({ unattended }) => (unattended ? ['--dangerously-skip-permissions'] : []),
  sessionModelId: (model) => model,
  mcpServers: ({ url, token }) => [
    {
      name: 'harmonic',
      type: 'http',
      url,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    },
  ],
  unattendedPermissionMode: () => undefined,
  requiresUnattendedPermissionMode: false,
  usage: null,
};
