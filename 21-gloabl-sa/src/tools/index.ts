import type { ToolDefinition } from "./registry.js";
import {
  createFileTools,
  readFileTool,
  writeFileTool,
  listDirectoryTool,
  editFileTool,
} from "./file-tools.js";
import { createSearchTools, globTool, grepTool } from "./search-tools.js";
import { createShellTools, bashTool, startPreviewTool } from "./shell-tools.js";
import { pickSearchTool, webFetchTool } from "./web-search.js";
import { createToolSearchTool } from "./tool-search.js";

export {
  createFileTools,
  readFileTool,
  writeFileTool,
  listDirectoryTool,
  editFileTool,
  createSearchTools,
  globTool,
  grepTool,
  createShellTools,
  bashTool,
  startPreviewTool,
  pickSearchTool,
  webFetchTool,
  createToolSearchTool,
};

export function createBuiltinTools(
  workspaceDir: string = process.cwd(),
): ToolDefinition[] {
  return [
    ...createFileTools(workspaceDir),
    ...createSearchTools(workspaceDir),
    ...createShellTools(workspaceDir),
    pickSearchTool(),
    webFetchTool,
  ];
}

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
