import { expect, test } from "bun:test";
import { api, testAuthor, testIsbn } from "#tests/api";
import { createHashEmbedder } from "../../../infrastructure/hashEmbedder";
import { sql } from "../../../infrastructure/postgres";
import { catalogIntegration } from "../../../integration/catalogIntegration";
import type { Embedder } from "../../../shared/Embedder";
import { reconcileBookIndex, syncBookIndex } from "./bookVectors";

type StoredVector = { text: string; dims: number; embedding: string };

// a suíte roda com EMBEDDING_PROVIDER=hash: cada escrita de livro grava o vetor de verdade, sem rede
async function storedVector(id: number): Promise<StoredVector | null> {
  const [row] = await sql`SELECT texto AS text, vector_dims(embedding) AS dims, embedding::text AS embedding FROM livros_vetores WHERE livro_id = ${id}` as StoredVector[];
  return row ?? null;
}

async function vectorColumnType(): Promise<string> {
  const [row] = await sql`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'livros_vetores'::regclass AND attname = 'embedding'` as { type: string }[];
  return row!.type;
}

async function createBook(title: string, authorId: number): Promise<{ id: number; isbn: string }> {
  const response = await api("POST", "/livros", { isbn: testIsbn(), titulo: title, autorId: authorId });
  expect(response.status).toBe(201);
  return response.json();
}

function token(): string {
  return crypto.randomUUID().slice(0, 8);
}

test("UC24: livro cadastrado grava o texto com título e autor e um vetor da dimensão do embedder", async () => {
  const author = await testAuthor();
  const title = `Livro ${token()}`;
  const book = await createBook(title, author.id);
  const stored = await storedVector(book.id);
  expect(stored?.text).toBe(`${title} — ${author.nome}`);
  expect(stored?.dims).toBe(createHashEmbedder().dimensions);
});

test("UC24: editar o título atualiza o texto e o vetor", async () => {
  const author = await testAuthor();
  const book = await createBook(`Livro ${token()}`, author.id);
  const before = await storedVector(book.id);
  const title = `Novo título ${token()}`;
  expect((await api("PUT", `/livros/${book.id}`, { isbn: book.isbn, titulo: title, autorId: author.id })).status).toBe(200);
  const after = await storedVector(book.id);
  expect(after?.text).toBe(`${title} — ${author.nome}`);
  expect(after?.embedding).not.toBe(before?.embedding);
});

test("UC24: excluir o livro remove o vetor", async () => {
  const author = await testAuthor();
  const book = await createBook(`Livro ${token()}`, author.id);
  expect(await storedVector(book.id)).not.toBeNull();
  expect((await api("DELETE", `/livros/${book.id}`)).status).toBe(204);
  expect(await storedVector(book.id)).toBeNull();
});

test("UC24: renomear o autor atualiza o texto dos livros dele", async () => {
  const author = await testAuthor();
  const title = `Livro ${token()}`;
  const book = await createBook(title, author.id);
  const name = `Autora ${token()}`;
  expect((await api("PUT", `/autores/${author.id}`, { nome: name, tipo: "literatura" })).status).toBe(200);
  expect((await storedVector(book.id))?.text).toBe(`${title} — ${name}`);
});

test("UC24: livro inserido direto com SQL ganha vetor na reconciliação", async () => {
  const author = await testAuthor();
  const title = `Livro do seed ${token()}`;
  // como o seed: direto na tabela, sem passar pela sincronização
  const [book] = await sql`INSERT INTO livros (isbn, titulo, autor_id, data_catalogacao) VALUES (${testIsbn()}, ${title}, ${author.id}, '2026-01-01') RETURNING id` as { id: number }[];
  expect(await storedVector(book!.id)).toBeNull();
  await reconcileBookIndex(catalogIntegration);
  expect((await storedVector(book!.id))?.text).toBe(`${title} — ${author.nome}`);
  await sql`DELETE FROM livros WHERE id = ${book!.id}`;
  expect(await storedVector(book!.id)).toBeNull();
});

