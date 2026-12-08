import type { GroundTruthFs } from "./fs.ts";

/** Hermetic filesystem for unit tests; no permissions and no cleanup. */
export class MemoryFs implements GroundTruthFs {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>();

  mkdir(path: string): Promise<void> {
    this.dirs.add(path);
    return Promise.resolve();
  }

  writeTextFile(
    path: string,
    data: string,
    options?: { append?: boolean },
  ): Promise<void> {
    const parent = path.slice(0, path.lastIndexOf("/"));
    if (parent) this.dirs.add(parent);
    this.files.set(
      path,
      options?.append ? (this.files.get(path) ?? "") + data : data,
    );
    return Promise.resolve();
  }

  readTextFile(path: string): Promise<string> {
    const text = this.files.get(path);
    return text == null
      ? Promise.reject(new Error(`not found: ${path}`))
      : Promise.resolve(text);
  }
}
