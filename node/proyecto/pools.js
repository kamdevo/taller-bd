import pg from 'pg';

const credenciales = {
  lector:        ['g80_lector',        'lector_g80_2026'],
  bibliotecario: ['g80_bibliotecario', 'biblio_g80_2026'],
  administrador: ['g80_administrador', 'admin_g80_2026'],
  auditor:       ['g80_auditor',       'auditor_g80_2026'],
  autenticador:  ['g80_autenticador',  'login_g80_2026'],
};

export const pools = Object.fromEntries(
  Object.entries(credenciales).map(([rol, [user, password]]) => [
    rol,
    new pg.Pool({
      user,
      password,
      options: '-c search_path=biblioteca,public',
    }),
  ])
);
