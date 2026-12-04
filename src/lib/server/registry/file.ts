import "server-only";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { EMPTY_DOC, parseDoc, type DocStorage, type RegistryDoc } from "./store";

let chain: Promise<unknown> = Promise.resolve();
/** Serialize writes within this process (a file has a single writer). */
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

/** Local runs and Docker: a JSON file (Docker Compose mounts a named volume). */
export function fileStorage(dir: string): DocStorage {
  const file = path.resolve(dir, "teams.json");
  async function read(): Promise<RegistryDoc> {
    try {
      return parseDoc(JSON.parse(await readFile(file, "utf8")));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ...EMPTY_DOC };
      throw err;
    }
  }
  return {
    kind: "file",
    location: file,
    read,
    update: (fn) =>
      locked(async () => {
        const next = fn(await read());
        await mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
        await rename(tmp, file); // atomic replace: a crash never leaves a half-written file
        return next;
      }),
  };
}
