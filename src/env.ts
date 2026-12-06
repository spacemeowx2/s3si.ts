import { CookieJar, CookieOptions, wrapFetch } from "../deps.ts";
import { readline } from "./utils.ts";

export type Prompts = {
  /**
   * Prompt the user to enter the npf url.
   */
  promptLogin: (url: string) => Promise<string>;
  /**
   * Prompt the user to enter the string.
   */
  prompt: (tips: string) => Promise<string>;
};

export type Fetcher = {
  get(
    opts: { url: string; headers?: HeadersInit; signal?: AbortSignal },
  ): Promise<Response>;
  post(
    opts: {
      url: string;
      body?: RequestBody;
      headers?: HeadersInit;
      signal?: AbortSignal;
    },
  ): Promise<Response>;
};

export type RequestBody = BodyInit | Uint8Array;

export type Logger = {
  debug: (...msg: unknown[]) => void;
  log: (...msg: unknown[]) => void;
  warn: (...msg: unknown[]) => void;
  error: (...msg: unknown[]) => void;
};

export type Env = {
  prompts: Prompts;
  logger: Logger;
  newFetcher: (opts?: { cookies?: CookieOptions[] }) => Fetcher;
};

/**
 * Per-request timeout applied by the default fetcher.
 *
 * A half-open TCP socket (common behind flaky proxies) would otherwise let a
 * single request hang forever and freeze the whole upload run.
 */
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

export const DEFAULT_ENV: Env = {
  prompts: {
    promptLogin: async (url: string) => {
      console.log("Navigate to this URL in your browser:");
      console.log(url);
      console.log(
        'Log in, right click the "Select this account" button, copy the link address, and paste it below:',
      );
      return await readline();
    },
    prompt: async (tips: string) => {
      console.log(tips);
      return await readline();
    },
  },
  logger: {
    debug: console.debug,
    log: console.log,
    warn: console.warn,
    error: console.error,
  },
  newFetcher: ({ cookies } = {}) => {
    const cookieJar = new CookieJar(cookies);
    const fetch = wrapFetch({ cookieJar });

    return {
      async get({ url, headers, signal }) {
        return await fetch(url, {
          method: "GET",
          headers,
          signal: signal ?? AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
        });
      },
      async post({ url, body, headers, signal }) {
        return await fetch(url, {
          method: "POST",
          headers,
          signal: signal ?? AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
          body: body as BodyInit,
        });
      },
    };
  },
};

export type { CookieOptions };
