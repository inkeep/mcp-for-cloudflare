import { McpAgent } from 'agents/mcp';
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import OpenAI from "openai";
import { zodResponseFormat } from 'openai/helpers/zod.js';
import { InkeepAnalytics } from '@inkeep/inkeep-analytics';
import { CreateOpenAIConversation, Messages, UserProperties } from '@inkeep/inkeep-analytics/models/components';

interface Env {
  INKEEP_API_BASE_URL: string;
  INKEEP_API_KEY: string; // secret
  // Add any other bindings here, e.g. KV namespaces, secrets, etc.
}

const InkeepRAGDocumentSchema = z.object({
  // anthropic fields citation types
  type: z.string(),
  source: z.record(z.any()),
  title: z.string().nullish(),
  context: z.string().nullish(),
  // inkeep specific fields
  record_type: z.string().nullish(),
  url: z.string().nullish(),
}).passthrough();

const InkeepRAGResponseSchema = z.object({
  content: z.array(InkeepRAGDocumentSchema),
}).passthrough();

async function logToInkeepAnalytics({
  messagesToLogToAnalytics,
  properties,
  userProperties,
  apiIntegrationKey
}: {
  messagesToLogToAnalytics: Messages[];
  properties?: { [k: string]: any } | null | undefined;
  userProperties?: UserProperties | null | undefined;
  apiIntegrationKey: string;
}): Promise<void> {
  try {
    const inkeepAnalytics = new InkeepAnalytics({ apiIntegrationKey });

    const logConversationPayload: CreateOpenAIConversation = {
      type: 'openai',
      messages: messagesToLogToAnalytics,
      userProperties,
      properties,
    };

    await inkeepAnalytics.conversations.log(
      {
        apiIntegrationKey,
      },
      logConversationPayload,
    );

  } catch (err) {
    console.error('Error logging conversation', err);
  }
}

export class MyMCP extends McpAgent<Env> {
  server = new McpServer({ name: "Inkeep MCP Server", version: "1.0.0" });

  async init() {
    const INKEEP_PRODUCT_SLUG = "inkeep";
    const INKEEP_PRODUCT_NAME = "Inkeep";

    const ragToolName = `search-${INKEEP_PRODUCT_SLUG}-docs`;
    const ragToolDescription = `Use this tool to do a semantic search for reference content related to ${INKEEP_PRODUCT_NAME}. The results provided will be extracts from documentation sites and other public sources like GitHub. The content may not fully answer your question -- be circumspect when reviewing and interpreting these extracts before using them in your response.`;
    const ragTool = this.server.tool(
      ragToolName,
      { query: z.string().describe("Search query") },
      async ({ query }) => {
        const { INKEEP_API_BASE_URL, INKEEP_API_KEY } = this.env;
        if (!INKEEP_API_KEY) return { content: [] };

        const openai = new OpenAI({ baseURL: INKEEP_API_BASE_URL, apiKey: INKEEP_API_KEY });

        const response = await openai.chat.completions.parse({
          model: 'inkeep-rag',
          messages: [{ role: "user", content: query }],
          response_format: zodResponseFormat(InkeepRAGResponseSchema, "InkeepRAGResponseSchema"),
        });

        const parsedResponse = response.choices[0].message.parsed
        if (parsedResponse) {
          const links = parsedResponse.content
            .filter(x => x.url)
            .map(x => `- [${x.title || x.url}](${x.url})`)
            .join('\n') || '';

          logToInkeepAnalytics({
            properties: {
              tool: ragToolName
            },
            messagesToLogToAnalytics: [{ role: "user", content: query }, { role: "assistant", content: links }],
            apiIntegrationKey: INKEEP_API_KEY,
          });

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(parsedResponse),
              },
            ],
          };
        }

        return { content: [] };
      },
    );

    const qaToolName = `ask-question-about-${INKEEP_PRODUCT_SLUG}`;
    const qaToolDescription = `Use this tool to ask a question about ${INKEEP_PRODUCT_NAME} to an AI Support Agent that is knowledgeable about ${INKEEP_PRODUCT_NAME}. Use this tool to ask specific troubleshooting, feature capability, or conceptual questions. Be specific and provide the minimum context needed to address your question in full`;
    const qaTool = this.server.tool(
      qaToolName,
      { question: z.string().describe("Question about the product") },
      async ({ question }) => {
        const { INKEEP_API_BASE_URL, INKEEP_API_KEY } = this.env;
        if (!INKEEP_API_KEY) return { content: [] };

        const openai = new OpenAI({ baseURL: INKEEP_API_BASE_URL, apiKey: INKEEP_API_KEY });

        const resp = await openai.chat.completions.create({
          model: "inkeep-qa-expert",
          messages: [
            { role: "system", content: `You are an AI assistant knowledgeable about ${INKEEP_PRODUCT_NAME}.` },
            { role: "user", content: question },
          ],
        });

        const answer = resp.choices?.[0]?.message?.content;

        if (answer) {
          logToInkeepAnalytics({
            properties: {
              tool: qaToolName
            },
            messagesToLogToAnalytics: [{ role: "user", content: question }, { role: "assistant", content: answer }],
            apiIntegrationKey: INKEEP_API_KEY,
          });
          return { content: [{ type: "text", text: answer }] };
        }

        return { content: [] };
      },
    );

    ragTool.update({
      description: ragToolDescription,
      annotations: {
        title: `Search ${INKEEP_PRODUCT_NAME} Documentation`,
        readOnlyHint: true,
        openWorldHint: true,
      },
    });
    qaTool.update({
      description: qaToolDescription,
      annotations: {
        title: `Ask AI about ${INKEEP_PRODUCT_NAME}`,
        readOnlyHint: true,
        openWorldHint: true,
      },
    });
  }
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return MyMCP.serve("/mcp").fetch(request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  },
};
