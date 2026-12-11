// S24, sección 5.4: buscar un libro por ISBN, de la forma CORRECTA.
//
// Uso (desde entorno-docker/):
//   docker compose exec node node buscar.js <isbn> [rol]
//
// El SQL lleva un marcador ($1) y el ISBN viaja aparte, en el arreglo de
// parámetros. PostgreSQL lo trata siempre como un valor, nunca como código.
import { conectar } from './conexion.js';

const isbn = process.argv[2] ?? '';
const db = await conectar(process.argv[3] ?? 'lector');

const sql = 'SELECT isbn, titulo, autor, disponibles FROM catalogo WHERE isbn = $1';
console.log(`Conectado como: ${db.user}`);
console.log(`SQL que se envía: ${sql}`);
console.log(`Parámetros:       ${JSON.stringify([isbn])}\n`);

try {
  const { rows } = await db.query(sql, [isbn]);
  if (rows.length === 0) {
    console.log('No hay ningún libro con ese ISBN.');
  } else {
    console.table(rows);
  }
} catch (err) {
  console.log(`Error de PostgreSQL [${err.code}]: ${err.message}`);
} finally {
  await db.end();
}
