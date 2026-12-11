import { embedder as defaultEmbedder } from "../../../infrastructure/embedder";
import { sql } from "../../../infrastructure/postgres";
import { inTransaction } from "../../../infrastructure/transaction";
import type { Embedder } from "../../../shared/Embedder";
import type { CatalogIntegration } from "../domain/CatalogIntegration";

/**
 * Vetores dos livros no Postgres (pgvector). Uma linha por livro, com o texto
 * indexado e o vetor. Tudo aqui é derivado de `livros`: pode ser apagado e
 * reconstruído a qualquer momento. A chave estrangeira com ON DELETE CASCADE
 * apaga o vetor no mesmo DELETE do livro, então não existem órfãos.
 */
const TABLE = "livros_vetores"; // constante: nunca vem de entrada do usuário

export type IndexResult = { indexed: number; removed: number };
export type KnnHit = { id: number; distance: number };

/** O formato de texto do pgvector: "[0.9,0.1,0]". */
function toPgvector(vector: Float32Array): string {
    return `[${Array.from(vector).join(",")}]`;
}

/** O que o modelo lê de cada livro: o título e, para dar contexto, o autor. */
function indexText(title: string, authorName: string | undefined): string {
    return authorName ? `${title} — ${authorName}` : title;
}

/** O embedder que criou a tabela fica guardado no comentário dela. */
function modelMark(embedder: Embedder): string {
    return `${embedder.id}:${embedder.dimensions}`;
}

async function storedMark(): Promise<string | null> {
    const [row] = await sql`
    SELECT obj_description(to_regclass(${TABLE}::text)::oid, 'pg_class') AS mark
  ` as { mark: string | null }[];
    return row?.mark ?? null;
}

/**
 * Garante que a tabela e o índice HNSW existem para este embedder e diz se
 * precisou (re)criá-los. Vetores de outro modelo ou dimensão não se comparam:
 * trocar de embedder apaga a tabela e começa de novo.
 */
export async function ensureBookVectors(embedder: Embedder): Promise<boolean> {
    const dims = embedder.dimensions;
    // vector(N) não aceita parâmetro ($1), então N entra como texto: valide antes
    if (!Number.isInteger(dims) || dims <= 0) throw new Error(`Dimensão inválida: ${dims}`);
    const mark = modelMark(embedder);

    if (await storedMark() === mark) return false; // caminho rápido, sem lock

    return inTransaction(async (tx) => {
        // com o lock da transação, duas requisições não recriam a tabela ao mesmo tempo
        if (await storedMark() === mark) return false;
        await tx.unsafe(`DROP TABLE IF EXISTS ${TABLE}`);
        await tx.unsafe(`
      CREATE TABLE ${TABLE} (
        livro_id  INTEGER PRIMARY KEY REFERENCES livros(id) ON DELETE CASCADE,
        texto     TEXT NOT NULL,
        embedding vector(${dims}) NOT NULL
      )`);
        await tx.unsafe(`CREATE INDEX ${TABLE}_embedding_idx ON ${TABLE} USING hnsw (embedding vector_cosine_ops)`);
        await tx.unsafe(`COMMENT ON TABLE ${TABLE} IS '${mark.replaceAll("'", "''")}'`);
        return true;
    });
}

