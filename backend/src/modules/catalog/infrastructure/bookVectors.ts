import { embedder as defaultEmbedder } from "../../../infrastructure/embedder";
import { sql } from "../../../infrastructure/postgres";
import { inTransaction } from "../../../infrastructure/transaction";
import type { Embedder } from "../../../shared/Embedder";
import type { CatalogDb, CatalogIntegration } from "../domain/CatalogIntegration";

/**
 * Vetores dos livros no próprio Postgres, com pgvector. Cada livro tem uma linha
 * com o texto indexado e o vetor; o índice HNSW acha os vizinhos mais próximos de
 * uma consulta. Tudo aqui é derivado de `livros`: pode ser apagado e reconstruído.
 */
export type IndexResult = { indexed: number; removed: number };

export type KnnHit = { id: number; distance: number };

/** O formato de texto do pgvector: "[0.9,0.1,0]". O `::vector` do SQL converte. */
function vectorText(vector: Float32Array): string {
  return `[${Array.from(vector).join(",")}]`;
}

/** O id do embedder que criou a tabela fica no comentário dela. Sem tabela, null. */
async function storedModel(db: CatalogDb): Promise<string | null> {
  const [row] = await db`SELECT obj_description(to_regclass('livros_vetores'), 'pg_class') AS model` as { model: string | null }[];
  return row!.model;
}

/**
 * Garante que a tabela existe para este embedder e diz se precisou criá-la.
 * Vetores de outro modelo não se comparam com os deste: trocar de modelo apaga a
 * tabela e começa de novo, com a dimensão nova.
 */
export async function ensureBookVectors(embedder: Embedder): Promise<boolean> {
  if (await storedModel(sql) === embedder.id) return false;
  // DDL não aceita parâmetro: o N vai escrito direto no SQL, então só passa um inteiro
  if (!Number.isInteger(embedder.dimensions) || embedder.dimensions < 1) {
    throw new Error(`Dimensão inválida para os vetores dos livros: ${embedder.dimensions}`);
  }
  return await inTransaction(async (tx) => {
    // outra chamada pode ter criado a tabela enquanto esta esperava o lock
    if (await storedModel(tx) === embedder.id) return false;
    await tx`DROP TABLE IF EXISTS livros_vetores`;
    // CASCADE: o DELETE FROM livros leva o vetor junto, na mesma transação, e não sobram órfãos
    await tx.unsafe(`
      CREATE TABLE livros_vetores (
        livro_id INTEGER PRIMARY KEY REFERENCES livros(id) ON DELETE CASCADE,
        texto TEXT NOT NULL,
        embedding vector(${embedder.dimensions}) NOT NULL
      )
    `);
    await tx`CREATE INDEX livros_vetores_embedding_idx ON livros_vetores USING hnsw (embedding vector_cosine_ops)`;
    await tx.unsafe(`COMMENT ON TABLE livros_vetores IS '${embedder.id.replaceAll("'", "''")}'`);
    return true;
  });
}

/** O que o modelo lê de cada livro: o título e, para dar contexto, o autor. */
function indexText(title: string, authorName: string | undefined): string {
  return authorName ? `${title} — ${authorName}` : title;
}

