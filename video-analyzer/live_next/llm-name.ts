/**
 * Vision-model reading of one bottom kill-feed row: name, meaning and verb.
 *
 * PaddleOCR reads the fast path; this call is the identity authority for the
 * overlay.  The model sees the row image (verb, name and the edge of the
 * weapon card), so it can correct OCR glyph errors that edit distance cannot
 * resolve, and it translates the name in the same call.  The row is still
 * counted by OCR: a slow or failed call only delays the name/meaning update.
 */

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

export type LlmNameOptions = {
  url: string;
  model: string;
  /** Optional Bearer token. Never put credentials in the URL. */
  apiKey?: string;
  allowRemote?: boolean;
  timeoutMs?: number;
  /** Only the first translation may have to load a local model from disk. */
  initialRequest?: boolean;
  signal?: AbortSignal;
  /** Shared only by desktop processes using the same loopback gateway. */
  localLock?: string;
  onRequestStart?: () => void;
};

export type TranslationFailure =
  | "config"
  | "consent"
  | "timeout"
  | "unavailable"
  | "auth"
  | "busy"
  | "context"
  | "model"
  | "reasoning"
  | "rejected"
  | "response";

class TranslationError extends Error {
  constructor(readonly code: TranslationFailure) {
    super(code);
  }
}

// Neither error.message nor error.cause is safe for the UI or a support
// upload. Both can contain the gateway URL, credentials or response content.
export function translationFailure(error: unknown): TranslationFailure {
  if (error instanceof TranslationError) return error.code;
  return "unavailable";
}

function loopback(host: string): boolean {
  return host === "localhost" || host === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(host);
}

export function isLocalTranslation(opts: LlmNameOptions): boolean {
  const url = URL.parse(opts.url);
  return !!url && ["https:", "http:"].includes(url.protocol) &&
    loopback(url.hostname);
}

export function translationEndpoint(opts: LlmNameOptions): URL {
  const url = URL.parse(opts.url);
  if (
    !url || !["https:", "http:"].includes(url.protocol) ||
    url.username || url.password || url.hash || !opts.model?.trim()
  ) throw new TranslationError("config");
  if (!loopback(url.hostname) && !opts.allowRemote) {
    throw new TranslationError("consent");
  }
  return url;
}

// Deno fetch can send even 127.0.0.1 requests through HTTP_PROXY. A local
// gateway never implies permission to share a kill card with a proxy.
function postCard(
  url: URL,
  body: string,
  signal: AbortSignal,
  apiKey?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (apiKey?.trim()) headers.authorization = `Bearer ${apiKey.trim()}`;
  if (!loopback(url.hostname)) {
    return fetch(url, {
      method: "POST",
      headers,
      body,
      signal,
      redirect: "manual",
    });
  }
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: "POST",
      headers,
      signal,
      agent: false,
    }, (res) => {
      const status = res.statusCode ?? 500;
      if (
        status < 200 || status > 599 || status === 204 || status === 205 ||
        status === 304
      ) {
        res.resume();
        resolve(
          new Response(null, {
            status: status < 200 || status > 599 ? 502 : status,
          }),
        );
        return;
      }
      resolve(
        new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
          status,
        }),
      );
    });
    req.on("error", reject);
    req.end(body);
  });
}

