import type { CallToolResult, Tool } from "@modelcontextprotocol/server";

export type ToolDefinition = Tool;

export type ToolHandler = (args: Record<string, unknown>) => Promise<CallToolResult>;

export interface RegisteredTool {
  definition: ToolDefinition;
  handler: ToolHandler;
}
