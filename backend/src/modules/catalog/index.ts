export { prepareCatalog } from "./infrastructure/schema";
export type { CatalogAuthor, CatalogDb, CatalogIntegration, CopyAvailability } from "./domain/CatalogIntegration";
export { Isbn } from "./domain/Isbn";

export { reconcileBookVectors as reconcileBookIndex, syncAuthorBookVectors as syncAuthorBookIndex } from "./infrastructure/bookVectors";