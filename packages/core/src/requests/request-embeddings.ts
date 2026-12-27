import { createHash } from "node:crypto";

import { and, desc, eq, isNull, ne, or, type SQL, sql } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { requestEmbeddings, requests } from "../db/schema.ts";
import type { Embedder } from "../knowledge/embedder.ts";

// Vectors computed at once: the first comparison with many open requests does not ask the model for
// all of them. The next ones go on with the rest.
const embeddedAtOnce = 64;

// Computes the vectors that are missing, or older than the title or the summary, for the most
// recent requests of a condition.
export async function embedRequests(
  db: Database,
  embedder: Embedder,
  where: SQL | undefined,
): Promise<void> {
  const text = sql<string>`concat_ws(E'\n', ${requests.title}, ${requests.summary})`;
  const rows = await db
    .select({ id: requests.id, text })
    .from(requests)
    .leftJoin(requestEmbeddings, eq(requestEmbeddings.requestId, requests.id))
    .where(
      and(
        where,
        or(
          isNull(requestEmbeddings.requestId),
          ne(requestEmbeddings.embeddingModel, embedder.model),
          ne(requestEmbeddings.textHash, sql`md5(${text})`),
        ),
      ),
    )
    .orderBy(desc(requests.number))
    .limit(embeddedAtOnce);
  if (rows.length === 0) {
    return;
  }
  const vectors = await embedder.embed(
    rows.map((row) => row.text),
    "document",
  );
  await db
    .insert(requestEmbeddings)
    .values(
      rows.map((row, index) => ({
        requestId: row.id,
        embeddingModel: embedder.model,
        textHash: createHash("md5").update(row.text).digest("hex"),
        embedding: vectors[index] ?? [],
      })),
    )
    .onConflictDoUpdate({
      target: requestEmbeddings.requestId,
      set: {
        embeddingModel: sql`excluded.embedding_model`,
        textHash: sql`excluded.text_hash`,
        embedding: sql`excluded.embedding`,
      },
    });
}
