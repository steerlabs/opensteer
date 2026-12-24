/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/// <reference lib="esnext.typedarrays" />

/**
 * One site address's localStorage and IndexedDB, packed into text and unpacked from it. Serialized
 * with `.toString()` into a world of its own on an empty page at that address. A database holding
 * anything but plain data (a key that cannot leave the browser, a file, a Map) is left out whole,
 * and `partial` says so.
 */
export function siteStorageInPage(maxUnpackedBytes: number) {
  const done = <T>(request: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  /** Plain objects stay objects; every other kind is `[kind, ...content]`. */
  const pack = (value: unknown): unknown => {
    if (value === null || ["string", "boolean"].includes(typeof value) || Number.isFinite(value))
      return value;
    if (value === undefined) return ["undefined"];
    if (Array.isArray(value)) return ["array", ...value.map(pack)];
    if (value instanceof Date) return ["date", value.getTime()];
    if (value instanceof ArrayBuffer) return ["buffer", new Uint8Array(value).toBase64()];
    if (value instanceof Uint8Array) return ["bytes", value.toBase64()];
    if (Object.getPrototypeOf(value) !== Object.prototype) throw new Error("Not plain data.");
    return Object.fromEntries(Object.entries(value as object).map(([key, x]) => [key, pack(x)]));
  };
  // oxlint-disable-next-line typescript/no-explicit-any -- the text `pack` wrote
  const unpack = (packed: any): unknown => {
    if (packed === null || typeof packed !== "object") return packed;
    if (!Array.isArray(packed))
      return Object.fromEntries(Object.entries(packed).map(([key, x]) => [key, unpack(x)]));
    const [kind, ...content] = packed;
    if (kind === "array") return content.map(unpack);
    if (kind === "date") return new Date(content[0]);
    if (kind === "undefined") return undefined;
    const bytes = Uint8Array.fromBase64(content[0]);
    return kind === "bytes" ? bytes : bytes.buffer;
  };
  const through = (bytes: BlobPart, zip: GenericTransformStream) => {
    let left = maxUnpackedBytes;
    const counted = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, output) {
        if ((left -= chunk.byteLength) < 0) throw new Error("Too much.");
        output.enqueue(chunk);
      },
    });
    return new Response(new Blob([bytes]).stream().pipeThrough(zip).pipeThrough(counted));
  };
  type Index = [name: string, keyPath: string | string[], options: IDBIndexParameters];
  type Store = {
    name: string;
    options: IDBObjectStoreParameters;
    indexes: Index[];
    rows: unknown[][];
  };
  let ready: {
    local: [string, string][];
    databases: { name: string; version: number; stores: Store[] }[];
  };
  let text = "";
  return {
    async pack(maxDatabaseBytes: number) {
      const databases = [];
      const usage = (await navigator.storage?.estimate()) as
        { usageDetails?: { indexedDB?: number } } | undefined;
      const tooLarge = (usage?.usageDetails?.indexedDB ?? 0) > maxDatabaseBytes;
      let partial = tooLarge;
      for (const { name, version } of tooLarge ? [] : await indexedDB.databases()) {
        const database = await done(indexedDB.open(name!));
        try {
          const names = [...database.objectStoreNames];
          const all = names.length ? database.transaction(names) : undefined;
          const read = names.map(async (storeName) => {
            const store = all!.objectStore(storeName);
            const rows = await Promise.all([done(store.getAll()), done(store.getAllKeys())]);
            return { store, rows };
          });
          const stores = (await Promise.all(read)).map(({ store, rows: [values, keys] }) => ({
            name: store.name,
            options: { keyPath: store.keyPath, autoIncrement: store.autoIncrement },
            indexes: [...store.indexNames]
              .map((index) => store.index(index))
              .map(({ name, keyPath, unique, multiEntry }) => [
                name,
                keyPath,
                { unique, multiEntry },
              ]),
            rows: values.map((value, at) =>
              store.keyPath === null ? [pack(value), pack(keys[at])] : [pack(value)],
            ),
          }));
          databases.push({ name, version, stores });
        } catch {
          partial = true;
        } finally {
          database.close();
        }
      }
      const local = Array.from({ length: localStorage.length }, (_, at) => localStorage.key(at)!);
      text = "";
      if (!local.length && !databases.length) return { size: 0, partial };
      const packed = through(
        JSON.stringify({ local: local.map((key) => [key, localStorage.getItem(key)]), databases }),
        new CompressionStream("gzip"),
      );
      text = new Uint8Array(await packed.arrayBuffer()).toBase64();
      return { size: text.length, partial };
    },
    part: (offset: number, length: number) => text.slice(offset, offset + length),
    add(part: string) {
      text += part;
    },
    /** Everything that takes long, before anything is emptied. */
    async prepare() {
      ready = { local: [], databases: [] };
      if (!text) return;
      ready = await through(Uint8Array.fromBase64(text), new DecompressionStream("gzip")).json();
      text = "";
      for (const { stores } of ready.databases)
        for (const store of stores) store.rows = store.rows.map((row) => row.map(unpack));
    },
    async store() {
      for (const { name, version, stores } of ready.databases) {
        const opening = indexedDB.open(name, version);
        opening.onupgradeneeded = () => {
          for (const { name, options, indexes } of stores) {
            const store = opening.result.createObjectStore(name, options);
            for (const [index, keyPath, how] of indexes) store.createIndex(index, keyPath, how);
          }
        };
        const database = await done(opening);
        if (stores.length) {
          const names = stores.map(({ name }) => name);
          const writing = database.transaction(names, "readwrite", { durability: "strict" });
          for (const { name, rows } of stores)
            for (const [value, key] of rows)
              writing.objectStore(name).put(value, key as IDBValidKey | undefined);
          await new Promise((resolve, reject) => {
            writing.oncomplete = resolve;
            writing.onabort = () => reject(writing.error);
          });
        }
        database.close();
      }
      for (const [key, value] of ready.local) localStorage.setItem(key, value);
    },
  };
}
