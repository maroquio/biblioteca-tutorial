import { expect, test } from "bun:test";
import { api, testAuthor, testIsbn } from "#tests/api";
import { sql } from "../../../infrastructure/postgres";
import { createHashEmbedder } from "../../../infrastructure/hashEmbedder";
import { catalogIntegration } from "../../../integration/catalogIntegration";
import type { Embedder } from "../../../shared/Embedder";
import { ensureBookVectors, reconcileBookVectors, syncBookVectors } from "./bookVectors";

// a suíte roda com EMBEDDING_PROVIDER=hash: cada escrita de livro grava o vetor de verdade, sem rede
const base = createHashEmbedder();

async function storedRow(id: number): Promise<{ texto: string; dims: number } | null> {
    const [row] = await sql`
    SELECT texto, vector_dims(embedding) AS dims FROM livros_vetores WHERE livro_id = ${id}
  ` as { texto: string; dims: number }[];
    return row ?? null;
}

async function createBook(title: string, authorId: number): Promise<{ id: number; isbn: string }> {
    const response = await api("POST", "/livros", { isbn: testIsbn(), titulo: title, autorId: authorId });
    expect(response.status).toBe(201);
    return response.json();
}

/** Como o seed faz: escreve direto em `livros`, sem passar pela API. */
async function insertBookDirectly(title: string, authorId: number): Promise<number> {
    const [row] = await sql`
    INSERT INTO livros (isbn, titulo, autor_id, data_catalogacao)
    VALUES (${testIsbn()}, ${title}, ${authorId}, '2026-01-01') RETURNING id
  ` as { id: number }[];
    return row!.id;
}

test("UC24: livro cadastrado grava texto e vetor da dimensão do embedder", async () => {
    const author = await testAuthor();
    const title = `Livro ${crypto.randomUUID().slice(0, 8)}`;
    const book = await createBook(title, author.id);
    const row = await storedRow(book.id);
    expect(row?.texto).toBe(`${title} — ${author.nome}`);
    expect(row?.dims).toBe(base.dimensions);
});

test("UC24: editar o título atualiza o texto e o vetor", async () => {
    const author = await testAuthor();
    const book = await createBook(`Livro ${crypto.randomUUID().slice(0, 8)}`, author.id);
    const antes = (await sql`SELECT embedding::text AS v FROM livros_vetores WHERE livro_id = ${book.id}` as { v: string }[])[0]!.v;

    const title = `Novo título ${crypto.randomUUID().slice(0, 8)}`;
    expect((await api("PUT", `/livros/${book.id}`, { isbn: book.isbn, titulo: title, autorId: author.id })).status).toBe(200);

    expect((await storedRow(book.id))?.texto).toBe(`${title} — ${author.nome}`);
    const depois = (await sql`SELECT embedding::text AS v FROM livros_vetores WHERE livro_id = ${book.id}` as { v: string }[])[0]!.v;
    expect(depois).not.toBe(antes);
});

test("UC24: excluir o livro remove a linha", async () => {
    const author = await testAuthor();
    const book = await createBook(`Livro ${crypto.randomUUID().slice(0, 8)}`, author.id);
    expect(await storedRow(book.id)).not.toBeNull();
    expect((await api("DELETE", `/livros/${book.id}`)).status).toBe(204);
    expect(await storedRow(book.id)).toBeNull();
});

test("UC24: renomear o autor atualiza o texto dos livros dele", async () => {
    const author = await testAuthor();
    const book = await createBook(`Livro ${crypto.randomUUID().slice(0, 8)}`, author.id);
    const name = `Autora ${crypto.randomUUID().slice(0, 8)}`;
    expect((await api("PUT", `/autores/${author.id}`, { nome: name, tipo: "literatura" })).status).toBe(200);
    expect((await storedRow(book.id))?.texto).toEndWith(`— ${name}`);
});

test("UC24: livro inserido direto com SQL ganha vetor depois da reconciliação", async () => {
    const author = await testAuthor();
    const title = `Livro ${crypto.randomUUID().slice(0, 8)}`;
    const id = await insertBookDirectly(title, author.id);
    expect(await storedRow(id)).toBeNull();

    await reconcileBookVectors(catalogIntegration, base);

    const row = await storedRow(id);
    expect(row?.texto).toBe(`${title} — ${author.nome}`);
    expect(row?.dims).toBe(base.dimensions);
});

test("UC24: sincronizar de novo com o texto igual não chama o embedder", async () => {
    let chamadas = 0;
    const contador: Embedder = { ...base, embed: (textos, uso) => { chamadas++; return base.embed(textos, uso); } };
    const author = await testAuthor();
    const book = await createBook(`Livro ${crypto.randomUUID().slice(0, 8)}`, author.id);

    expect(await syncBookVectors([book.id], catalogIntegration, contador)).toEqual({ indexed: 0, removed: 0 });
    expect(chamadas).toBe(0);

    // contraprova: com o título mudado, o contador é chamado
    await sql`UPDATE livros SET titulo = ${`Outro ${crypto.randomUUID().slice(0, 8)}`} WHERE id = ${book.id}`;
    expect((await syncBookVectors([book.id], catalogIntegration, contador)).indexed).toBe(1);
    expect(chamadas).toBe(1);
});

test("UC24: com embedder que falha, a sincronização não lança e o livro continua cadastrado", async () => {
    // mesmo id e dimensions do padrão: senão o ensure acharia que o modelo mudou e recriaria a tabela
    const foraDoAr: Embedder = { ...base, embed: async () => { throw new Error("fora do ar"); } };
    const author = await testAuthor();
    const id = await insertBookDirectly(`Livro ${crypto.randomUUID().slice(0, 8)}`, author.id);

    expect(await syncBookVectors([id], catalogIntegration, foraDoAr)).toEqual({ indexed: 0, removed: 0 });

    const [livro] = await sql`SELECT id FROM livros WHERE id = ${id}` as { id: number }[];
    expect(livro?.id).toBe(id);
    expect(await storedRow(id)).toBeNull();

    // a próxima reconciliação recupera
    await reconcileBookVectors(catalogIntegration, base);
    expect(await storedRow(id)).not.toBeNull();
});

test("UC24: embedder de outra dimensão refaz a tabela e os livros voltam a ter vetor", async () => {
    const author = await testAuthor();
    const book = await createBook(`Livro ${crypto.randomUUID().slice(0, 8)}`, author.id);
    const outro = createHashEmbedder(512);
    try {
        expect(await ensureBookVectors(outro)).toBe(true);
        expect(await storedRow(book.id)).toBeNull(); // a tabela foi refeita, vazia

        // reconcile direto (e não syncBookVectors), para não deixar trabalho em segundo plano
        await reconcileBookVectors(catalogIntegration, outro);
        expect((await storedRow(book.id))?.dims).toBe(512);
    } finally {
        // devolve o banco ao estado que os outros testes esperam, e espera terminar
        await reconcileBookVectors(catalogIntegration, base);
    }
    expect((await storedRow(book.id))?.dims).toBe(base.dimensions);
});