/**
 * Vision-model reading of one bottom kill-feed row: name, meaning and verb.
 *
 * PaddleOCR reads the fast path; this call is the identity authority for the
 * overlay.  The model sees the row image (verb, name and the edge of the
 * weapon card), so it can correct OCR glyph errors that edit distance cannot
 * resolve, and it translates the name in the same call.  The row is still
 * counted by OCR: a slow or failed call only delays the name/meaning update.
 */

export type LlmNameOptions = {
  url: string;
  model: string;
  timeoutMs?: number;
};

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
): Promise<NameReading | null> {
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
              "不要输出代码块、引号或任何解释。",
          },
          {
            type: "image_url",
            image_url: { url: imageDataUrl },
          },
        ],
      },
    ],
    max_tokens: 1200,
    reasoning_effort: "low",
  };
  const response = await fetch(opts.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 20000),
  });
  if (!response.ok) {
    throw new Error(`LLM HTTP ${response.status}`);
  }
  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  return parseReading(typeof content === "string" ? content : "");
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
      const name = cleanName(String(parsed?.name ?? ""));
      const meaning = cleanMeaning(String(parsed?.meaning ?? ""));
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
