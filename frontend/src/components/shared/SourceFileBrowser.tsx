import { Component, createSignal, onCleanup } from "solid-js";
import { FileBrowser } from "./FileBrowser";
import { TarTextViewer } from "./TarTextViewer";
import { CopyMoveModal, type CopyMoveRequest, type CopyMoveResult } from "./CopyMoveModal";
import { createDownloadTask } from "../../api/download";
import { confirmOpenText } from "../../api/textFile";
import { fileSource, type FileSourceRef } from "../../api/fileSources";
import { hasRole } from "../../stores/auth";

// FileBrowser fully wired from a (kind, id) file source: download, open-file
// in the tar viewer, copy / move to any source, and (with `writable`)
// operator file actions + editing. The one place every 文件 browser — list
// modals, detail tabs, compose/config pages, the standalone window — gets its
// file behaviour from, so an action added here reaches all of them.
// `download` is owned by the caller so a transfer outlives the modal.
export const SourceFileBrowser: Component<{
  src: FileSourceRef;
  download: ReturnType<typeof createDownloadTask>;
  writable?: boolean;
  initialPath?: string;
  onPathChange?: (path: string) => void;
  initialDiff?: boolean;
  onDiffChange?: (on: boolean) => void;
  noPopout?: boolean; // already inside the standalone window
  stopped?: boolean; // container not running: writes only inside its mounts
  // Pages with their own editor (compose/config) open files themselves and
  // follow a file that was deleted or renamed/moved away under it.
  onOpenFile?: (path: string) => void;
  onDeleted?: (path: string) => void;
  onRenamed?: (from: string, to: string) => void;
}> = (props) => {
  const src = () => fileSource(props.src.kind, props.src.id, { stopped: props.stopped });
  const op = () => !!props.writable && hasRole("operator");
  const [viewPath, setViewPath] = createSignal<string | null>(null);
  const viewUrl = () => { const p = viewPath(); return p ? src().downloadUrl(p) : null; };

  const remove = async (p: string) => { await src().remove!(p); props.onDeleted?.(p); };
  const rename = async (from: string, to: string) => { await src().rename!(from, to); props.onRenamed?.(from, to); };

  // Copy/move: the modal asks where, the returned promise settles when the
  // task ends (or at once when cancelled) so the listing refreshes after.
  const [copyReq, setCopyReq] = createSignal<CopyMoveRequest | null>(null);
  let settle: ((run?: Promise<CopyMoveResult>) => void) | undefined;
  const ask = (path: string, move: boolean) => new Promise<void>((resolve) => {
    settle?.();
    setCopyReq({ src: props.src, path, move });
    settle = (run) => {
      settle = undefined;
      if (!run) return resolve();
      void run.then(({ task, dst, dir }) => {
        if (move && task.status === "done") {
          // Within the same source it was a rename; else the source is gone.
          if (dst.kind === props.src.kind && dst.id === props.src.id) props.onRenamed?.(path, `${dir.replace(/\/$/, "")}/${path.slice(path.lastIndexOf("/") + 1)}`);
          else props.onDeleted?.(path);
        }
      }).finally(resolve);
    };
  });

  onCleanup(() => settle?.()); // unmounted with the modal open: let the row's await end

  return (
    <>
      <FileBrowser
        instanceKey={`${props.src.kind}:${props.src.id}`}
        initialPath={props.initialPath}
        onPathChange={props.onPathChange}
        initialDiff={props.initialDiff}
        onDiffChange={props.onDiffChange}
        listPath={(sub) => src().listPath(sub)}
        listDiff={src().listDiff}
        listMarks={src().listMarks}
        onDownload={(sub, n) => props.download.start(src().downloadUrl(sub), `${n}.tar`)}
        onOpenFile={props.onOpenFile ?? (async (p) => { if (await confirmOpenText(p)) setViewPath(p); })}
        onUpload={op() ? src().upload : undefined}
        onCreate={op() ? src().create : undefined}
        onDelete={op() && src().remove ? remove : undefined}
        onRename={op() && src().rename ? rename : undefined}
        onChmod={op() ? src().chmod : undefined}
        // Copying writes only the target: any operator, read-only sources too.
        onCopy={hasRole("operator") ? (p) => ask(p, false) : undefined}
        onMove={op() && src().remove ? (p) => ask(p, true) : undefined}
        mountsOnly={src().mountsOnly}
        popout={props.noPopout ? undefined : props.src}
      />
      <CopyMoveModal req={copyReq()} onClose={(run) => { setCopyReq(null); settle?.(run); }} />
      <TarTextViewer url={viewUrl()} path={viewPath() ?? ""} onClose={() => setViewPath(null)} onSave={op() ? src().saveText : undefined} />
    </>
  );
};
