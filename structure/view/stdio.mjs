import { createInterface } from 'node:readline';

// An MCP server over stdio for TOOLS, { name: { description, inputSchema, run(arguments) } }: `run` returns or
// resolves to the JSON a call answers, and what it throws is the call's error. Resolves when the client has gone.
export async function serve(tools, serverInfo) {
  async function answer(method, params) {
    if (method === 'initialize') return { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo };
    if (method === 'ping') return {};
    if (method === 'tools/list') return { tools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })) };
    if (method === 'tools/call') {
      const tool = Object.hasOwn(tools, params?.name) && tools[params.name];
      if (!tool) throw Object.assign(new Error(`unknown tool ${params?.name}`), { code: -32602 });
      try {
        return { content: [{ type: 'text', text: (said => typeof said === 'string' ? said : JSON.stringify(said))(await tool.run(params.arguments ?? {})) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: error.message }], isError: true };
      }
    }
    throw Object.assign(new Error(`unknown method ${method}`), { code: -32601 });
  }
  const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const pending = new Set();
  async function handle(line) {
    let message;
    try { message = JSON.parse(line); } catch { return write({ id: null, error: { code: -32700, message: 'parse error' } }); }
    if (message.id === undefined) return;
    try { write({ id: message.id, result: await answer(message.method, message.params) }); } catch (error) { write({ id: message.id, error: { code: error.code ?? -32603, message: error.message } }); }
  }
  // Not awaited one by one: a call that waits must not hold up the others.
  for await (const line of createInterface({ input: process.stdin })) if (line.trim()) {
    const call = handle(line).finally(() => pending.delete(call));
    pending.add(call);
  }
  return pending;
}
