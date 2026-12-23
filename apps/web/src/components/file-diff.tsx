import {
  fileDiffCounts,
  fileDiffNote,
  fileDiffPreviewLines,
  foundFileFolder,
  foundFileName,
  type FileDiff,
} from "@opensteer/client/host";
import { fileIcon } from "@opensteer/client/references";
import { useState } from "react";
import { Icon } from "./icon.js";
import { referenceGlyphs } from "./references/reference-glyphs.js";
import "../styles/file-diff.css";

/** What a step changed in one file: its name, its counts, and the lines taken out and put in. */
export function FileDiffView({ file }: { readonly file: FileDiff }) {
  const [whole, setWhole] = useState(false);
  const shown = whole ? file.lines : file.lines.slice(0, fileDiffPreviewLines);
  const hidden = file.lines.length - shown.length;
  const note = fileDiffNote(file);
  return (
    <section aria-label={file.path} className="file-diff">
      <header className="file-diff__head" title={file.path}>
        <Icon name={referenceGlyphs[fileIcon(file.path)]} />
        <span className="file-diff__name">{foundFileName(file.path)}</span>{" "}
        <span className="file-diff__folder">{note ?? foundFileFolder(file.path)}</span>
        {file.binary ? null : (
          <span aria-label={fileDiffCounts(file)} className="file-diff__counts" role="img">
            <span className="file-diff__added">+{file.added}</span>{" "}
            <span className="file-diff__removed">−{file.removed}</span>
          </span>
        )}
      </header>
      {file.binary ? (
        <p className="file-diff__note">Not a text file.</p>
      ) : shown.length === 0 ? null : (
        <div className="file-diff__lines" tabIndex={0}>
          {shown.map(({ kind, text }, index) => {
            if (kind === "gap") return <div aria-hidden className="file-diff__gap" key={index} />;
            const Line = kind === "added" ? "ins" : kind === "removed" ? "del" : "span";
            return (
              <Line className={`file-diff__line file-diff__line--${kind}`} key={index}>
                {text || " "}
              </Line>
            );
          })}
          {hidden > 0 ? (
            <button
              className="btn btn--small btn--ghost"
              onClick={() => setWhole(true)}
              type="button"
            >
              {`Show ${hidden.toLocaleString()} more ${hidden === 1 ? "line" : "lines"}`}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
