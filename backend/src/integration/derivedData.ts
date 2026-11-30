import type { RedisClient } from "bun";
import { redis } from "../infrastructure/redis";
import { invalidateAuthorSearch } from "../modules/authorship";
import { reconcileBookIndex } from "../modules/catalog";
import { catalogIntegration } from "./catalogIntegration";

/**
 * As informações armazenadas podem não estar atualizadas, principalmente se
 * ocorreram alterações no banco de dados durante uma indisponibilidade do servidor
 * ou se os dados foram inseridos diretamente por meio do seed.
 * Para garantir a consistência, os dados derivados são reconstruídos utilizando
 * as tabelas originais, incluindo o cache de autores (Redis) e os embeddings
 * dos livros armazenados no pgvector, no próprio PostgreSQL.
 */
export async function refreshDerivedData(): Promise<void> {
  await invalidateAuthorSearch();
  const { indexed } = await reconcileBookIndex(catalogIntegration);
  console.log(`Índice semântico: ${indexed} livro(s) indexado(s)`);
}

/**
 * A limpeza do cache de autores é realizada automaticamente sempre que uma
 * conexão é estabelecida, seja na inicialização do sistema ou durante uma
 * reconexão. Como os vetores dos livros são mantidos diretamente no PostgreSQL,
 * não é necessário realizar uma nova indexação após reconectar.
 */
export function refreshDerivedDataOnConnect(client: RedisClient | null = redis, refresh: () => Promise<void> = invalidateAuthorSearch): void {
  if (!client) return;
  client.onconnect = () => { void refresh(); };
}