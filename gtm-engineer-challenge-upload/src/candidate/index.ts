/**
 * GTM Engineer Challenge - entry point.
 *
 *   npm run challenge     starts the AE co-pilot web app on http://localhost:3002
 *                         (starts the mock CRM on :3001 too, if it isn't already running)
 *   npm run brief         prints the deterministic ranking (no LLM) and writes out/book.json
 *
 * Layout:
 *   src/engine/crm.ts        CRM HTTP client (pagination, retries, missing fields)
 *   src/engine/analytics.ts  analytics SQLite reader (production, non-NFR usage; contracts; alerts; keys)
 *   src/engine/match.ts      CRM ↔ analytics join with confidence labels
 *   src/engine/book.ts       fact sheets, signals, scoring matrix, confidence
 *   src/engine/views.ts      the slices of the book the chat answers from
 *   src/chat.ts              router + grounded answer prompts (Corti Models via lib/corti.ts)
 *   src/server.ts, src/ui/   web app
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../server.ts";

export async function run(): Promise<void> {
  await startServer();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  run().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