async function syncIds(ids: number[], integration: CatalogIntegration, embedder: Embedder | null): Promise<IndexResult & { created: boolean }> {
    const result = { indexed: 0, removed: 0, created: false };
    const unique = [...new Set(ids)];
    // sem embedder não há o que calcular; livro excluído já levou o vetor pelo CASCADE
    if (unique.length === 0 || !embedder) return result;

    const rows = await sql`SELECT id, titulo AS title, autor_id AS "authorId" FROM livros WHERE id IN ${sql(unique)}` as { id: number; title: string; authorId: number }[];
    if (rows.length === 0) return result;

    result.created = await ensureBookVectors(embedder);

    // os textos guardados de todos os livros numa consulta só
    const stored = await sql`SELECT livro_id AS id, texto FROM livros_vetores WHERE livro_id IN ${sql(rows.map((r) => r.id))}` as { id: number; texto: string }[];
    const storedText = new Map(stored.map((row) => [row.id, row.texto]));

    // só paga o embedding quando o texto mudou ou o livro ainda não tem vetor
    const authorNames = new Map<number, string | undefined>();
    const pending: { id: number; text: string }[] = [];
    for (const row of rows) {
        if (!authorNames.has(row.authorId)) {
            authorNames.set(row.authorId, (await integration.author(sql, row.authorId))?.name);
        }
        const text = indexText(row.title, authorNames.get(row.authorId));
        if (storedText.get(row.id) !== text) pending.push({ id: row.id, text });
    }
    if (pending.length === 0) return result;

    const vectors = await embedder.embed(pending.map((item) => item.text), "document");
    for (const [i, item] of pending.entries()) {
        // o WHERE EXISTS evita erro de chave estrangeira se o livro foi excluído durante o embedding
        await sql`
      INSERT INTO livros_vetores (livro_id, texto, embedding)
      SELECT ${item.id}, ${item.text}, ${toPgvector(vectors[i]!)}::vector
      WHERE EXISTS (SELECT 1 FROM livros WHERE id = ${item.id})
      ON CONFLICT (livro_id) DO UPDATE
        SET texto = EXCLUDED.texto, embedding = EXCLUDED.embedding`;
    }
    result.indexed = pending.length;
    return result;
}

/**
 * Atualiza os vetores destes livros, depois do COMMIT. Nunca lança: se o Gemini
 * cair, o livro fica sem vetor até a próxima reconciliação, e a escrita no
 * Postgres, que é o que importa, já aconteceu.
 */
export async function syncBookVectors(ids: number[], integration: CatalogIntegration, embedder: Embedder | null = defaultEmbedder): Promise<IndexResult> {
    try {
        const { created, ...result } = await syncIds(ids, integration, embedder);
        // tabela nova (modelo trocado): os outros livros também precisam entrar
        if (created) void reconcileBookVectors(integration, embedder);
        return result;
    } catch (error) {
        console.warn("Vetores semânticos indisponíveis:", (error as Error).message);
        return { indexed: 0, removed: 0 };
    }
}

/** Indexa todo livro sem vetor ou com texto desatualizado. Nunca lança. */
export async function reconcileBookVectors(integration: CatalogIntegration, embedder: Embedder | null = defaultEmbedder): Promise<IndexResult> {
    const total = { indexed: 0, removed: 0 };
    try {
        const ids = (await sql`SELECT id FROM livros ORDER BY id` as { id: number }[]).map((row) => row.id);
        // em lotes, para não estourar o limite de parâmetros do IN
        for (let i = 0; i < ids.length; i += 500) {
            const { indexed } = await syncIds(ids.slice(i, i + 500), integration, embedder);
            total.indexed += indexed;
        }
    } catch (error) {
        console.warn("Vetores semânticos indisponíveis:", (error as Error).message);
    }
    return total;
}

/** O nome do autor faz parte do texto indexado: renomeá-lo reindexa os livros dele. */
export async function syncAuthorBookVectors(authorId: number, integration: CatalogIntegration): Promise<void> {
    try {
        const rows = await sql`SELECT id FROM livros WHERE autor_id = ${authorId}` as { id: number }[];
        await syncBookVectors(rows.map((row) => row.id), integration);
    } catch (error) {
        console.warn("Vetores semânticos indisponíveis:", (error as Error).message);
    }
}

/** Os `limit` livros mais próximos do vetor, do mais perto para o mais longe. */
export async function knnSearch(vector: Float32Array, limit: number): Promise<KnnHit[]> {
    const query = toPgvector(vector);
    try {
        const rows = await sql`
      SELECT livro_id AS id, embedding <=> ${query}::vector AS distance
      FROM livros_vetores
      ORDER BY embedding <=> ${query}::vector
      LIMIT ${limit}` as { id: number; distance: number | string }[];
        return rows.map((row) => ({ id: Number(row.id), distance: Number(row.distance) }));
    } catch (error) {
        // a tabela só nasce quando há embedder e livros: antes disso não há vizinhos
        if (/relation .* does not exist/i.test((error as Error).message)) return [];
        throw error;
    }
}