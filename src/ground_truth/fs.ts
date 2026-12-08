/**
 * The tiny slice of the filesystem the ground-truth pipeline needs.
 *
 * Production passes `denoFs`; tests pass an in-memory implementation so the
 * unit suite stays hermetic and `deno test` needs no `--allow-read` or
 * `--allow-write` grants.
 */
export type GroundTruthFs = {
  mkdir(path: string): Promise<void>;
  writeTextFile(
    path: string,
    data: string,
    options?: { append?: boolean },
  ): Promise<void>;
  readTextFile(path: string): Promise<string>;
};

export const denoFs: GroundTruthFs = {
  mkdir(path) {
    return Deno.mkdir(path, { recursive: true });
  },
  writeTextFile(path, data, options) {
    return Deno.writeTextFile(path, data, { append: options?.append });
  },
  readTextFile(path) {
    return Deno.readTextFile(path);
  },
};
