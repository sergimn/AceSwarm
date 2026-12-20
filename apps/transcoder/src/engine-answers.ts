/** What an engine says instead of video is short; more than this of it tells nothing. */
const MAX_ANSWER_BYTES = 200;

/** Whether an engine answered with text where its stream should come (see `EngineReader`). */
export function isTextAnswer(response: Response): boolean {
  return /^text\//i.test(response.headers.get("content-type") ?? "");
}

/** The start of what an engine answered instead of video, as text. */
export async function answerOf(response: Response): Promise<string> {
  let text = "";
  const body = response.body ?? [];
  try {
    for await (const chunk of body) {
      text += Buffer.from(chunk as Uint8Array).toString("utf8");
      if (text.length >= MAX_ANSWER_BYTES) {
        await response.body?.cancel();
        break;
      }
    }
  } catch {
    // Whatever came of it is enough.
  }
  return text.slice(0, MAX_ANSWER_BYTES).replaceAll(/\s+/g, " ").trim();
}
