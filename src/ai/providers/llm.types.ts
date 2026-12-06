export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}
export interface AssistantMessage {
  role: 'assistant';
  content: string;
  calls?: ToolCall[];
}
export type Message =
  | { role: 'user'; content: string }
  | AssistantMessage
  | { role: 'tool'; content: string; id: string; name: string };
export interface Request {
  instructions: string;
  messages: Message[];
  tools?: ToolDefinition[];
  format?: { name: string; schema: Record<string, unknown> };
  signal?: AbortSignal;
  maxTokens?: number;
}
export interface Capabilities {
  tools: boolean | 'request';
  structured: boolean | 'request';
}
export interface LlmProvider {
  readonly model: string;
  capabilities(signal?: AbortSignal): Promise<Capabilities>;
  generate(request: Request): Promise<AssistantMessage>;
}
