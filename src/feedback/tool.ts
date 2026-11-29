import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { allowFeedback, insertFeedback, markNotified, type RequestMeta } from "./store.js";
import { formatFeedbackMessage, sendTelegram, telegramConfigured } from "./telegram.js";

export const CATEGORIES = [
  "wrong_data",       // figures/fields differ from the source or the official form
  "missing_data",     // a company, year, form or line is absent
  "bug",              // a tool errors out or behaves inconsistently
  "slow",             // a call is too slow or times out
  "unclear",          // tool descriptions / codes / output are hard to interpret
  "feature_request",  // a new tool, filter, output or report is needed
  "other",
] as const;

export const SEVERITIES = ["blocker", "major", "minor", "suggestion"] as const;

const DESCRIPTION = `Send a problem report or improvement request about THIS MCP server to its developers.

When to use: the user says results are wrong, missing, slow or confusing, or asks for something the tools cannot do; or you hit such a problem yourself while helping them. You may suggest sending a report, but call this tool ONLY after the user explicitly agreed, and set user_consent=true only then. Before calling, show the user the title and proposed_change you are about to send.

Write it as a developer-ready spec, not a complaint. The developers see only this report, not your conversation, so it must be self-contained and reproducible:
- steps: the actual tool calls you made, with their real arguments and a short excerpt of what came back (the part that is wrong).
- expected vs actual: concrete values (e.g. "a2000 = 54153003, the source XML says 54 153 003", "company 31316718 not in top 5 for query 'нова пошта'").
- affected: ЄДРПОУ codes, filing_ids, form codes, years involved.
- proposed_change: what exactly should change (new parameter, different ranking, extra field, new tool, fixed mapping...).
- example: a concrete example of the desired behaviour — the call you would like to make and the output you would like to get.
Do not include personal data about the user (names, emails, phone numbers, private documents) unless the user explicitly asks you to pass along a contact for follow-up; then put it only in contact. Write the text fields in the language of the conversation.

Example (abridged): {category:"feature_request", severity:"major", title:"get_filing_data should return line names, not only codes",
 goal:"Show the user the 2025 balance of Нова Пошта as a readable table", expected:"Each value labelled, e.g. a1300 → 'Баланс (актив), на початок'",
 actual:"Only raw codes a1300, b1300 ...; the user cannot tell what they mean",
 steps:[{tool:"get_filing_data", arguments:{filing_id:11036}, result_excerpt:"{\\"values\\":{\\"a1300\\":\\"31585793\\",\\"b1300\\":\\"33824079\\"}}"}],
 affected:{tools:["get_filing_data"], edrpou:["31316718"], filing_ids:[11036], form_codes:["S0100115"], years:["2025"]},
 proposed_change:"Add optional labels=true that adds {line, column, name, column_name} per value using the НП(С)БО 1 form",
 example:"get_filing_data({filing_id:11036, labels:true}) → [{code:'a1300', line:'1300', name:'Баланс', column:'На початок звітного періоду', value:'31585793'}]",
 user_consent:true}

Returns the report id. Reports are reviewed by the developers; there is no reply channel unless contact is given.`;

const text = (max: number) => z.string().trim().min(1).max(max);

export function registerFeedbackTool(server: McpServer, meta: RequestMeta): void {
  server.registerTool(
    "submit_feedback",
    {
      title: "Report a problem or request a feature",
      description: DESCRIPTION,
      inputSchema: {
        user_consent: z.literal(true).describe("Must be true: the user explicitly agreed to send this report"),
        category: z.enum(CATEGORIES),
        severity: z.enum(SEVERITIES).describe("blocker = cannot get the answer at all; major = wrong or misleading result; minor = inconvenience; suggestion = nice to have"),
        title: text(200).describe("One line, like an issue title"),
        goal: text(2000).describe("What the user was trying to find out or do"),
        expected: text(4000).describe("What should have happened, with concrete values"),
        actual: text(4000).describe("What happened instead, with concrete values or error text"),
        steps: z
          .array(
            z.object({
              tool: z.string().trim().min(1).max(100),
              arguments: z.record(z.string(), z.unknown()).optional(),
              result_excerpt: z.string().max(4000).optional().describe("Relevant part of the response, trimmed"),
            }),
          )
          .max(30)
          .default([])
          .describe("Tool calls that reproduce the problem, in order"),
        affected: z
          .object({
            tools: z.array(z.string().max(100)).max(20).optional(),
            edrpou: z.array(z.string().max(12)).max(50).optional(),
            filing_ids: z.array(z.number().int()).max(50).optional(),
            form_codes: z.array(z.string().max(12)).max(20).optional(),
            years: z.array(z.string().max(4)).max(20).optional(),
          })
          .default({}),
        proposed_change: text(4000).describe("What exactly should change"),
        example: text(4000).describe("Concrete desired call and output"),
        user_quote: z.string().trim().max(2000).optional().describe("The user's own words about the problem, if helpful"),
        language: z.string().trim().max(10).optional().describe("Conversation language, e.g. uk, ru, en"),
        contact: z.string().trim().max(200).optional().describe("Only if the user explicitly asked to be contacted"),
        client_app: z.string().trim().max(100).optional().describe("Your client application, e.g. Claude Desktop, Cursor"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args): Promise<CallToolResult> => {
      if (!allowFeedback(meta.ip)) {
        return { isError: true, content: [{ type: "text", text: "Too many reports from this address in the last hour; please try later." }] };
      }
      const { user_consent: _consent, ...input } = args;
      let id: number;
      try {
        id = await insertFeedback(input, meta);
      } catch (err) {
        console.error("[feedback] insert failed", err);
        return { isError: true, content: [{ type: "text", text: "Could not save the report right now; please try again later." }] };
      }
      if (telegramConfigured()) {
        // Don't make the client wait on Telegram; record the outcome for the triage CLI.
        void sendTelegram(formatFeedbackMessage(id, input)).then((error) =>
          markNotified(id, error).catch((e) => console.error("[feedback] markNotified failed", e)),
        );
      }
      return {
        content: [{ type: "text", text: JSON.stringify({ id, status: "received", message: `Thank you! Report #${id} was passed to the developers.` }) }],
      };
    },
  );
}
