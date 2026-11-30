import { embedder as defaultEmbedder } from "../../../infrastructure/embedder";
import { sql } from "../../../infrastructure/postgres";
import type { Embedder } from "../../../shared/Embedder";
import type { CatalogIntegration } from "../domain/CatalogIntegration";

/**
 * Armazena os vetores dos livros no PostgreSQL por meio do pgvector.
 * Cada registro contém o identificador do livro, o texto utilizado na
 * indexação e seu respectivo embedding. O índice HNSW utiliza a distância
 * cosseno para localizar conteúdos semelhantes. A exclusão de um livro
 * também remove automaticamente seu vetor por meio do ON DELETE CASCADE.
 */
const TABLE = "livros_vetores";

/** Controla o acesso à criação da tabela para evitar operações simultâneas. */
const ENSURE_LOCK = 22002;

/** Limite máximo de dimensões aceito pelo índice HNSW do pgvector. */
const MAX_DIMENSIONS = 2000;

export type IndexResult = { indexed: number; removed: number };
export type KnnHit = { id: number; distance: number };

/** Converte o vetor para o formato reconhecido pelo PostgreSQL. */
function toPgvector(vector: Float32Array): string {
  return `[${Array.from(vector).join(",")}]`;
}

/** Prepara uma string para utilização como literal em comandos SQL. */
function quoteLiteral(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

/**
 * Verifica se a tabela está configurada para o modelo informado.
 * Essa informação fica registrada nos metadados da tabela. Caso o modelo
 * seja diferente do utilizado anteriormente, a estrutura é recriada para
 * garantir que todos os vetores tenham a mesma dimensão e sejam compatíveis.
 */
export async function ensureBookVectors(embedder: Embedder): Promise<boolean> {
  const model = async (db: typeof sql) => {
    const [row] = await db`SELECT obj_description(to_regclass(${TABLE}), 'pg_class') AS model` as { model: string | null }[];
    return row?.model ?? null;
  };
  if (await model(sql) === embedder.id) return false;

  const n = embedder.dimensions;
  if (!Number.isInteger(n) || n < 1 || n > MAX_DIMENSIONS) throw new Error(`Dimensão inválida: ${n}`);

  return await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${ENSURE_LOCK})`;
    // Confere novamente se outra execução já realizou a alteração enquanto esta aguardava.
    if (await model(tx) === embedder.id) return false;
    // Como comandos DDL não aceitam parâmetros, a dimensão validada é inserida diretamente no comando.
    await tx.unsafe(`DROP TABLE IF EXISTS ${TABLE}`);
    await tx.unsafe(`
      CREATE TABLE ${TABLE} (
        livro_id INTEGER PRIMARY KEY REFERENCES livros(id) ON DELETE CASCADE,
        texto TEXT NOT NULL,
        embedding vector(${n}) NOT NULL
      )`);
    await tx.unsafe(`CREATE INDEX ${TABLE}_embedding_idx ON ${TABLE} USING hnsw (embedding vector_cosine_ops)`);
    await tx.unsafe(`COMMENT ON TABLE ${TABLE} IS ${quoteLiteral(embedder.id)}`);
    return true;
  }) as boolean;
}

/** Monta o conteúdo que será utilizado para representar cada livro no índice. */
function indexText(title: string, authorName: string | undefined): string {
  return authorName ? `${title} — ${authorName}` : title;
}

async function syncIds(ids: number[], integration: CatalogIntegration, embedder: Embedder | null): Promise<IndexResult & { created: boolean }> {
  const result = { indexed: 0, removed: 0, created: false };
  const unique = [...new Set(ids)];
  // Ignora identificadores repetidos e operações sem um embedder disponível.
  if (unique.length === 0 || !embedder) return result;

  result.created = await ensureBookVectors(embedder);
  const rows = await sql`SELECT id, titulo AS title, autor_id AS "authorId" FROM livros WHERE id IN ${sql(unique)}` as { id: number; title: string; authorId: number }[];
  if (rows.length === 0) return result;

  // Recupera os textos já registrados para identificar quais precisam de atualização.
  const stored = await sql`SELECT livro_id AS id, texto AS text FROM livros_vetores WHERE livro_id IN ${sql(rows.map((row) => row.id))}` as { id: number; text: string }[];
  const storedText = new Map(stored.map((row) => [row.id, row.text]));

  const pending: { id: number; text: string }[] = [];
  for (const row of rows) {
    const text = indexText(row.title, (await integration.author(sql, row.authorId))?.name);
    // Inclui na fila apenas os livros novos ou que tiveram seu conteúdo alterado.
    if (storedText.get(row.id) !== text) pending.push({ id: row.id, text });
  }
  if (pending.length === 0) return result;

  const vectors = await embedder.embed(pending.map((item) => item.text), "document");
  for (const [i, item] of pending.entries()) {
    await sql`
      INSERT INTO livros_vetores (livro_id, texto, embedding)
      VALUES (${item.id}, ${item.text}, ${toPgvector(vectors[i]!)}::vector)
      ON CONFLICT (livro_id) DO UPDATE SET texto = EXCLUDED.texto, embedding = EXCLUDED.embedding
    `;
  }
  result.indexed = pending.length;
  return result;
}

/**
 * Realiza a atualização dos vetores após a confirmação da gravação do livro.
 * Caso o serviço de embeddings esteja indisponível, a operação não interfere
 * no cadastro. Os registros pendentes poderão ser processados posteriormente.
 */
export async function syncBookIndex(ids: number[], integration: CatalogIntegration, embedder: Embedder | null = defaultEmbedder): Promise<IndexResult> {
  try {
    const { created, ...result } = await syncIds(ids, integration, embedder);
    // Quando a tabela é recriada, inicia a atualização dos demais livros em segundo plano.
    if (created) void reconcileBookIndex(integration, embedder);
    return result;
  } catch (error) {
    console.warn("Índice semântico indisponível:", (error as Error).message);
    return { indexed: 0, removed: 0 };
  }
}

/**
 * Percorre os livros cadastrados para verificar a situação de seus vetores.
 * Registros ausentes ou com conteúdo modificado são atualizados, enquanto
 * aqueles que já estão sincronizados permanecem sem alterações.
 */
export async function reconcileBookIndex(integration: CatalogIntegration, embedder: Embedder | null = defaultEmbedder): Promise<IndexResult> {
  try {
    const ids = (await sql`SELECT id FROM livros` as { id: number }[]).map((row) => row.id);
    const { created, ...result } = await syncIds(ids, integration, embedder);
    return result;
  } catch (error) {
    console.warn("Índice semântico indisponível:", (error as Error).message);
    return { indexed: 0, removed: 0 };
  }
}

/** Atualiza os vetores dos livros relacionados ao autor cujo nome foi alterado. */
export async function syncAuthorBookIndex(authorId: number, integration: CatalogIntegration): Promise<void> {
  try {
    const rows = await sql`SELECT id FROM livros WHERE autor_id = ${authorId}` as { id: number }[];
    await syncBookIndex(rows.map((row) => row.id), integration);
  } catch (error) {
    console.warn("Índice semântico indisponível:", (error as Error).message);
  }
}

/**
 * Consulta os livros com maior proximidade em relação ao vetor recebido.
 * Os resultados são organizados pela distância cosseno em ordem crescente.
 * O uso de ORDER BY junto com LIMIT permite que o PostgreSQL aproveite
 * o índice HNSW para tornar a busca por conteúdos semelhantes mais eficiente.
 */
export async function knnSearch(vector: Float32Array, limit: number): Promise<KnnHit[]> {
  const query = toPgvector(vector);
  return await sql`
    SELECT livro_id AS id, embedding <=> ${query}::vector AS distance
    FROM livros_vetores
    ORDER BY embedding <=> ${query}::vector
    LIMIT ${limit}
  ` as KnnHit[];
}