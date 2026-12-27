import { and, asc, cosineDistance, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import type { ModelProvider } from "../classification/model.ts";
import type { Database } from "../db/client.ts";
import { knowledgeArticles, projects } from "../db/schema.ts";
import { cutMark, cutText } from "../messages/inbox.ts";
import type { Actor } from "../requests/turn.ts";
import type { Embedder } from "./embedder.ts";

// A long article mixes subjects and matches each question less well: its author splits it.
const maxArticleLength = 8000;

export const articleInput = z.object({
  projectKey: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][A-Z0-9]{1,9}$/),
  source: z.string().trim().min(1).max(500),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(maxArticleLength),
});

export type ArticleInput = z.infer<typeof articleInput>;

// Articles given to the agent for a question: enough to hold the answer when the best match is
// second or third, as measured in decision 010, and few enough to keep the prompt short.
export const knowledgeResultCount = 3;

// Characters of the articles given for a question, all together. The longest article is given whole,
// and takes about 2100 tokens (decision 010): three of them would fill the window of Ollama
// (modelContextTokens) and push the message out of it. A larger window holds the three.
export const knowledgeLengthOf = (provider: ModelProvider): number =>
  provider === "ollama" ? maxArticleLength : knowledgeResultCount * maxArticleLength;

// The beginning of an article is only worth giving from this length.
const shortestExtract = 500;

export interface KnowledgeHit {
  project: string;
  title: string;
  body: string;
  // Cosine similarity, from 0 to 1. It ranks the articles but does not tell whether one answers.
  relevance: number;
}

// Adds an article to a project, or updates the article that came from the same source.
export async function saveArticle(
  db: Database,
  embedder: Embedder,
  input: ArticleInput,
): Promise<void> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.key, input.projectKey));
  if (project === undefined) {
    throw new Error(`Unknown project ${input.projectKey}`);
  }
  const [embedding] = await embedder.embed([`${input.title}\n${input.body}`], "document");
  if (embedding === undefined) {
    throw new Error("The embedding model returned no vector");
  }
  const values = {
    title: input.title,
    body: input.body,
    embeddingModel: embedder.model,
    embedding,
  };
  await db
    .insert(knowledgeArticles)
    .values({ projectId: project.id, source: input.source, ...values })
    .onConflictDoUpdate({
      target: [knowledgeArticles.projectId, knowledgeArticles.source],
      set: values,
    });
}

export interface ArticleRow {
  project: string;
  source: string;
  title: string;
}

export function listArticles(db: Database): Promise<ArticleRow[]> {
  return db
    .select({
      project: projects.key,
      source: knowledgeArticles.source,
      title: knowledgeArticles.title,
    })
    .from(knowledgeArticles)
    .innerJoin(projects, eq(projects.id, knowledgeArticles.projectId))
    .orderBy(asc(projects.key), asc(knowledgeArticles.source));
}

// Removes the article that came from a source, such as one that is out of date: the agent no longer
// answers from it. False when there is none. Only the owner of the database may delete an article.
export async function removeArticle(db: Database, source: string): Promise<boolean> {
  const removed = await db
    .delete(knowledgeArticles)
    .where(eq(knowledgeArticles.source, source))
    .returning({ id: knowledgeArticles.id });
  return removed.length > 0;
}

// The articles closest in meaning to a question, among the projects the sender works on. Anyone
// else, such as an unverified sender, reads none.
export async function searchKnowledge(
  db: Database,
  embedder: Embedder,
  actor: Actor,
  question: string,
  maxLength = maxArticleLength,
): Promise<KnowledgeHit[]> {
  if (actor.kind === "anonymous" || actor.projectIds.length === 0) {
    return [];
  }
  const [vector] = await embedder.embed([question], "query");
  if (vector === undefined) {
    throw new Error("The embedding model returned no vector");
  }
  const distance = cosineDistance(knowledgeArticles.embedding, vector);
  // The HNSW index returns a fixed number of nearest articles before the filter on the projects:
  // with the articles of many other projects, those of the sender could all be left out. The
  // iterative scan of pgvector 0.8 goes on until enough articles pass the filter, in exact order.
  const rows = await db.transaction(async (tx) => {
    await tx.execute(sql`set local hnsw.iterative_scan = strict_order`);
    return tx
      .select({
        project: projects.key,
        title: knowledgeArticles.title,
        body: knowledgeArticles.body,
        distance: sql<number>`${distance}`.mapWith(Number),
      })
      .from(knowledgeArticles)
      .innerJoin(projects, eq(projects.id, knowledgeArticles.projectId))
      .where(
        and(
          inArray(knowledgeArticles.projectId, actor.projectIds),
          eq(knowledgeArticles.embeddingModel, embedder.model),
        ),
      )
      .orderBy(asc(distance))
      .limit(knowledgeResultCount);
  });
  return withinLength(
    rows.map((row) => ({
      project: row.project,
      title: row.title,
      body: row.body,
      relevance: Math.round((1 - row.distance) * 1000) / 1000,
    })),
    maxLength,
  );
}

// The beginning of a text, cut between two words: half a link would lead to another page.
function beginningOf(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  const end = text.slice(0, maxLength - cutMark.length + 1).search(/\s\S*$/);
  return end === -1 ? cutText(text, maxLength) : `${text.slice(0, end)}${cutMark}`;
}

// The best articles first, whole as long as they fit, then the beginning of the next one.
function withinLength(hits: KnowledgeHit[], maxLength: number): KnowledgeHit[] {
  const given: KnowledgeHit[] = [];
  let left = maxLength;
  for (const hit of hits) {
    if (hit.body.length > left && left < shortestExtract) {
      break;
    }
    const body = beginningOf(hit.body, left);
    given.push({ ...hit, body });
    left -= body.length;
  }
  return given;
}
