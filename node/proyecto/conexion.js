// Abre una conexión a PostgreSQL con el rol que se pida.
//
// Host, puerto y base salen de las variables de entorno del contenedor
// (PGHOST=postgres, PGPORT, PGDATABASE). El rol se elige por nombre:
//   curso          el superusuario del entorno (lo que pasa si no se elige nada)
//   lector         s24_lector
//   bibliotecario  s24_bibliotecario
// Las contraseñas son las de S24-roles-biblioteca.sql (solo para el curso).
import pg from 'pg';

const roles = {
  curso:         ['curso', 'curso'],
  lector:        ['s24_lector', 'lector2026'],
  bibliotecario: ['s24_bibliotecario', 'bibliotecario2026'],
};

export async function conectar(nombre = 'curso') {
  const rol = roles[nombre];
  if (!rol) {
    throw new Error(`Rol desconocido: ${nombre}. Use: ${Object.keys(roles).join(', ')}`);
  }
  const [user, password] = rol;
  const db = new pg.Client({ user, password, options: '-c search_path=segura' });
  await db.connect();
  return db;
}
