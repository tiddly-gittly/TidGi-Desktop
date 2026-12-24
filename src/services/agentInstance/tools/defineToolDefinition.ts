import type { ToolDefinition, ToolSchema } from 'memeloop';
import { localizeToolSchema } from './localizeToolSchema';

/** Keep validation schemas intact; localize only the tool descriptions projected into each request. */
export function defineDesktopTool<
  TConfigSchema extends ToolSchema,
  TLLMToolSchemas extends Record<string, ToolSchema> = Record<string, ToolSchema>,
>(definition: ToolDefinition<TConfigSchema, TLLMToolSchemas>): ToolDefinition<TConfigSchema, TLLMToolSchemas> {
  const { onProcessPrompts } = definition;
  if (!onProcessPrompts) return definition;
  return {
    ...definition,
    onProcessPrompts: context =>
      onProcessPrompts({
        ...context,
        injectToolList: options => {
          const schemas = options.toolSchemas ?? Object.values(definition.llmToolSchemas ?? {});
          context.injectToolList({ ...options, toolSchemas: schemas.map(localizeToolSchema) });
        },
      }),
  };
}
