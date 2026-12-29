// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FilesPage } from '../web/src/components/FilesPage.js';
import { makeWorkspace } from './component-smoke-harness.js';

const { workspaceFile, workspaceFiles, gitStatus, stageGitPaths, unstageGitPaths, discardGitPaths, commitGitChanges, gitFileDiff, wsListeners } = vi.hoisted(() => ({
  gitFileDiff: vi.fn().mockResolvedValue({ file: null }),
  stageGitPaths: vi.fn().mockResolvedValue({ ok: true }),
  unstageGitPaths: vi.fn().mockResolvedValue({ ok: true }),
  discardGitPaths: vi.fn().mockResolvedValue({ ok: true }),
  commitGitChanges: vi.fn().mockResolvedValue({ ok: true }),
  wsListeners: new Set<(message: unknown) => void>(),
  workspaceFile: vi.fn(),
  workspaceFiles: vi.fn().mockResolvedValue({ path: '', entries: [], total: 0, limit: 100, offset: 0 }),
  gitStatus: vi.fn().mockResolvedValue({ entries: [], repos: [{ state: 'read', path: '', branch: 'main' }] }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('../web/src/api.js', () => ({
  api: {
    workspaceFiles,
    gitStatus,
    stageGitPaths,
    unstageGitPaths,
    discardGitPaths,
    commitGitChanges,
    gitFileDiff,
    workspaceFile,
    workspaceRawUrl: (workspaceId: number, path: string) => `/api/fs/raw?workspaceId=${workspaceId}&path=${encodeURIComponent(path)}`,
  },
}));

vi.mock('../web/src/ws.js', () => ({
  subscribe: (listener: (message: unknown) => void) => { wsListeners.add(listener); return () => { wsListeners.delete(listener); }; },
  subscribeFiles: () => () => {},
}));

vi.mock('../web/src/components/CodeViewer.js', () => ({ CodeViewer: () => createElement('div', { 'aria-label': 'Code editor' }) }));
vi.mock('../web/src/components/Markdown.js', () => ({ Markdown: ({ source }: { source: string }) => createElement('div', { 'data-testid': 'markdown-preview' }, source) }));

describe('FilesPage previews (issue #588)', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  const workspace = makeWorkspace();

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;
    vi.clearAllMocks();
  });

  async function render(path: string | null) {
    host ??= document.body.appendChild(document.createElement('div'));
    root ??= createRoot(host);
    await act(async () => {
      root?.render(createElement(FilesPage, { workspace, selectedPath: path, onSelectFile: () => {}, onWorkspaceSaved: () => {} }));
      await Promise.resolve();
    });
  }

  it('opens media in tabs and offers downloads for binary and oversized files', async () => {
    workspaceFile.mockImplementation((_workspaceId: number, path: string) => Promise.resolve({
      image: { text: null, mime: 'image/png', size: 4, isBinary: true, isTooLarge: false },
      audio: { text: null, mime: 'audio/mpeg', size: 3, isBinary: true, isTooLarge: false },
      binary: { text: null, mime: 'application/octet-stream', size: 1, isBinary: true, isTooLarge: false },
      large: { text: null, mime: 'text/plain', size: 2_097_153, isBinary: false, isTooLarge: true },
    }[path]));

    await render('image');
    expect(host?.querySelector('img')?.getAttribute('src')).toContain('path=image');
    await render('audio');
    expect(host?.querySelector('audio')?.getAttribute('src')).toContain('path=audio');
    await render('binary');
    expect(host?.querySelector('a')?.hasAttribute('download')).toBe(true);
    await render('large');
    expect(host?.textContent).toContain('too large to edit');
    expect(Array.from(host?.querySelectorAll('button') ?? []).map((button) => button.textContent)).toEqual(expect.arrayContaining(['image', 'audio', 'binary', 'large']));
  });

  it('renders Markdown preview instead of an editable code view', async () => {
    workspaceFile.mockResolvedValue({ text: '# Notes', mime: 'text/markdown', size: 7, isBinary: false, isTooLarge: false });
    await render('notes.markdown');
    const preview = host?.querySelector('[aria-label="Preview"]');
    await act(async () => preview?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(host?.querySelector('[data-testid="markdown-preview"]')?.textContent).toBe('# Notes');
    expect(host?.querySelector('[aria-label="Code editor"]')).toBeNull();
  });

  it('shows files in the tree and swaps the sidebar to Source Control', async () => {
    workspaceFiles.mockResolvedValue({ path: '', entries: [
      { name: 'src', path: 'src', type: 'directory', size: 0, excluded: false },
      { name: 'README.md', path: 'README.md', type: 'file', size: 12, excluded: false },
    ], total: 2, limit: 100, offset: 0 });
    gitStatus.mockResolvedValue({ entries: [{ repo: '', path: 'README.md', indexStatus: '.', worktreeStatus: 'M' }], repos: [{ state: 'read', path: '', branch: 'main' }] });

    host ??= document.body.appendChild(document.createElement('div'));
    root ??= createRoot(host);
    await act(async () => {
      root?.render(createElement(FilesPage, { workspace, selectedPath: null, onSelectFile: () => {}, onWorkspaceSaved: () => {} }));
      await Promise.resolve();
    });

    const treeNodes = Array.from(host.querySelectorAll('[role="treeitem"]'));
    const treeItems = treeNodes.map((node) => node.textContent);
    expect(treeItems).toEqual(expect.arrayContaining([expect.stringContaining('README.md'), expect.stringContaining('src')]));
    // Roving tabindex: exactly one tree item is tabbable, the rest are -1 (WAI-ARIA tree).
    expect(treeNodes.filter((node) => node.getAttribute('tabindex') === '0')).toHaveLength(1);
    expect(treeNodes.every((node) => node.hasAttribute('data-treepath'))).toBe(true);
    expect(host.querySelector('#commit-message')).toBeNull();

    const scmButton = host.querySelector('[aria-label="Source control"]');
    await act(async () => scmButton?.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    expect(host.querySelector('#commit-message')).not.toBeNull();
    expect(host.querySelector('[role="treeitem"]')).toBeNull();
  });

  it('shows a distinct error state instead of a clean tree when gitStatus fails to load', async () => {
    workspaceFiles.mockResolvedValue({ path: '', entries: [], total: 0, limit: 100, offset: 0 });
    gitStatus.mockRejectedValue(new Error('workspace unreachable'));

    host ??= document.body.appendChild(document.createElement('div'));
    root ??= createRoot(host);
    await act(async () => {
      root?.render(createElement(FilesPage, { workspace, selectedPath: null, onSelectFile: () => {}, onWorkspaceSaved: () => {} }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const scmButton = host.querySelector('[aria-label="Source control"]');
    await act(async () => scmButton?.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    expect(host.querySelector('[role="alert"]')?.textContent).toContain('workspace unreachable');
    expect(host.textContent).not.toContain('The working tree is clean.');
  });

  it('announces the current explorer width after keyboard resizing', async () => {
    await render(null);
    const separator = host!.querySelector<HTMLElement>('[role="separator"]')!;
    expect(separator.getAttribute('aria-valuemin')).toBe('200');
    expect(separator.getAttribute('aria-valuemax')).toBe('560');
    expect(separator.getAttribute('aria-valuenow')).toBe('288');
    await act(async () => { separator.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
    expect(separator.getAttribute('aria-valuenow')).toBe('304');
  });
});

describe('FilesPage Source Control in Child Repos (issue #1060)', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  const workspace = makeWorkspace();
  const entry = (repo: string, path: string, indexStatus: 'M' | '.', worktreeStatus: 'M' | '.') => ({ repo, path, indexStatus, worktreeStatus });
  const homeAndChild = {
    entries: [
      entry('', 'README.md', '.', 'M'),
      entry('services/api', 'services/api/a.ts', 'M', '.'),
      entry('services/api', 'services/api/b.ts', '.', 'M'),
    ],
    repos: [{ state: 'read', path: '', branch: 'main' }, { state: 'read', path: 'services/api', branch: 'feature/very-long-branch-name' }],
  };

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;
    vi.clearAllMocks();
  });

  async function openSourceControl(snapshot: unknown) {
    gitStatus.mockResolvedValue(snapshot);
    host ??= document.body.appendChild(document.createElement('div'));
    root ??= createRoot(host);
    await act(async () => {
      root?.render(createElement(FilesPage, { workspace, selectedPath: null, onSelectFile: () => {}, onWorkspaceSaved: () => {} }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => host?.querySelector('[aria-label="Source control"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  }

  const picker = () => host?.querySelector<HTMLSelectElement>('select#git-repo') ?? null;
  const button = (label: string) => host?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? null;

  async function choose(value: string) {
    await act(async () => {
      const select = picker()!;
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  it('shows no picker with only the Home Repo', async () => {
    await openSourceControl({ entries: [entry('', 'README.md', '.', 'M')], repos: [{ state: 'read', path: '', branch: 'main' }] });
    expect(picker()).toBeNull();
    expect(host?.textContent).toContain('README.md');
  });

  it('lists each repo with its change count, and filters lists to the chosen repo with its branch', async () => {
    await openSourceControl(homeAndChild);
    const options = Array.from(picker()!.options).map((option) => option.textContent);
    expect(options).toEqual([expect.stringMatching(/Home Repo.*1/), expect.stringMatching(/services\/api.*2/)]);
    expect(host?.textContent).toContain('main');
    expect(host?.textContent).toContain('README.md');
    expect(host?.textContent).not.toContain('a.ts');

    await choose('services/api');
    expect(host?.textContent).toContain('feature/very-long-branch-name');
    expect(host?.textContent).toContain('a.ts');
    expect(host?.textContent).not.toContain('README.md');
  });

  it('words a detached HEAD', async () => {
    await openSourceControl({ ...homeAndChild, repos: [{ state: 'read', path: '', branch: null }, homeAndChild.repos[1]] });
    expect(host?.textContent).toContain('Detached HEAD');
  });

  it('shows why a repo cannot be read instead of calling it clean, and keeps the others usable', async () => {
    await openSourceControl({ entries: [entry('', 'README.md', '.', 'M')], repos: [homeAndChild.repos[0], { state: 'failed', path: 'services/api', error: 'index file corrupt' }] });
    expect(host?.textContent).toContain('README.md');
    expect(host?.querySelector('[role="alert"]')).toBeNull();

    await choose('services/api');
    expect(host?.querySelector('[role="alert"]')?.textContent).toContain('index file corrupt');
    expect(host?.textContent).not.toContain('working tree is clean');
    expect(host?.textContent).not.toContain('No changes');
    expect(host?.textContent).not.toContain('Detached HEAD');
  });

  it('commits to the chosen repo and keeps drafts per repo', async () => {
    await openSourceControl(homeAndChild);
    await choose('services/api');
    const message = () => host!.querySelector<HTMLTextAreaElement>('#commit-message')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(message(), 'api fix');
      message().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await choose('');
    expect(message().value).toBe('');
    await choose('services/api');
    expect(message().value).toBe('api fix');
    await act(async () => { host!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(commitGitChanges).toHaveBeenCalledWith(workspace.id, 'api fix', 'services/api');
  });

  it('refreshes an open diff after a git action changes the file', async () => {
    gitFileDiff.mockResolvedValueOnce({ file: { path: 'services/api/b.ts', status: 'M', additions: 1, deletions: 0, lines: [{ kind: 'add', oldLn: null, newLn: 2, text: 'committed line' }] } });
    await openSourceControl(homeAndChild);
    await choose('services/api');
    const row = Array.from(host!.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('b.ts'))!;
    await act(async () => row.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(host?.textContent).toContain('committed line');

    await act(async () => button('Stage all')!.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    expect(host?.textContent).not.toContain('committed line');
    expect(host?.textContent).toContain('No textual changes to show for this file.');
  });

  it('stages all only in the chosen repo', async () => {
    await openSourceControl(homeAndChild);
    await choose('services/api');
    await act(async () => button('Stage all')!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(stageGitPaths).toHaveBeenCalledWith(workspace.id, ['services/api/b.ts']);
  });

  it('falls back to the Home Repo when a live update removes the chosen repo', async () => {
    await openSourceControl(homeAndChild);
    await choose('services/api');
    expect(host?.textContent).toContain('a.ts');
    await act(async () => {
      for (const listener of wsListeners) listener({ type: 'git_status', workspaceId: workspace.id, entries: [entry('', 'README.md', '.', 'M')], repos: [{ state: 'read', path: '', branch: 'main' }] });
    });
    expect(picker()).toBeNull();
    expect(host?.textContent).toContain('README.md');
    expect(host?.textContent).not.toContain('a.ts');
  });
});
