import { CoreV1Api, KubeConfig } from '@kubernetes/client-node';

/** Each kind test file boots its own server, so Task ids repeat across files and pod label selectors only stay unique per namespace. */
export async function ensureNamespace(kubeconfigPath: string, name: string): Promise<CoreV1Api> {
  const config = new KubeConfig();
  config.loadFromFile(kubeconfigPath);
  const core = config.makeApiClient(CoreV1Api);
  const existing = (await core.listNamespace()).items.some((namespace) => namespace.metadata?.name === name);
  if (!existing) await core.createNamespace({ body: { metadata: { name } } });
  return core;
}
