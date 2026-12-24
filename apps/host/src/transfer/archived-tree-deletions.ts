/**
 * The one hold every deletion inside an archived tree goes through. A live export snapshots the
 * database, then walks the trees: a file deleted between the two would leave the archive with a
 * row whose file is gone. While an export runs in this Host process, those deletions wait until
 * it has finished, so every file a row in its snapshot refers to is still there when the walk
 * reaches it. A file created after the snapshot may be in the archive without a row; that is
 * harmless, an orphan the Home's own collectors remove as they would any other.
 *
 * Only deletions of files a database row can refer to go through here: temporary files a writer
 * makes and removes itself never had a row.
 */
export class ArchivedTreeDeletions {
  #exports = 0;
  #clear: Promise<void> = Promise.resolve();
  #cleared: (() => void) | undefined;

  /** Held by an export from before its database snapshot until its last tree is read. */
  hold(): () => void {
    if (this.#exports === 0)
      this.#clear = new Promise((resolve) => {
        this.#cleared = resolve;
      });
    this.#exports += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#exports -= 1;
      if (this.#exports === 0) this.#cleared?.();
    };
  }

  /**
   * Whether an export is running in this process. A collector that comes by again leaves its files
   * for the next time instead of waiting, when a person would wait with it.
   */
  get held(): boolean {
    return this.#exports > 0;
  }

  /** Runs `deletion` once no export is running in this process. */
  async delete<Result>(deletion: () => Promise<Result>): Promise<Result> {
    while (this.#exports > 0) await this.#clear;
    return deletion();
  }
}

export const archivedTreeDeletions = new ArchivedTreeDeletions();
