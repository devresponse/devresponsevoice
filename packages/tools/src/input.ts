// The input of a `/tools/{name}` request (QUESTIONS.md Q3): the body as JSON. An empty body is no
// arguments, `{}`, as MCP's missing `arguments` is (contracts ToolDispatcher.call). A body that isn't
// JSON is passed on as its text, so the dispatcher answers `invalid_input` from the tool's schema,
// after its own direction check, like any other input that isn't an object.

export async function readToolInput(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
