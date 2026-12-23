/**
 * The words that tell the desktop app's first screens apart. Two of them share the title "Welcome
 * to Opensteer": the signed-out welcome, with its two ways to sign in, and the welcome of a build
 * without an Opensteer account, without them. The first-run journey reads these same words, so it
 * can't drift from the screens.
 */
export const desktopFirstScreenWords = Object.freeze({
  /** The title of both welcomes. */
  welcomeTitle: "Welcome to Opensteer",
  /**
   * What the signed-out welcome says, the same on first launch and after any Sign out: what
   * signing in brings is said once the account is known.
   */
  welcomeDetail: "Sign in so your phone and other computers can reach your agents.",
  /** The signed-out welcome's two ways to sign in. */
  continueWithApple: "Continue with Apple",
  continueWithGoogle: "Continue with Google",
  /** Under them, for a person who already has Opensteer elsewhere. */
  sameAccount: "Already use Opensteer? Sign in with the same account.",
  /** The title when this Mac's keychain refuses Opensteer. */
  keychainTitle: "Opensteer can’t use this Mac’s keychain",
  /** What that means and what to do, there and above the list of computers. */
  keychainDetail:
    "Opensteer keeps your sign-in in this Mac’s keychain, and the keychain isn’t letting it in. Unlock the login keychain in Keychain Access, or log in at the Mac itself instead of from another computer, then try again.",
  /**
   * The quiet link only the welcome of a build without an account shows, to a self-hosted
   * Opensteer: with an account, a computer is opened by signing in.
   */
  addByAddress: "Open a computer by address",
  /**
   * The list an account from before one account had one Opensteer still gets, only while two or
   * more of its Opensteers can be opened. With one there is nothing to choose.
   */
  chooserTitle: "Choose which Opensteer to open",
  /** The screen signing in leads to, for an account with no Opensteer yet. */
  whereTitle: "Where should your agents run?",
  /** Its choice to run them on this computer, and the button that confirms it. */
  thisComputer: "This computer",
  useThisComputer: "Use this computer",
  /** That screen while this computer already keeps another account's Opensteer. */
  takenTitle: "Which account should use this computer?",
  takenDetail: "Another account already set up Opensteer here. Its agents are paused.",
});

export type DesktopFirstScreenWords = typeof desktopFirstScreenWords;
