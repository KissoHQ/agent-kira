import { createHash } from "node:crypto";

import { and, desc, eq, isNull, ne, or, type SQL, sql } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { requestEmbeddings, requests } from "../db/schema.ts";
import type { Embedder } from "../knowledge/embedder.ts";

// Vectors asked from the model in one call, and stored before the next one: a call that takes too long
// loses only its own.
const embeddedAtOnce = 16;
// How far one comparison goes when many vectors are missing, such as the first time: the answer to the
// sender waits for it. The next ones go on with the rest.
const maxCalls = 4;
const maxDurationMs = 20_000;

const text = sql<string>`concat_ws(E'\n', ${requests.title}, ${requests.summary})`;

// Computes the vectors that are missing, or older than the title or the summary, for the most
// recent requests of a condition.
export async function embedRequests(
  db: Database,
  embedder: Embedder,
  where: SQL | undefined,
): Promise<void> {
  const startedAt = Date.now();
  for (let call = 0; call < maxCalls && Date.now() - startedAt < maxDurationMs; call += 1) {
    // One call at a time: a model on this machine answers one at a time.
    // oxlint-disable-next-line no-await-in-loop
    if ((await embedSome(db, embedder, where)) < embeddedAtOnce) {
      return;
    }
  }
}

async function embedSome(
  db: Database,
  embedder: Embedder,
  where: SQL | undefined,
): Promise<number> {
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
  if (rows.length > 0) {
    const vectors = await embedder.embed(
      rows.map((row) => row.text),
      "document",
    );
    await store(
      db,
      embedder.model,
      rows.map((row, index) => ({
        id: row.id,
        hash: createHash("md5").update(row.text).digest("hex"),
        embedding: JSON.stringify(vectors[index] ?? []),
      })),
    );
  }
  return rows.length;
}

// Stores the vectors of the texts that did not change while the model read them. The requests are
// locked meanwhile, so the vector of a text being erased is never written back.
async function store(
  db: Database,
  model: string,
  computed: { id: string; hash: string; embedding: string }[],
): Promise<void> {
  await db.execute(sql`
    insert into ${requestEmbeddings} (request_id, embedding_model, text_hash, embedding)
    select ${requests.id}, ${model}, computed.hash, computed.embedding::vector
    from ${requests}
    join jsonb_to_recordset(${JSON.stringify(computed)}::jsonb)
      as computed (id uuid, hash text, embedding text) on computed.id = ${requests.id}
    where md5(${text}) = computed.hash
    order by ${requests.number}
    for share of ${requests}
    on conflict (request_id) do update set
      embedding_model = excluded.embedding_model, text_hash = excluded.text_hash,
      embedding = excluded.embedding, updated_at = now()
  `);
}
