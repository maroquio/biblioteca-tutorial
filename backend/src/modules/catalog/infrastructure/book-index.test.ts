import { expect, test } from "bun:test";
import { api, testAuthor, testIsbn } from "#tests/api";
import { createHashEmbedder } from "../../../infrastructure/hashEmbedder";
import { sql } from "../../../infrastructure/postgres";
import { catalogIntegration } from "../../../integration/catalogIntegration";
import { syncBookIndex } from "./bookIndex";

async function indexedBook(id: number): Promise<{ text: string; dimensions: number } | null> {
  const [row] = await sql`
    SELECT texto AS text, vector_dims(embedding) AS dimensions
    FROM livros_vetores WHERE livro_id = ${id}
  ` as { text: string; dimensions: number }[];
  return row ?? null;
}

async function createBook(title: string, authorId: number): Promise<{ id: number; isbn: string }> {
  const response = await api("POST", "/livros", { isbn: testIsbn(), titulo: title, autorId: authorId });
  expect(response.status).toBe(201);
  return response.json();
}

test("UC24: livro cadastrado é indexado com título, autor e vetor pgvector", async () => {
  const author = await testAuthor();
  const title = `Livro ${crypto.randomUUID().slice(0, 8)}`;
  const book = await createBook(title, author.id);
  expect(await indexedBook(book.id)).toEqual({ text: `${title} — ${author.nome}`, dimensions: 1024 });
});

test("UC24: editar o título reindexa", async () => {
  const author = await testAuthor();
  const book = await createBook(`Livro ${crypto.randomUUID().slice(0, 8)}`, author.id);
  const title = `Novo título ${crypto.randomUUID().slice(0, 8)}`;
  expect((await api("PUT", `/livros/${book.id}`, { isbn: book.isbn, titulo: title, autorId: author.id })).status).toBe(200);
  expect((await indexedBook(book.id))?.text).toBe(`${title} — ${author.nome}`);
});

test("UC24: excluir o livro remove seu vetor", async () => {
  const author = await testAuthor();
  const book = await createBook(`Livro ${crypto.randomUUID().slice(0, 8)}`, author.id);
  expect(await indexedBook(book.id)).not.toBeNull();
  expect((await api("DELETE", `/livros/${book.id}`)).status).toBe(204);
  expect(await indexedBook(book.id)).toBeNull();
});

test("UC24: renomear o autor reindexa os livros dele", async () => {
  const author = await testAuthor();
  const book = await createBook(`Livro ${crypto.randomUUID().slice(0, 8)}`, author.id);
  const name = `Autora ${crypto.randomUUID().slice(0, 8)}`;
  expect((await api("PUT", `/autores/${author.id}`, { nome: name, tipo: "literatura" })).status).toBe(200);
  expect((await indexedBook(book.id))?.text).toEndWith(`— ${name}`);
});

test("UC24: falha no embedder não impede o cadastro e permite reindexar depois", async () => {
  const author = await testAuthor();
  const book = await createBook(`Livro ${crypto.randomUUID().slice(0, 8)}`, author.id);
  await sql`DELETE FROM livros_vetores WHERE livro_id = ${book.id}`;
  const embedder = createHashEmbedder();
  const unavailable = { ...embedder, async embed(): Promise<Float32Array[]> { throw new Error("embedder offline"); } };
  await expect(syncBookIndex([book.id], catalogIntegration, unavailable)).resolves.toEqual({ indexed: 0, removed: 0 });
  expect(await indexedBook(book.id)).toBeNull();
  expect(await syncBookIndex([book.id], catalogIntegration, embedder)).toEqual({ indexed: 1, removed: 0 });
  expect(await indexedBook(book.id)).not.toBeNull();
});

test("UC24: vetor com dimensão inesperada é refeito", async () => {
  const author = await testAuthor();
  const title = `Livro ${crypto.randomUUID().slice(0, 8)}`;
  const book = await createBook(title, author.id);
  await sql`UPDATE livros_vetores SET embedding = ${"[1,2,3]"}::vector WHERE livro_id = ${book.id}`;
  const embedder = createHashEmbedder();
  expect(await syncBookIndex([book.id], catalogIntegration, embedder)).toEqual({ indexed: 1, removed: 0 });
  expect((await indexedBook(book.id))?.dimensions).toBe(embedder.dimensions);
});
