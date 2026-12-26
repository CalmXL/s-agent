import type { ToolResultPart } from "ai";

type ToolResultOutput = ToolResultPart["output"];
type ToolResultContentPart = Extract<
  ToolResultOutput,
  { type: "content" }
>["value"][number];

export function textToolResultOutput(value: string): ToolResultOutput {
  return { type: "text", value };
}

/**
 * 将普通字符串包装成符合 AI SDK 规范的文本型工具输出对象 { type: "text", value }。
 * @param part 
 * @returns 
 */
function contentPartToText(part: ToolResultContentPart): string {
  switch (part.type) {
    case "text":
      return part.text;
    case "file":
    case "file-data":
    case "image-data":
      return `[media: ${part.mediaType}]`;
    case "file-url":
      return `[media: ${part.mediaType ?? part.url}]`;
    case "image-url":
    case "file-id":
    case "file-reference":
    case "image-file-id":
    case "image-file-reference":
    case "custom":
      return `[media: ${part.type}]`;
  }
}

/**
 * 将各种结构的 ToolResultOutput 统一转换为纯文本字符串，具体处理包括
 * text / error-text：直接返回文本值 
 * json / error-json：用 JSON.stringify 序列化
 * execution-denied：转为 [execution denied: ...]
 * content（多模态内容数组）：通过内部函数 contentPartToText 提取文本，并将图片/文件等媒体项转为 [media: ...] 占位符，最后按行拼接。
 * @param output 
 * @returns 
 */
export function toolResultOutputToText(output: ToolResultOutput): string {
  switch (output.type) {
    case "text":
    case "error-text":
      return output.value;
    case "json":
    case "error-json":
      return JSON.stringify(output.value);
    case "execution-denied":
      return output.reason
        ? `[execution denied: ${output.reason}]`
        : "[execution denied]";
    case "content":
      return output.value.map(contentPartToText).join("\n");
  }
}
