// Stop can refuse one branch while a sibling is still reading device
// policy inside a transaction. Keep the operation alive until every read
// finishes, and preserve the first error the caller would have received.
export async function readTogether<const Reads extends readonly unknown[]>(reads: Reads) {
  try {
    return await Promise.all(reads);
  } catch (error) {
    await Promise.allSettled(reads);
    throw error;
  }
}