async function syncIds(ids: number[], integration: CatalogIntegration, embedder: Embedder | null): Promise<IndexResult & { created: boolean }> {
  const result = { indexed: 0, removed: 0, created: false };
  const unique = [...new Set(ids)];
  if (unique.length === 0 || !embedder) return result;
  const rows = await sql`SELECT id, titulo AS title, autor_id AS "authorId" FROM livros WHERE id IN ${sql(unique)}` as { id: number; title: string; authorId: number }[];
  if (rows.length === 0) return result;

  result.created = await ensureBookVectors(embedder);
  const stored = await sql`SELECT livro_id AS id, texto AS text FROM livros_vetores WHERE livro_id IN ${sql(rows.map((row) => row.id))}` as { id: number; text: string }[];
  const storedTexts = new Map(stored.map((row) => [row.id, row.text]));
  const pending: { id: number; text: string }[] = [];
  for (const row of rows) {
    const text = indexText(row.title, (await integration.author(sql, row.authorId))?.name);
    // só paga o embedding quando o texto mudou: a dimensão a própria coluna garante
    if (storedTexts.get(row.id) !== text) pending.push({ id: row.id, text });
  }
  if (pending.length === 0) return result;

  const vectors = await embedder.embed(pending.map((item) => item.text), "document");
  for (const [i, item] of pending.entries()) {
    await sql`
      INSERT INTO livros_vetores (livro_id, texto, embedding)
      VALUES (${item.id}, ${item.text}, ${vectorText(vectors[i]!)}::vector)
      ON CONFLICT (livro_id) DO UPDATE SET texto = EXCLUDED.texto, embedding = EXCLUDED.embedding
    `;
  }
  result.indexed = pending.length;
  return result;
}

/**
 * Atualiza os vetores destes livros, depois do COMMIT e nunca dentro dele: a
 * chamada ao Gemini seguraria o lock de escrita. Nunca lança: sem Gemini o livro
 * fica sem vetor até a próxima reconciliação, e a escrita já aconteceu.
 */
export async function syncBookIndex(ids: number[], integration: CatalogIntegration, embedder: Embedder | null = defaultEmbedder): Promise<IndexResult> {
  try {
    const { created, ...result } = await syncIds(ids, integration, embedder);
    // tabela nova (modelo trocado): os outros livros também precisam de vetor
    if (created) void reconcileBookIndex(integration, embedder);
    return result;
  } catch (error) {
    console.warn("Índice semântico indisponível:", (error as Error).message);
    return { indexed: 0, removed: 0 };
  }
}

const reconciling = new Map<string, Promise<IndexResult>>();

async function reconcileAll(integration: CatalogIntegration, embedder: Embedder | null): Promise<IndexResult> {
  try {
    const rows = await sql`SELECT id FROM livros` as { id: number }[];
    const { created, ...result } = await syncIds(rows.map((row) => row.id), integration, embedder);
    return result;
  } catch (error) {
    console.warn("Índice semântico indisponível:", (error as Error).message);
    return { indexed: 0, removed: 0 };
  }
}

/**
 * Dá vetor aos livros que não têm, ou cujo texto mudou. Quem chega com uma
 * reconciliação do mesmo embedder em andamento espera por ela, em vez de pagar
 * o embedding dos mesmos livros duas vezes.
 */
export function reconcileBookIndex(integration: CatalogIntegration, embedder: Embedder | null = defaultEmbedder): Promise<IndexResult> {
  const key = embedder?.id ?? "";
  const running = reconciling.get(key);
  if (running) return running;
  const reconciliation = reconcileAll(integration, embedder).finally(() => reconciling.delete(key));
  reconciling.set(key, reconciliation);
  return reconciliation;
}

/** O nome do autor faz parte do texto indexado: renomeá-lo reindexa os livros dele. */
export async function syncAuthorBookIndex(authorId: number, integration: CatalogIntegration): Promise<void> {
  try {
    const rows = await sql`SELECT id FROM livros WHERE autor_id = ${authorId}` as { id: number }[];
    await syncBookIndex(rows.map((row) => row.id), integration);
  } catch (error) {
    console.warn("Índice semântico indisponível:", (error as Error).message);
  }
}

/**
 * Os `limit` livros mais próximos do vetor, do mais perto para o mais longe. O
 * ORDER BY usa a mesma expressão do índice (<=> com vector_cosine_ops), senão o
 * HNSW fica de fora e o Postgres lê a tabela inteira.
 */
export async function knnSearch(vector: Float32Array, limit: number): Promise<KnnHit[]> {
  const query = vectorText(vector);
  return await sql`
    SELECT livro_id AS id, embedding <=> ${query}::vector AS distance
    FROM livros_vetores
    ORDER BY embedding <=> ${query}::vector
    LIMIT ${limit}
  ` as KnnHit[];
}
