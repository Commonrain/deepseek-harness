/** Test-only OpenAI endpoint; the production adapter and retrieval tools run unchanged. */
import { createServer } from 'node:http'
import type { ServerResponse } from 'node:http'
import type { TestContext } from 'vitest'
import { z } from 'zod'

const content = z.union([z.string(), z.array(z.object({ type: z.literal('text'), text: z.string() }))]).nullable().optional()
const requestSchema = z.object({
  model: z.string(), stream: z.boolean(),
  messages: z.array(z.object({ role: z.string(), content })),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })),
})
type MessageContent = z.infer<typeof content>

function text(content: MessageContent): string {
  return typeof content === 'string' ? content : (content ?? []).map(block => block.text).join('\n')
}

function reply(response: ServerResponse, name: string, args: object): void {
  const encoded = JSON.stringify(args)
  const midpoint = Math.floor(encoded.length / 2)
  const frames = [
    { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'fixture-call',
      type: 'function', function: { name, arguments: encoded.slice(0, midpoint) } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {
      tool_calls: [{ index: 0, function: { arguments: encoded.slice(midpoint) } }],
    }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ]
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`)
  response.end('data: [DONE]\n\n')
}

/**
 * Allocate one private listener; the test owns cleanup through onTestFinished.
 * @param test - test whose completion closes the server and active connections.
 * @returns endpoint and captured requests for assertions about actual transport.
 */
export async function startOpenAiServer(test: TestContext) {
  const requests: z.infer<typeof requestSchema>[] = []
  const paths: string[] = []
  const server = createServer((request, response) => {
    const handle = async (): Promise<void> => {
      const chunks: Buffer[] = []
      for await (const value of request) {
        const chunk: unknown = value
        if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) throw new Error('Expected HTTP request bytes')
        chunks.push(Buffer.from(chunk))
      }
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const body = requestSchema.parse(parsed)
      paths.push(request.url ?? '')
      requests.push(body)
      const task: unknown = JSON.parse(text(body.messages.find(message => message.role === 'user')?.content))
      const { prompt } = z.object({ prompt: z.string() }).parse(task)
      const results = body.messages.filter(message => message.role === 'tool')
      if (results.length === 0) {
        reply(response, 'grep', { pattern: prompt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') })
        return
      }
      const grep = text(results[0]?.content)
      const match = /\n\n([^\n]+)\nLine (\d+): ([^\n]*)/.exec(grep)
      if (match !== null && results.length === 1) {
        reply(response, 'read', { file_path: match[1], offset: Number(match[2]), limit: 1 })
        return
      }
      const line = /(?:^|\n)(\d+): ([^\n]*)/.exec(text(results[1]?.content))
      const found = match !== null && line !== null
      reply(response, 'structured_output', {
        outcome: found ? 'found' : grep === 'No matches found' ? 'no-match' : 'incomplete',
        summary: 'Retrieved candidate references.', searched: [prompt],
        hits: found ? [{ name: prompt, path: match[1], startLine: Number(line[1]), endLine: Number(line[1]),
          excerpt: line[2], relevance: 'Candidate source reference.' }] : [],
      })
    }
    void handle().catch(() => {
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'Invalid test request.' } }))
    })
  })
  test.onTestFinished(async () => {
    server.closeAllConnections()
    if (!server.listening) return
    await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve() }) })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Expected an OS-assigned TCP port')
  return { baseURL: `http://127.0.0.1:${address.port}/v1`, requests, paths }
}
