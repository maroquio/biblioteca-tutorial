import type { RedisClient } from "bun";
import { redis } from "../infrastructure/redis";
import { invalidateAuthorSearch } from "../modules/authorship";

/**
 * O cache de buscas de autores pode ter ficado para trás enquanto o Redis estava
 * desconectado. O índice semântico é mantido no PostgreSQL, junto com os livros.
 */
export async function refreshDerivedData(): Promise<void> {
  await invalidateAuthorSearch();
}

/**
 * Enquanto o Redis esteve fora, as escritas continuaram, mas não conseguiram
 * invalidar o cache. Cada conexão recalcula os dados derivados do Redis.
 */
export function refreshDerivedDataOnConnect(client: RedisClient | null = redis, refresh = refreshDerivedData): void {
  if (!client) return;
  client.onconnect = () => { void refresh(); };
}
