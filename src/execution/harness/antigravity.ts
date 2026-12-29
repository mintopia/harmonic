import type { HarnessAdapter } from './adapter.js';
import { antigravityTranscript, antigravityTurnErrorFinder, antigravityUsage } from './antigravity-log.js';

const LOGIN_HELP =
  'Antigravity is not logged in. Run `agy login` as the user Harmonic runs as, ' +
  'or set GEMINI_API_KEY in the environment of the Antigravity Harness settings (billed per token).';

export const antigravityAdapter: HarnessAdapter = {
  commandPrefix: '/',
  transcript: antigravityTranscript,
  // Undocumented; older versions honour only the exact value `true`.
  // `undefined` drops an inherited key, so only the operator's own setting moves a run to paid billing.
  spawnEnv: ({ harnessEnv }) => ({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true', GEMINI_API_KEY: harnessEnv?.GEMINI_API_KEY || undefined }),
  login: ({ GEMINI_API_KEY: key }) => ({
    apiKey: key ? { methodId: 'gemini-api-key', value: key } : undefined,
    help: LOGIN_HELP,
  }),
  turnErrorFinder: antigravityTurnErrorFinder,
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
  usage: antigravityUsage,
};
