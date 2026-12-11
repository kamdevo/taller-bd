// S24, sección 5.2: buscar un libro por ISBN... de la forma INCORRECTA.
//
// Uso (desde entorno-docker/):
//   docker compose exec node node buscar-inseguro.js <isbn> [rol]
//
// El ISBN se PEGA dentro del texto del SQL. Funciona con un ISBN normal, pero
// quien escribe el "ISBN" está escribiendo SQL. Este archivo es vulnerable a
// propósito: sirve para ver la inyección SQL (sección 5.3).
import { conectar } from './conexion.js';

const isbn = process.argv[2] ?? '';
const db = await conectar(process.argv[3]);

const sql = `SELECT isbn, titulo, autor, disponibles FROM catalogo WHERE isbn = '${isbn}'`;
console.log(`Conectado como: ${db.user}`);
console.log(`SQL que se envía: ${sql}\n`);

try {
  const resultado = await db.query(sql);
  // Si el texto traía varias sentencias, pg devuelve un resultado por cada una
  for (const r of [resultado].flat()) {
    if (r.command === 'SELECT' && r.rows.length > 0) {
      console.table(r.rows);
    } else if (r.command === 'SELECT') {
      console.log('SELECT: ningún libro');
    } else {
      console.log(`${r.command}${r.rowCount === null ? '' : `: ${r.rowCount} fila(s)`}`);
    }
  }
} catch (err) {
  console.log(`Error de PostgreSQL [${err.code}]: ${err.message}`);
} finally {
  await db.end();
}
