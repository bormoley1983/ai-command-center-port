export class CatalogueError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'CatalogueError';
    this.statusCode = statusCode;
  }
}
export const invalidCatalogueError = (m: string): CatalogueError => new CatalogueError(400, m);
export const catalogueNotFoundError = (): CatalogueError =>
  new CatalogueError(404, 'Catalogue record not found.');
export const catalogueConflictError = (m: string): CatalogueError => new CatalogueError(409, m);
