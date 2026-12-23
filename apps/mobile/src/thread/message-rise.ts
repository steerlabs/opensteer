// Per process, by the message's send key: a phone's clock against the Host's says nothing here.
const risen = new Set<string>();

/**
 * True the first time a message this phone holds is drawn, and never for the Host's copy that
 * takes its place.
 */
export function risesOnce(messageId: string, held: boolean): boolean {
  if (!held || risen.has(messageId)) return false;
  risen.add(messageId);
  return true;
}