test("UC24: sincronizar com o texto igual não chama o embedder", async () => {
  const author = await testAuthor();
  const book = await createBook(`Livro ${token()}`, author.id);
  const base = createHashEmbedder();
  let calls = 0;
  // mesmo id e mesma dimensão do padrão: com outro id, o ensure recriaria a tabela dos outros testes
  const counter: Embedder = { ...base, embed: (texts, purpose) => { calls++; return base.embed(texts, purpose); } };
  expect(await syncBookIndex([book.id], catalogIntegration, counter)).toEqual({ indexed: 0, removed: 0 });
  expect(calls).toBe(0);
  await sql`UPDATE livros SET titulo = ${`Outro título ${token()}`} WHERE id = ${book.id}`;
  expect(await syncBookIndex([book.id], catalogIntegration, counter)).toEqual({ indexed: 1, removed: 0 });
  expect(calls).toBe(1);
});

test("UC24: reconciliações ao mesmo tempo esperam a mesma e pagam o embedding uma vez só", async () => {
  const author = await testAuthor();
  const [book] = await sql`INSERT INTO livros (isbn, titulo, autor_id, data_catalogacao) VALUES (${testIsbn()}, ${`Livro ${token()}`}, ${author.id}, '2026-01-01') RETURNING id` as { id: number }[];
  const base = createHashEmbedder();
  let calls = 0;
  const counter: Embedder = { ...base, embed: (texts, purpose) => { calls++; return base.embed(texts, purpose); } };
  const [first, second] = await Promise.all([
    reconcileBookIndex(catalogIntegration, counter),
    reconcileBookIndex(catalogIntegration, counter),
  ]);
  expect(calls).toBe(1);
  expect(second).toEqual(first);
  expect(await storedVector(book!.id)).not.toBeNull();
  await sql`DELETE FROM livros WHERE id = ${book!.id}`;
});

test("UC24: embedder fora do ar não faz a sincronização lançar nem desfaz o cadastro", async () => {
  const author = await testAuthor();
  const book = await createBook(`Livro ${token()}`, author.id);
  await sql`UPDATE livros SET titulo = ${`Outro título ${token()}`} WHERE id = ${book.id}`;
  const down: Embedder = { ...createHashEmbedder(), embed: async () => { throw new Error("fora do ar"); } };
  expect(await syncBookIndex([book.id], catalogIntegration, down)).toEqual({ indexed: 0, removed: 0 });
  const [row] = await sql`SELECT id FROM livros WHERE id = ${book.id}` as { id: number }[];
  expect(row?.id).toBe(book.id);
});

test("UC24: a tabela tem chave estrangeira com CASCADE e índice HNSW com distância cosseno", async () => {
  const author = await testAuthor();
  await createBook(`Livro ${token()}`, author.id);
  const [foreignKey] = await sql`SELECT confdeltype::text AS action, confrelid::regclass::text AS target FROM pg_constraint WHERE conrelid = 'livros_vetores'::regclass AND contype = 'f'` as { action: string; target: string }[];
  expect(foreignKey).toEqual({ action: "c", target: "livros" });
  const indexes = await sql`SELECT indexdef AS definition FROM pg_indexes WHERE tablename = 'livros_vetores'` as { definition: string }[];
  expect(indexes.some((index) => /USING hnsw \(embedding vector_cosine_ops\)/.test(index.definition))).toBe(true);
});

test("UC24: um embedder de outra dimensão refaz a tabela e reindexa os livros", async () => {
  const author = await testAuthor();
  const book = await createBook(`Livro ${token()}`, author.id);
  try {
    await reconcileBookIndex(catalogIntegration, createHashEmbedder(512));
    expect(await vectorColumnType()).toBe("vector(512)");
    expect((await storedVector(book.id))?.dims).toBe(512);
    const [counts] = await sql`SELECT (SELECT count(*) FROM livros)::int AS books, (SELECT count(*) FROM livros_vetores)::int AS vectors` as { books: number; vectors: number }[];
    expect(counts!.vectors).toBe(counts!.books);
  } finally {
    // a tabela é compartilhada com os outros testes: volta para a dimensão padrão
    await reconcileBookIndex(catalogIntegration, createHashEmbedder());
  }
  expect(await vectorColumnType()).toBe(`vector(${createHashEmbedder().dimensions})`);
  expect((await storedVector(book.id))?.dims).toBe(createHashEmbedder().dimensions);
});
