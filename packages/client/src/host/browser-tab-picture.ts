/** A still picture of a tab, whatever kept it. It shows what the page was, never that it is live. */
export interface BrowserTabPicture {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
}
