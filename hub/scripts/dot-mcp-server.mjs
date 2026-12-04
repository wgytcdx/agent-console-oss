#!/usr/bin/env node
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {MCP_PROMPTS, MCP_RESOURCES, MCP_SERVER_INFO, MCP_TOOLS, executeMcpTool, handleJsonRpcMessage, startStdioMcpServer} from '../src/mcp-server.mjs'

export {MCP_PROMPTS, MCP_RESOURCES, MCP_SERVER_INFO, MCP_TOOLS, executeMcpTool, handleJsonRpcMessage}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  startStdioMcpServer({actor: 'dot'})
}
