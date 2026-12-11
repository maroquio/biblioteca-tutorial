import { loadSlices, prepareDatabase } from "./composition";
import { ready, redis } from "./infrastructure/redis";
import { reconcileBookVectorsNow, refreshDerivedDataOnConnect } from "./integration/derivedData";
import { createServer } from "./server";

await prepareDatabase();

const server = createServer(await loadSlices());

console.log(`Servidor executando em http://localhost:${server.port}`);

// os vetores da busca semântica moram no Postgres: reconciliá-los não depende
// do Redis. Sem await: o servidor já está no ar, e o Gemini trabalha em segundo plano.
void reconcileBookVectorsNow().catch((error) =>
    console.warn("Reconciliação dos vetores falhou:", (error as Error).message));

// o banco pode ter mudado enquanto o Redis estava parado: cada conexão a ele
// invalida os caches (autores e leitores), em segundo plano
refreshDerivedDataOnConnect();
if (redis) void ready(redis).catch(() => console.warn("Redis indisponível: seguindo sem cache"));