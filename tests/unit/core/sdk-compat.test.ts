// The core schemas must work as an MCP tool's input and output schemas with the pinned SDK.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { describe, expect, it } from 'vitest'
import { SearchHomesInputSchema, SearchHomesOutputSchema, runSearch } from '../../../src/core/index.js'
import { seattleListings } from './fixtures.js'

async function connect() {
  const server = new McpServer({ name: 'core-test', version: '0.0.0' })
  server.registerTool(
    'search_homes_test',
    { description: 'test', inputSchema: SearchHomesInputSchema, outputSchema: SearchHomesOutputSchema },
    async (args) => {
      const { output } = runSearch({ criteria: args, listings: seattleListings() })
      return { content: [{ type: 'text', text: `${output.total_found} homes` }], structuredContent: output }
    }
  )
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'core-test-client', version: '0.0.0' })
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  return client
}

describe('MCP SDK compatibility', () => {
  it('lists the schemas and validates a call end to end', async () => {
    const client = await connect()
    const { tools } = await client.listTools()
    const tool = tools[0]
    expect(tool?.inputSchema.required).toContain('mentioned_protected_characteristics')
    expect(tool?.outputSchema?.properties).toHaveProperty('funnel')

    const result = await client.callTool({
      name: 'search_homes_test',
      arguments: { locations: [{ city: 'Seattle', state: 'WA' }], listing_type: 'sale', bedrooms: { min: 3 }, mentioned_protected_characteristics: [] }
    })
    expect(result.isError).toBeFalsy()
    expect((result.structuredContent as { total_found: number }).total_found).toBe(10)

    const bad = await client.callTool({
      name: 'search_homes_test',
      arguments: { locations: [{ city: 'Seattle', state: 'WA' }], listing_type: 'sale', price_stretch_max: 5, mentioned_protected_characteristics: [] }
    })
    expect(bad.isError).toBe(true)
    expect(JSON.stringify(bad.content)).toContain('price_stretch_max needs price.max')
    await client.close()
  })
})
