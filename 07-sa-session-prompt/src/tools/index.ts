import type { ToolDefinition } from "./tool-registry.js";
import {
  readFileTool,
  writeFileTool,
  listDirectoryTool,
  editFileTool,
} from "./file-tools.js";
import { globTool, grepTool } from "./search-tools.js";
import { bashTool, startPreviewTool } from "./shell-tools.js";
import { pickSearchTool, webFetchTool } from "./web-search.js";
import { createToolSearchTool } from "./tool-search.js";

export {
  readFileTool,
  writeFileTool,
  listDirectoryTool,
  editFileTool,
  globTool,
  grepTool,
  bashTool,
  startPreviewTool,
  pickSearchTool,
  webFetchTool,
  createToolSearchTool,
};

export const allTools: ToolDefinition[] = [
  readFileTool,
  writeFileTool,
  listDirectoryTool,
  editFileTool,
  globTool,
  grepTool,
  bashTool,
  startPreviewTool,
  pickSearchTool(),
  webFetchTool,
];
