import type { RedisClient } from "bun";
import type { CacheStatus } from "../../../authorship/infrastructure/searchCache";
import type { Reader } from "../../domain/Reader";
import { readCachedSearch, writeCachedSearch } from "../../infrastructure/searchCache";
import { SearchReaders } from "./SearchReaders";
import { PostgresReaderRepository } from "../../infrastructure/PostgresReaderRepository";
import { sql } from "../../../../infrastructure/postgres";
import { redis } from "../../../../infrastructure/redis";


export async function searchReadersCached(term: string | undefined, client: RedisClient | null = redis): Promise<{ readers: Reader[]; cache: CacheStatus }> {
    const key = term ?? "";
    const cached = await readCachedSearch(key, client);
    if (cached?.readers) return { readers: cached.readers, cache: "HIT" };
    const readers = await new SearchReaders(new PostgresReaderRepository(sql)).execute(key);
    if (!cached) return { readers, cache: "BYPASS" };
    await writeCachedSearch(key, cached.generation, readers, client);
    return { readers, cache: "MISS" };

}