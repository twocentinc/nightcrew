import { allowsAttachments, type Message } from "../schemas/common.js";
import { imageToolResultSchema } from "../schemas/tool.js";

export const isImageAttachment = (
  a: Pick<Message["attachments"][number], "mediaType">,
) => a.mediaType === "image/png" || a.mediaType === "image/jpeg";

// Validate the image envelope and dimensions before handing decoding to llama.cpp.
// Bound decoded work as well as the existing compressed-byte limit.
export function validateImage(
  data: Buffer,
  mediaType: "image/png" | "image/jpeg",
) {
  let width = 0,
    height = 0;
  if (mediaType === "image/png") {
    if (
      !data
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      throw new Error("Invalid PNG signature");
    let header = false,
      pixels = false,
      ended = false;
    for (let offset = 8; offset + 12 <= data.length; ) {
      const length = data.readUInt32BE(offset);
      const end = offset + 12 + length;
      if (end > data.length) throw new Error("Truncated PNG chunk");
      const type = data.toString("ascii", offset + 4, offset + 8);
      if (!header) {
        if (type !== "IHDR" || length !== 13)
          throw new Error("Invalid PNG header");
        width = data.readUInt32BE(offset + 8);
        height = data.readUInt32BE(offset + 12);
        header = true;
      } else if (type === "IHDR") throw new Error("Duplicate PNG header");
      if (type === "IDAT" && length > 0) pixels = true;
      if (type === "IEND") {
        if (length !== 0 || end !== data.length)
          throw new Error("Invalid PNG end");
        ended = true;
        break;
      }
      offset = end;
    }
    if (!header || !pixels || !ended) throw new Error("Incomplete PNG");
  } else {
    if (
      data.length < 4 ||
      data.readUInt16BE(0) !== 0xffd8 ||
      data.readUInt16BE(data.length - 2) !== 0xffd9
    )
      throw new Error("Invalid JPEG signature");
    let scan = false;
    for (let offset = 2; offset + 4 <= data.length; ) {
      if (data[offset++] !== 0xff) throw new Error("Invalid JPEG marker");
      while (data[offset] === 0xff) offset++;
      const marker = data[offset++];
      if (offset + 2 > data.length) throw new Error("Truncated JPEG");
      const length = data.readUInt16BE(offset);
      if (length < 2 || offset + length > data.length)
        throw new Error("Truncated JPEG segment");
      if (marker === 0xda) {
        scan = true;
        break;
      }
      if ([0xc0, 0xc1, 0xc2].includes(marker!)) {
        if (length < 8) throw new Error("Invalid JPEG frame");
        height = data.readUInt16BE(offset + 3);
        width = data.readUInt16BE(offset + 5);
      }
      offset += length;
    }
    if (!scan) throw new Error("Missing JPEG scan");
  }
  if (
    !width ||
    !height ||
    width > 8192 ||
    height > 8192 ||
    width * height > 24_000_000
  )
    throw new Error(
      "Image must be at most 8192 pixels per side and 24 megapixels",
    );
}

export function validateAttachments(
  messages: Pick<Message, "content" | "attachments" | "role">[],
  kind: "chat" | "audio",
  projectorPath?: string | null,
) {
  for (const m of messages) {
    let bytes = 0;
    for (const a of m.attachments) {
      if (!allowsAttachments(m))
        throw new Error("Only user messages or image tool results may carry attachments");
      const data = Buffer.from(a.dataBase64, "base64");
      if (data.toString("base64") !== a.dataBase64)
        throw new Error("Non-canonical base64");
      bytes += data.length;
      if (isImageAttachment(a)) {
        if (kind !== "chat" || !projectorPath)
          throw new Error("Image input requires a chat model with a projector");
        validateImage(data, a.mediaType as "image/png" | "image/jpeg");
      } else if (a.mediaType === "audio/wav") {
        if (
          kind !== "audio" ||
          data.length < 44 ||
          data.toString("ascii", 0, 4) !== "RIFF" ||
          data.toString("ascii", 8, 12) !== "WAVE"
        )
          throw new Error("Unsupported audio input");
        if (data.readUInt32LE(4) + 8 !== data.length)
          throw new Error("Invalid WAV length");
        let fmt = false,
          pcm = false;
        for (let offset = 12; offset + 8 <= data.length; ) {
          const name = data.toString("ascii", offset, offset + 4);
          const size = data.readUInt32LE(offset + 4);
          const end = offset + 8 + size;
          if (end > data.length) throw new Error("Invalid WAV chunk");
          if (name === "fmt ") {
            if (
              size < 16 ||
              data.readUInt16LE(offset + 8) !== 1 ||
              ![1, 2].includes(data.readUInt16LE(offset + 10)) ||
              ![8, 16, 24, 32].includes(data.readUInt16LE(offset + 22))
            )
              throw new Error("PCM WAV required");
            fmt = true;
          }
          if (name === "data" && size > 0) pcm = true;
          offset = end + (size % 2);
        }
        if (!fmt || !pcm) throw new Error("PCM WAV required");
      } else {
        if (kind === "audio") throw new Error("Audio turns accept only WAV");
        const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
        if (a.mediaType === "application/json") {
          const value: unknown = JSON.parse(text);
          const depth = (v: unknown, n = 0): void => {
            if (n > 20) throw new Error("JSON attachment exceeds depth limit");
            if (v && typeof v === "object")
              for (const x of Object.values(v)) depth(x, n + 1);
          };
          depth(value);
        }
      }
    }
    if (bytes > 8 * 1024 * 1024) throw new Error("Attachments exceed 8 MB");
  }
  if (
    kind === "audio" &&
    (messages.at(-1)?.attachments.length !== 1 ||
      messages.at(-1)?.attachments[0]?.mediaType !== "audio/wav")
  )
    throw new Error("Audio turn requires exactly one WAV attachment");
}
// Compaction keeps textual evidence and names binary inputs without interpreting them.
export const attachmentText = (attachment: Message["attachments"][number]) =>
  `\n\nAttachment ${JSON.stringify(attachment.name)} (${attachment.mediaType}):\n` +
  (isImageAttachment(attachment) || attachment.mediaType === "audio/wav"
    ? "[Binary content omitted; do not infer its contents.]"
    : Buffer.from(attachment.dataBase64, "base64").toString("utf8"));

export function imageToolResult(
  output: unknown,
  model?: { kind: "chat" | "audio"; projectorPath?: string | null },
): Pick<Message, "content" | "attachments"> {
  // Engine-generated failures keep their ordinary small JSON shape.
  if (
    output && typeof output === "object" && "ok" in output &&
    output.ok === false && Buffer.byteLength(JSON.stringify(output)) <= 262144
  ) return { content: JSON.stringify(output), attachments: [] };
  try {
    const result = imageToolResultSchema.parse(output);
    if (!model) throw Error("Model unavailable");
    validateAttachments(
      [{ ...result, role: "tool" }], model.kind, model.projectorPath,
    );
    return result;
  } catch {
    return {
      content: JSON.stringify({
        ok: false,
        error: {
          code: "invalid_image_tool_output",
          message: "Image tool output must contain text and valid PNG/JPEG attachments within the image limits, and the selected model must support images.",
        },
      }),
      attachments: [],
    };
  }
}