// The live analyzer, recording player and synthetic test have separate Deno
// processes. A file lock lasts only for the request, even if a process dies.
// A busy local model must never stall the video pipeline or consume the HTTP
// timeout while we wait for another process to finish.
async function localSlot(
  opts: LlmNameOptions,
): Promise<Deno.FsFile | undefined> {
  if (!opts.localLock || !isLocalTranslation(opts)) return;
  const file = await Deno.open(opts.localLock, {
    create: true,
    write: true,
    mode: 0o600,
  });
  try {
    const until = performance.now() + Math.min(20000, opts.timeoutMs ?? 20000);
    while (!(await file.tryLock(true))) {
      opts.signal?.throwIfAborted();
      if (performance.now() >= until) throw new TranslationError("busy");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return file;
  } catch (error) {
    file.close();
    throw error;
  }
}

// An upstream error may echo the request, including the image and names.
// Inspect only a bounded prefix and return fixed codes to the UI and logs.
async function errorHint(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let prefix = "";
  try {
    while (prefix.length < 4096) {
      const { done, value } = await reader.read();
      if (done) break;
      prefix += decoder.decode(value.subarray(0, 4096 - prefix.length), {
        stream: true,
      });
    }
    if (!prefix.trimStart().startsWith("{")) return prefix;
    try {
      // Gateways can include a copy of the original request next to the
      // error. Never infer a failure or a retry from those echoed fields.
      const body = JSON.parse(prefix);
      const detail = body?.error ?? body;
      if (typeof detail === "string") return detail;
      return [detail?.code, detail?.message, detail?.param].filter((x) =>
        typeof x === "string"
      ).join(" ");
    } catch {
      return "";
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function rejectsEffort(hint: string): boolean {
  const text = hint.toLowerCase().replace(/['"`:]/g, "").replace(/\s+/g, " ");
  return /(?:unknown|unrecognized|unsupported|invalid|unexpected) (?:(?:parameter|field|argument|value|option) (?:for )?)?reasoning_effort\b/
    .test(text) ||
    /\breasoning_effort (?:must be|is not supported|not supported|is invalid|unsupported|is not allowed)/
      .test(text);
}

function gatewayFailure(status: number, hint: string): TranslationFailure {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "busy";
  if (status === 408 || status === 504) return "timeout";
  if (
    /context_length_exceeded|exceed.{0,50}context|context.{0,40}(?:too (?:small|long)|overflow|exceed)|n_ctx.{0,30}(?:smaller|insufficient)/i
      .test(hint)
  ) return "context";
  if (
    /unknown model|model_not_found|model.{0,60}(?:not found|not loaded|does not exist)/i
      .test(hint)
  ) return "model";
  if (
    /whole output spent on reasoning|(?:reasoning|thinking).{0,100}(?:exhaust|budget|limit|max[_ ]tokens)|(?:budget|limit|max[_ ]tokens).{0,100}(?:reasoning|thinking)/i
      .test(hint)
  ) return "reasoning";
  return status >= 500 ? "unavailable" : "rejected";
}

/** What the row says.  `unknown` when the model cannot classify it. */
export type FeedVerb = "kill" | "assist" | "death" | "unknown";

export type NameReading = {
  name: string;
  meaning: string | null;
  /** null when the model did not answer (old callers/tests). */
  verb?: FeedVerb | null;
};

export async function recognizeName(
  imageDataUrl: string,
  opts: LlmNameOptions,
  ocrText?: string | null,
  knownNames?: string[] | null,
): Promise<NameReading> {
  const endpoint = translationEndpoint(opts);
  const hints: string[] = [];
  if (ocrText) {
    hints.push(
      `OCR 初步读作「${ocrText}」，可能有错字或截断；以图片为准，OCR 只作参考。`,
    );
  }
  if (knownNames && knownNames.length > 0) {
    hints.push(
      `本局已确认的对手名字（全场最多 4 名对手，若图片明显是其中同一人请保持拼写一致，若不是则按图片如实输出）：${
        knownNames.join("、")
      }。`,
    );
  }
  const hint = hints.length ? "\n" + hints.join("\n") : "";
  const body = {
    model: opts.model,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "这张图是 Splatoon 3 底部击杀信息流的一行。行内依次是" +
              "动词（击倒了 / 助攻 / 被…击倒）、玩家名（平假名/片假名/" +
              "汉字/拉丁字母/数字/符号），以及武器图标的一部分。" +
              "只读玩家名，不要把动词、感叹号或武器名读进名字。" +
              "请特别仔细辨认日文浊音/半浊音（゛/゜，如 け/げ、か/が、さ/ざ、た/だ、は/ば/ぱ）、" +
              "长音符（ー）与小假名（っゃゅょ等），在字形接近时结合常见日语词汇/昵称校正。" +
              "同时判断这一行的动词：kill=我方击倒了对方，assist=助攻，" +
              "death=玩家自己被击倒，无法判断则 unknown。" +
              "再把名字按原文含义翻译成自然中文；人名或昵称没有明确词义时" +
              "给出贴切音译，一句话说完，不要解释词源或编故事。" +
              hint +
              '\n只输出 JSON：{"name":"原文名字","meaning":"中文含义","verb":"kill|assist|death|unknown"}。' +
              "meaning 只写简短译名（20 字以内）。不要输出代码块或任何解释。",
          },
          {
            type: "image_url",
            image_url: { url: imageDataUrl },
          },
        ],
      },
    ],
    max_tokens: 1200,
  };
  // Qwen3.5 can spend the entire budget thinking about a short name. Do not
  // send model-specific settings to unrelated gateways or cloud providers.
  const localQwen = loopback(endpoint.hostname) &&
    /(?:^|[\/.:_-])qwen[-_]?3[._-]5(?:$|[\/.:_@-])/i.test(opts.model.trim());
  opts.signal?.throwIfAborted();
  using _slot = await localSlot(opts);
  opts.signal?.throwIfAborted();
  opts.onRequestStart?.();
  const loading = opts.initialRequest && loopback(endpoint.hostname);
  const timeout = AbortSignal.timeout(
    opts.timeoutMs ?? (loading ? 60000 : 20000),
  );
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, timeout])
    : timeout;
  try {
    let effort: "none" | "off" | undefined = localQwen ? "none" : undefined;
    let response: Response;
    for (;;) {
      response = await postCard(
        endpoint,
        JSON.stringify({
          ...body,
          // Keep readings of the same name stable across repeat encounters.
          temperature: localQwen ? 0 : undefined,
          reasoning_effort: effort,
        }),
        signal,
        opts.apiKey,
      );
      if (response.ok) break;
      const hint = await errorHint(response);
      const failure = gatewayFailure(response.status, hint);
      // Retry only an explicit parameter rejection, within the same deadline.
      // Some gateways advertise off instead of none. Others reject extensions.
      if (
        effort === "none" && failure === "rejected" &&
        [400, 422].includes(response.status) &&
        rejectsEffort(hint)
      ) {
        effort = /\boff\b/i.test(hint) ? "off" : undefined;
        continue;
      }
      throw new TranslationError(failure);
    }
    const data = await response.json();
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    if (
      choice?.finish_reason === "length" || typeof content !== "string" ||
      !content.trim()
    ) {
      const spent = data?.usage?.completion_tokens_details?.reasoning_tokens;
      if (
        spent > 0 || choice?.message?.reasoning_content ||
        choice?.message?.reasoning
      ) {
        throw new TranslationError("reasoning");
      }
      throw new TranslationError("response");
    }
    const reading = parseReading(content);
    // Never replace a local OCR name with a refusal or a partial response.
    if (!reading?.meaning) throw new TranslationError("response");
    return reading;
  } catch (error) {
    if (signal.aborted) throw new TranslationError("timeout");
    if (error instanceof SyntaxError) throw new TranslationError("response");
    throw new TranslationError(translationFailure(error));
  }
}

