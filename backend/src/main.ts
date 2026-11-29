import { loadSlices, prepareDatabase } from "./composition";
import { ready, redis } from "./infrastructure/redis";
import { refreshDerivedData, refreshDerivedDataOnConnect } from "./integration/derivedData";
import { createServer } from "./server";

await prepareDatabase();

const server = createServer(await loadSlices());

console.log(`Servidor executando em http://localhost:${server.port}`);

// Como podem ter ocorrido alterações no banco durante a parada do servidor,
// os dados auxiliares são atualizados em segundo plano na inicialização.
// Esse processo funciona independentemente da disponibilidade do Redis,
// já que os vetores dos livros ficam armazenados no PostgreSQL.
// Sempre que uma conexão com o Redis é estabelecida ou restabelecida,
// o cache de autores é limpo para evitar o uso de informações antigas.
void refreshDerivedData();
refreshDerivedDataOnConnect();
if (redis) void ready(redis).catch(() => console.warn("Redis indisponível: seguindo sem cache de autores"));
