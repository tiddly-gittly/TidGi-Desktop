/** Tool implementations live in the runtime registry; host parameters live in toolPolicy.options. */
export { defineTool } from 'memeloop';
import type { ResponseHandlerContext, ToolDefinition, ToolExecutionResult, ToolHandlerContext } from 'memeloop';
export type { ResponseHandlerContext, ToolDefinition, ToolExecutionResult, ToolHandlerContext };
export { desktopBuiltinToolDefinitions } from './builtinToolDefinitions';
export { defineDesktopTool } from './defineToolDefinition';
