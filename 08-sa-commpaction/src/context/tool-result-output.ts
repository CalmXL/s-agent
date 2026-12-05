import type { ToolResultPart } from "ai";

type ToolResultOutput = ToolResultPart["output"];
type ToolResultContentPart = Extract<
  ToolResultOutput,
  { type: "content" }
>["value"][number];

export function textToolResultOutput(value: string): ToolResultOutput {
  return { type: "text", value };
}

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
