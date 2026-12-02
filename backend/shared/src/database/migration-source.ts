import fs from 'fs';
import path from 'path';
import { Knex } from 'knex';

/**
 * Fuente de migraciones independiente de la extensión.
 *
 * El contenedor ejecuta las migraciones compiladas (.js) y Jest las ejecuta desde
 * TypeScript (.ts). Knex registra el nombre de archivo con extensión, por lo que
 * mezclar ambos entornos sobre la misma base produce "migration directory is corrupt".
 * Esta fuente registra siempre `<nombre>.js`, compatible con lo ya aplicado por los
 * contenedores, y carga el archivo que exista (.ts o .js).
 */
export function createMigrationSource(directory: string): Knex.MigrationSource<string> {
  return {
    async getMigrations() {
      const files = fs
        .readdirSync(directory)
        .filter((f) => /\.(ts|js)$/.test(f) && !f.endsWith('.d.ts'));
      const bases = Array.from(new Set(files.map((f) => f.replace(/\.(ts|js)$/, ''))));
      return bases.sort();
    },
    getMigrationName(base: string) {
      return `${base}.js`;
    },
    async getMigration(base: string) {
      const js = path.join(directory, `${base}.js`);
      const ts = path.join(directory, `${base}.ts`);
      const file = fs.existsSync(js) ? js : ts;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require(file) as Knex.Migration;
    },
  };
}