function parseVerb(raw: unknown): FeedVerb | null {
  const text = String(raw ?? "").trim().toLowerCase();
  if (!text) return null;
  if (text === "kill" || text === "击倒" || text === "击杀") return "kill";
  if (text === "assist" || text === "助攻") return "assist";
  if (text === "death" || text === "阵亡" || text === "死亡") return "death";
  if (text === "unknown" || text === "无法判断") return "unknown";
  return null;
}

export function parseReading(raw: string): NameReading | null {
  const text = raw.trim();
  if (!text) return null;
  const jsonText = text.match(/\{[\s\S]*\}/)?.[0];
  if (jsonText) {
    try {
      const parsed = JSON.parse(jsonText);
      if (typeof parsed?.name !== "string") return null;
      const name = cleanName(parsed.name);
      const meaning = typeof parsed.meaning === "string"
        ? cleanMeaning(parsed.meaning)
        : null;
      const verb = parseVerb(parsed?.verb);
      if (name) {
        return verb ? { name, meaning, verb } : { name, meaning };
      }
    } catch {
      // Fall through to the plain-text form.
    }
  }
  // Accept "名前（意味）" as well.
  const match = text.match(/^([^（(]+)[（(]([^）)]+)[）)]\s*$/m);
  if (match) {
    const name = cleanName(match[1]);
    if (name) return { name, meaning: cleanMeaning(match[2]) };
  }
  const name = cleanName(text.split("\n")[0] ?? "");
  return name ? { name, meaning: null } : null;
}

export function cleanName(raw: string): string | null {
  let text = raw.trim();
  if (!text) return null;
  text = text.replace(
    /```[\s\S]*?```/g,
    (block) => block.replace(/```[a-z]*\n?/gi, "").replace(/```/g, ""),
  );
  text = text.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, "");
  text = text.replace(/^(?:击倒了?|打倒了?|倒了|助攻|协助)\s*/, "");
  text = text.replace(/^被\s*/, "").replace(/\s*(?:击倒|击败|击飞)了?$/, "");
  text = text.replace(/[!！￥¥]\s*$/, "");
  text = text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  text = text.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, "");
  if (!text || text.length > 40) return null;
  // Switch/player UI text is not a player name. This happens when the capture
  // briefly shows the album or video player controls at the start of a clip.
  if (
    /全屏|显示|相册|返回|确定|播放|暂停|删除|分享|设置|关闭|开始|继续|退出|录像|视频|保存|上传|下载|菜单|选择|音量|弹幕|直播|订阅|收藏|排序|从新到旧/
      .test(
        text,
      )
  ) return null;
  return text;
}

export function cleanMeaning(raw: string): string | null {
  let text = raw.trim();
  if (!text) return null;
  text = text.replace(
    /```[\s\S]*?```/g,
    (block) => block.replace(/```[a-z]*\n?/gi, "").replace(/```/g, ""),
  );
  text = text.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, "");
  text = text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  text = text.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, "");
  // The overlay wraps the meaning in one pair of parentheses; flatten any
  // parentheses the model put inside it to avoid "（...（...））".
  text = text.replace(/[（(]/g, "，").replace(/[）)]/g, "");
  text = text.replace(/，+/g, "，").replace(/^，|，$/g, "");
  if (!text || text.length > 60) return null;
  return text;
}
