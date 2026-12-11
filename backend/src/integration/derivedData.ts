import type { RedisClient } from "bun";
import { redis } from "../infrastructure/redis";
import { invalidateAuthorSearch } from "../modules/authorship";
import { invalidadeReaderSearch } from "../modules/readers";
import { reconcileBookIndex } from "../modules/catalog";
import { catalogIntegration } from "./catalogIntegration";

/**
 * Os caches do Redis (busca de autores e de leitores) podem ter ficado para
 * trás: o Redis esteve fora enquanto o banco mudou. Invalida tudo; eles se
 * refazem sozinhos a partir do Postgres, a fonte da verdade.
 */
export async function refreshRedisCaches(): Promise<void> {
  await invalidateAuthorSearch();
  await invalidadeReaderSearch();
}

/**
 * Os vetores da busca semântica moram no Postgres (pgvector). Indexa todo livro
 * sem vetor ou com texto desatualizado, por exemplo depois de um seed, que
 * escreve direto em `livros`. Não depende do Redis.
 */
export async function reconcileBookVectorsNow(): Promise<void> {
  const { indexed, removed } = await reconcileBookIndex(catalogIntegration);
  console.log(`Vetores semânticos: ${indexed} livro(s) indexado(s), ${removed} removido(s)`);
}

/** Depois de um seed: recalcula o que é derivado, no Redis e no Postgres. */
export async function refreshDerivedData(): Promise<void> {
  await refreshRedisCaches();
  await reconcileBookVectorsNow();
}

/**
 * Enquanto o Redis esteve fora, as escritas no Postgres continuaram, mas não
 * conseguiram invalidar o cache. Por isso cada conexão (a primeira e cada
 * reconexão automática) invalida os caches. Os vetores não entram aqui: eles
 * ficam no volume do Postgres e sobrevivem a um Redis reiniciado.
 */
export function refreshDerivedDataOnConnect(client: RedisClient | null = redis, refresh = refreshRedisCaches): void {
  if (!client) return;
  client.onconnect = () => { void refresh(); };
}