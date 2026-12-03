import { embedder as defaultEmbedder } from "../../../infrastructure/embedder";
import { sql } from "../../../infrastructure/postgres";
import type { Embedder } from "../../../shared/Embedder";
import type { CatalogIntegration } from "../domain/CatalogIntegration";

export type IndexResult = { indexed: number; removed: number };
type BookTextRow = { id: number; title: string; authorId: number };
type IndexedBookRow = { bookId: number; text: string; model: string; dimensions: number };

function vectorLiteral(vector: Float32Array, dimensions: number): string {
  if (vector.length !== dimensions || !vector.every(Number.isFinite)) {
    throw new Error(`O embedder devolveu um vetor inválido; eram esperadas ${dimensions} dimensões`);
  }
  return `[${Array.from(vector).join(",")}]`;
}

function indexText(title: string, authorName: string | undefined): string {
  return authorName ? `${title} — ${authorName}` : title;
}

async function syncIds(
  ids: number[],
  integration: CatalogIntegration,
  embedder: Embedder | null,
): Promise<IndexResult> {
  const result = { indexed: 0, removed: 0 };
  let unique = [...new Set(ids)];
  if (unique.length === 0) return result;

  if (embedder) {
    const [differentModel] = await sql`
      SELECT livro_id FROM livros_vetores WHERE modelo <> ${embedder.id} LIMIT 1
    ` as { bookId: number }[];
    if (differentModel) {
      await sql`DELETE FROM livros_vetores`;
      unique = (await sql`SELECT id FROM livros` as { id: number }[]).map((row) => row.id);
    }
  }

  const books = await sql`
    SELECT id, titulo AS title, autor_id AS "authorId" FROM livros WHERE id IN ${sql(unique)}
  ` as BookTextRow[];

  const existingBookIds = new Set(books.map((book) => book.id));
  const missingIds = unique.filter((id) => !existingBookIds.has(id));
  if (missingIds.length > 0) {
    const removed = await sql`
      DELETE FROM livros_vetores WHERE livro_id IN ${sql(missingIds)} RETURNING livro_id
    ` as { bookId: number }[];
    result.removed = removed.length;
  }
  if (!embedder || books.length === 0) return result;

  const indexed = await sql`
    SELECT livro_id AS "bookId", texto AS text, modelo AS model, vector_dims(embedding) AS dimensions
    FROM livros_vetores WHERE livro_id IN ${sql(books.map((book) => book.id))}
  ` as IndexedBookRow[];
  const indexedById = new Map(indexed.map((book) => [book.bookId, book]));
  const pending: { id: number; text: string }[] = [];

  for (const book of books) {
    const text = indexText(book.title, (await integration.author(sql, book.authorId))?.name);
    const current = indexedById.get(book.id);
    if (current?.text !== text || current.model !== embedder.id || current.dimensions !== embedder.dimensions) {
      pending.push({ id: book.id, text });
    }
  }
  if (pending.length === 0) return result;

  const vectors = await embedder.embed(pending.map((item) => item.text), "document");
  if (vectors.length !== pending.length) {
    throw new Error(`O embedder devolveu ${vectors.length} vetores para ${pending.length} livros`);
  }
  for (const [i, item] of pending.entries()) {
    const vector = vectorLiteral(vectors[i]!, embedder.dimensions);
    await sql`
      INSERT INTO livros_vetores (livro_id, texto, modelo, embedding)
      VALUES (${item.id}, ${item.text}, ${embedder.id}, ${vector}::vector)
      ON CONFLICT (livro_id) DO UPDATE
      SET texto = EXCLUDED.texto, modelo = EXCLUDED.modelo, embedding = EXCLUDED.embedding
    `;
  }
  result.indexed = pending.length;
  return result;
}

/** Atualiza os vetores depois do COMMIT; falhas não revertem a escrita bibliográfica. */
export async function syncBookIndex(
  ids: number[],
  integration: CatalogIntegration,
  embedder: Embedder | null = defaultEmbedder,
): Promise<IndexResult> {
  try {
    return await syncIds(ids, integration, embedder);
  } catch (error) {
    console.warn("Índice semântico indisponível:", (error as Error).message);
    return { indexed: 0, removed: 0 };
  }
}

/** Recalcula o índice derivado a partir dos livros que ainda existem. */
export async function reconcileBookIndex(
  integration: CatalogIntegration,
  embedder: Embedder | null = defaultEmbedder,
): Promise<IndexResult> {
  try {
    const ids = (await sql`SELECT id FROM livros` as { id: number }[]).map((row) => row.id);
    return await syncIds(ids, integration, embedder);
  } catch (error) {
    console.warn("Índice semântico indisponível:", (error as Error).message);
    return { indexed: 0, removed: 0 };
  }
}

/** O nome do autor faz parte do texto indexado: renomeá-lo reindexa seus livros. */
export async function syncAuthorBookIndex(authorId: number, integration: CatalogIntegration): Promise<void> {
  try {
    const rows = await sql`SELECT id FROM livros WHERE autor_id = ${authorId}` as { id: number }[];
    await syncBookIndex(rows.map((row) => row.id), integration);
  } catch (error) {
    console.warn("Índice semântico indisponível:", (error as Error).message);
  }
}

export type KnnHit = { id: number; distance: number };

/** Busca os vizinhos por distância cosseno usando o índice HNSW do pgvector. */
export async function knnSearch(vector: Float32Array, model: string, limit: number, embedderDimensions: number): Promise<KnnHit[]> {
  const literal = vectorLiteral(vector, embedderDimensions);
  const rows = await sql`
    SELECT livro_id AS id, (embedding <=> ${literal}::vector)::float8 AS distance
    FROM livros_vetores
    WHERE modelo = ${model}
    ORDER BY embedding <=> ${literal}::vector
    LIMIT ${limit}
  ` as { id: number; distance: number | string }[];
  return rows.map((row) => ({ id: row.id, distance: Number(row.distance) }));
}
