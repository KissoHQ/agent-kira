// Removes help articles from the knowledge base, such as those that are out of date, by the source
// they were imported from. Without a source, lists the articles in place and removes nothing.
// It connects as the owner of the database (DATABASE_URL), the only one allowed to delete them.
// Usage: pnpm kb:remove
//        pnpm kb:remove PORTAL/factures.md [SHOP/remboursement.md ...]
import { parseArgs } from "node:util";

import { connectDatabase } from "../src/db/client.ts";
import { loadDatabaseEnv } from "../src/env.ts";
import { listArticles, removeArticle } from "../src/knowledge/articles.ts";

const { positionals: sources } = parseArgs({ allowPositionals: true });

const { db, close } = connectDatabase(loadDatabaseEnv().DATABASE_URL);
try {
  if (sources.length === 0) {
    const articles = await listArticles(db);
    for (const { project, source, title } of articles) {
      console.info(`${project}  ${source}  ${title}`);
    }
    console.info(`${articles.length} articles. Give the source of those to remove.`);
  }
  for (const source of sources) {
    // oxlint-disable-next-line no-await-in-loop
    if (await removeArticle(db, source)) {
      console.info(`Removed ${source}`);
    } else {
      console.error(`No article comes from ${source}`);
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await close();
}
