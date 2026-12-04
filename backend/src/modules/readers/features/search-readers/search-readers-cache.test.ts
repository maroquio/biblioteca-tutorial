import { expect, test } from "bun:test";
import { sql } from "../../../../infrastructure/postgres";
import { createRedis, ready, redis, redisKey } from "../../../../infrastructure/redis";
import { testName, api } from "#tests/api";
import { testReader } from "#tests/reader-fixtures";
import { invalidateReaderSearch, readCachedSearch, writeCachedSearch } from "../../infrastructure/searchCache";
import { PostgresReaderRepository } from "../../infrastructure/PostgresReaderRepository";
import { SearchReaders } from "./SearchReaders";
import { searchReadersCached } from "./searchReadersCached";

type ReaderJson = { id: number; nome: string; cpf: string; email: string; telefone: string };

async function search(q?: string) {
  const path = q === undefined ? "/leitores" : `/leitores?q=${encodeURIComponent(q)}`;
  const response = await api("GET", path);
  expect(response.status).toBe(200);
  return {
    cache: response.headers.get("X-Cache"),
    readers: await response.json<ReaderJson[]>(),
  };
}

test("UC10: cacheia a busca e normaliza caixa, espaços e termo vazio", async () => {
  await invalidateReaderSearch();
  const reader = await testReader();

  const first = await search(reader.nome);
  expect(first.cache).toBe("MISS");
  const repeated = await search(`  ${reader.nome.toLocaleUpperCase("pt-BR")}  `);
  expect(repeated.cache).toBe("HIT");
  expect(repeated.readers).toEqual(first.readers);

  const empty = await search();
  expect(empty.cache).toBe("MISS");
  const explicitlyEmpty = await search("");
  expect(explicitlyEmpty.cache).toBe("HIT");
  expect(explicitlyEmpty.readers).toEqual(empty.readers);
});

test("UC10: cadastrar, editar e excluir leitor invalidam a busca", async () => {
  await invalidateReaderSearch();
  const initial = await search("");
  expect(initial.cache).toBe("MISS");
  expect((await search("")).cache).toBe("HIT");

  const reader = await testReader();
  const afterCreate = await search("");
  expect(afterCreate.cache).toBe("MISS");
  expect(afterCreate.readers.some(item => item.id === reader.id)).toBe(true);

  const oldName = reader.nome;
  const newName = testName("Renomeado");
  const update = await api("PUT", `/leitores/${reader.id}`, { ...reader, nome: newName });
  expect(update.status).toBe(200);
  const afterUpdate = await search(oldName);
  expect(afterUpdate.cache).toBe("MISS");
  expect(afterUpdate.readers).toEqual([]);
  expect((await search(oldName)).cache).toBe("HIT");
  const updatedName = await search(newName);
  expect(updatedName.cache).toBe("MISS");
  expect(updatedName.readers.map(item => item.id)).toEqual([reader.id]);

  expect((await api("DELETE", `/leitores/${reader.id}`)).status).toBe(204);
  const afterDelete = await search(newName);
  expect(afterDelete.cache).toBe("MISS");
  expect(afterDelete.readers).toEqual([]);
});

test("UC10: um resultado gravado numa geração antiga não é lido", async () => {
  await invalidateReaderSearch();
  const term = testName("Leitor");
  const read = await readCachedSearch(term);
  expect(read).not.toBeNull();
  expect(read!.readers).toBeNull();

  await invalidateReaderSearch();
  await writeCachedSearch(
    term,
    read!.generation,
    [{ id: 1, name: "Leitor antigo", cpf: "00000000000", email: "antigo@example.com", phone: "27999991234" }],
  );
  expect((await readCachedSearch(term))!.readers).toBeNull();
});

test("UC10: sem Redis responde do Postgres com BYPASS", async () => {
  const reader = await testReader();
  const dead = createRedis("redis://127.0.0.1:1", { autoReconnect: false });
  const search = new SearchReaders(new PostgresReaderRepository(sql));
  const result = await searchReadersCached(reader.nome, search, dead);
  expect(result.cache).toBe("BYPASS");
  expect(result.readers.map(item => item.id)).toEqual([reader.id]);
  await expect(invalidateReaderSearch(dead)).resolves.toBeUndefined();
});

test("UC10: seed invalida o cache de leitores", async () => {
  await invalidateReaderSearch();
  await search("");
  expect((await search("")).cache).toBe("HIT");

  const seed = await api("POST", "/seed");
  expect(seed.status).toBe(200);
  expect((await search("")).cache).toBe("MISS");
});

test("UC10: cada termo armazenado tem TTL próprio", async () => {
  await invalidateReaderSearch();
  const term = testName("TTL");
  const first = await search(term);
  expect(first.cache).toBe("MISS");

  const cached = await readCachedSearch(term);
  expect(cached?.readers).toEqual([]);
  const client = await ready(redis!);
  const hash = redisKey("leitores", "buscas", String(cached!.generation));
  const field = `q:${term.trim().toLocaleLowerCase("pt-BR")}`;
  const ttl = await client.send("HTTL", [hash, "FIELDS", "1", field]);
  const seconds = Array.isArray(ttl) ? Number(ttl[0]) : Number(ttl);
  expect(seconds).toBeGreaterThan(0);
});
