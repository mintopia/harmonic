import { useId } from 'react';
import { changeSetFiles, fileSelected, HOME_REPO_PATH, unchangedLabel, type ChangeSet } from '../../attempt-rail-model';
import { railSectionCount, railSectionHead } from '../../ui';

export interface ChangedFileRow {
  path: string;
  additions: number;
  deletions: number;
  status?: 'M' | 'A' | 'D';
}

const BADGE: Record<'M' | 'A' | 'D', string> = {
  M: 'bg-running-tint text-running',
  A: 'bg-merged-tint text-merged',
  D: 'bg-fail-tint text-fail',
};

/** A changed file's badge letter: its own status when known, else newly added
 * reads as 'A' (the diffstat model only tags 'M'). */
export function changedFileKind(file: ChangedFileRow): 'M' | 'A' | 'D' {
  return file.status ?? (file.deletions === 0 && file.additions > 0 ? 'A' : 'M');
}

function FileRow({ file, repo, selected, onSelect }: { file: ChangedFileRow; repo: string; selected: boolean; onSelect: (path: string, repo: string) => void }) {
  const kind = changedFileKind(file);
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={() => onSelect(file.path, repo)}
      className={`flex items-center gap-2.5 rounded-sm px-[9px] py-2 text-left text-small transition-colors ${
        selected ? 'bg-accent-tint' : 'hover:bg-raised'
      }`}
    >
      <span className={`grid size-[16px] shrink-0 place-items-center rounded-[4px] font-data text-[10px] font-bold ${BADGE[kind]}`}>
        {kind}
      </span>
      <span className={`min-w-0 flex-1 truncate font-data text-[12px] ${selected ? 'text-accent' : 'text-ink'}`}>{file.path}</span>
      <span className="shrink-0 font-data text-[11px] tabular-nums">
        {file.additions > 0 && <span className="text-merged">+{file.additions}</span>}
        {file.deletions > 0 && <span className="ml-1 text-fail">−{file.deletions}</span>}
      </span>
    </button>
  );
}

function RepoGroup({
  group,
  selection,
  onSelectFile,
}: {
  group: Extract<ChangeSet<ChangedFileRow>, { kind: 'grouped' }>['groups'][number];
  selection: { path: string; repo?: string } | null;
  onSelectFile: (path: string, repo: string) => void;
}) {
  const labelId = useId();
  return (
    <div role="group" aria-labelledby={labelId} className="mt-2 flex flex-col first:mt-0">
      <div className="flex min-w-0 items-baseline gap-2 px-[9px] py-1 text-[11px] text-faint">
        <span id={labelId} className="min-w-0 flex-1 truncate font-data font-semibold text-muted" title={group.name}>
          {group.name}
        </span>
        {group.baseBranch && <span className="max-w-[45%] shrink-0 truncate font-data" title={group.baseBranch}>base {group.baseBranch}</span>}
        <span className={`${railSectionCount} shrink-0`}>{group.files.length}</span>
      </div>
      {group.unreadable ? (
        <p className="px-[9px] text-small text-muted">Changes couldn&apos;t be read.</p>
      ) : (
        group.files.map((file) => (
          <FileRow key={file.path} file={file} repo={group.repo} selected={fileSelected(selection, group.repo, file.path)} onSelect={onSelectFile} />
        ))
      )}
    </div>
  );
}

export function ChangedFilesNav({
  changes,
  selectedFile,
  selectedRepo,
  onSelectFile,
  onSelectChanges,
  emptyCopy,
  className = '',
}: {
  changes: ChangeSet<ChangedFileRow>;
  selectedFile?: string | null;
  selectedRepo?: string;
  onSelectFile: (path: string, repo: string) => void;
  onSelectChanges: () => void;
  emptyCopy: string;
  className?: string;
}) {
  const count = changeSetFiles(changes).length;
  const selection = selectedFile ? { path: selectedFile, repo: selectedRepo } : null;
  const empty = changes.kind === 'single' ? count === 0 : changes.groups.length === 0;
  return (
    <>
      <button type="button" onClick={onSelectChanges} className={`${railSectionHead} ${className} hover:text-ink`}>
        Changed files{count > 0 && <span className={railSectionCount}>{count}</span>}
      </button>
      {empty ? (
        <p className="text-small text-muted">{emptyCopy}</p>
      ) : (
        <div className="mt-0.5 flex flex-col">
          {changes.kind === 'single'
            ? changes.files.map((file) => (
                <FileRow key={file.path} file={file} repo={HOME_REPO_PATH} selected={fileSelected(selection, HOME_REPO_PATH, file.path)} onSelect={onSelectFile} />
              ))
            : changes.groups.map((group) => <RepoGroup key={group.repo} group={group} selection={selection} onSelectFile={onSelectFile} />)}
        </div>
      )}
      {changes.kind === 'grouped' && changes.unchanged > 0 && <p className="mt-2 px-[9px] text-small text-faint">{unchangedLabel(changes.unchanged)}</p>}
    </>
  );
}
