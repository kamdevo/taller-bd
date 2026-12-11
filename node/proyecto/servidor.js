import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import swaggerJsdoc from 'swagger-jsdoc';
import { apiReference } from '@scalar/express-api-reference';
import { pools } from './pools.js';
import { validarLibros, validarLectores, resumen, MAX_FILAS } from './carga-csv.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: '2mb' }));   // admite los CSV de la carga masiva
app.use(express.static(path.join(__dirname, 'public')));

const JWT_SECRET = process.env.JWT_SECRET ?? 'clave_secreta_grupo_80';

// --- TRADUCCIÓN DE ERRORES POSTGRESQL (SQLSTATE) ---
function manejarErrorPg(err, res) {
  const code = err.code;
  if (code === 'P0001') return res.status(422).json({ error: err.message }); // Regla de negocio (RAISE EXCEPTION)
  if (code === '23505') return res.status(409).json({ error: 'Registro duplicado: ' + (err.detail ?? err.message) });
  if (code === '23503') return res.status(409).json({ error: 'Referencia inválida o en uso: ' + (err.detail ?? err.message) });
  if (code === '42501') return res.status(403).json({ error: 'Privilegios insuficientes en base de datos' });
  if (code === '23514' || code === '22P02') return res.status(400).json({ error: 'Datos inválidos: ' + err.message });
  return res.status(500).json({ error: 'Error interno del servidor', detalle: err.message });
}

// --- TRANSACCIÓN CON UN ROL ---
// Toma una conexión del pool del perfil, ejecuta fn dentro de BEGIN/COMMIT y
// hace ROLLBACK si algo falla (la carga masiva es todo o nada).
async function enTransaccion(pool, fn) {
  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN');
    const resultado = await fn(cliente);
    await cliente.query('COMMIT');
    return resultado;
  } catch (err) {
    await cliente.query('ROLLBACK');
    throw err;
  } finally {
    cliente.release();
  }
}

// --- MIDDLEWARE DE AUTENTICACIÓN ---
function autenticar(rolesPermitidos = []) {
  return (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Token no proporcionado' });
    }
    try {
      const token = authHeader.split(' ')[1];
      const usuario = jwt.verify(token, JWT_SECRET);
      if (rolesPermitidos.length > 0 && !rolesPermitidos.includes(usuario.perfil)) {
        return res.status(403).json({ error: 'No tienes permisos para esta acción' });
      }
      req.usuario = usuario;
      next();
    } catch {
      return res.status(401).json({ error: 'Token inválido o expirado' });
    }
  };
}

// --- DOCUMENTACIÓN OPENAPI (/docs) ---
const openapiSpec = swaggerJsdoc({
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'API Biblioteca · Grupo 80',
      version: '1.0.0',
      description: 'API REST conectada a PostgreSQL con separación de roles (g80_*).'
    },
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }
      }
    }
  },
  apis: ['./servidor.js']
});

app.get('/openapi.json', (_req, res) => res.json(openapiSpec));
app.use('/docs', apiReference({ spec: { content: openapiSpec } }));

/**
 * @openapi
 * /api/login:
 *   post:
 *     summary: Iniciar sesión (usa g80_autenticador)
 *     tags: [Autenticación]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [identificador, password]
 *             properties:
 *               identificador: { type: string, example: "admin@biblioteca.local" }
 *               password: { type: string, example: "admin123" }
 *     responses:
 *       200: { description: Token JWT y perfil del usuario }
 *       401: { description: Credenciales incorrectas }
 */
app.post('/api/login', async (req, res) => {
  const { identificador, password } = req.body;
  if (!identificador || !password) {
    return res.status(400).json({ error: 'Debe enviar identificador y password' });
  }
  try {
    const { rows } = await pools.autenticador.query(
      'SELECT * FROM cuenta_para_login($1)',
      [identificador]
    );
    const cuenta = rows[0];
    if (!cuenta || !(await bcrypt.compare(password, cuenta.password_hash))) {
      return res.status(401).json({ error: 'Credenciales incorrectas' });
    }
    const token = jwt.sign(
      { id: cuenta.id, documento: cuenta.documento, perfil: cuenta.perfil },
      JWT_SECRET,
      { expiresIn: '8h' }
    );
    res.json({
      token,
      usuario: { id: cuenta.id, nombres: cuenta.nombres, apellidos: cuenta.apellidos, perfil: cuenta.perfil }
    });
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

// =====================================================================
// CATÁLOGO Y LIBROS (g80_lector para consulta, g80_bibliotecario para gestión)
// =====================================================================

/**
 * @openapi
 * /api/catalogo:
 *   get:
 *     summary: Consultar catálogo activo con ejemplares disponibles (g80_lector)
 *     tags: [Libros]
 *     responses:
 *       200: { description: Lista de libros disponibles }
 */
app.get('/api/catalogo', async (_req, res) => {
  try {
    const { rows } = await pools.lector.query('SELECT * FROM catalogo ORDER BY titulo');
    res.json(rows);
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/libros/{isbn}:
 *   get:
 *     summary: Consultar detalle de un libro por ISBN (g80_lector)
 *     tags: [Libros]
 *     parameters:
 *       - in: path
 *         name: isbn
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Detalle del libro }
 *       404: { description: Libro no encontrado }
 */
app.get('/api/libros/:isbn', async (req, res) => {
  try {
    const { rows } = await pools.lector.query('SELECT * FROM catalogo WHERE isbn = $1', [req.params.isbn]);
    if (rows.length === 0) return res.status(404).json({ error: 'Libro no encontrado' });
    res.json(rows[0]);
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/libros:
 *   post:
 *     summary: Registrar un nuevo libro (g80_bibliotecario)
 *     tags: [Libros]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [isbn, titulo, autor, categoria, anio_publicacion]
 *             properties:
 *               isbn: { type: string }
 *               titulo: { type: string }
 *               autor: { type: string }
 *               categoria: { type: string }
 *               anio_publicacion: { type: integer }
 *     responses:
 *       201: { description: Libro creado }
 */
app.post('/api/libros', autenticar(['bibliotecario']), async (req, res) => {
  const { isbn, titulo, autor, categoria, anio_publicacion } = req.body;
  try {
    const { rows } = await pools.bibliotecario.query(
      `INSERT INTO libro (isbn, titulo, autor, categoria, anio_publicacion, activo)
       VALUES ($1, $2, $3, $4, $5, true)
       RETURNING isbn, titulo, autor, categoria, anio_publicacion, activo`,
      [isbn, titulo, autor, categoria, anio_publicacion]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/libros/{isbn}:
 *   patch:
 *     summary: Actualizar metadatos de un libro (g80_bibliotecario)
 *     tags: [Libros]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: isbn
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Libro actualizado }
 */
app.patch('/api/libros/:isbn', autenticar(['bibliotecario']), async (req, res) => {
  const { titulo, autor, categoria, anio_publicacion } = req.body;
  try {
    const { rows } = await pools.bibliotecario.query(
      `UPDATE libro
       SET titulo = COALESCE($1, titulo),
           autor = COALESCE($2, autor),
           categoria = COALESCE($3, categoria),
           anio_publicacion = COALESCE($4, anio_publicacion)
       WHERE isbn = $5
       RETURNING isbn, titulo, autor, categoria, anio_publicacion, activo`,
      [titulo ?? null, autor ?? null, categoria ?? null, anio_publicacion ?? null, req.params.isbn]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Libro no encontrado' });
    res.json(rows[0]);
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/libros/carga:
 *   post:
 *     summary: Carga masiva de libros desde CSV (g80_bibliotecario)
 *     description: |
 *       Columnas: isbn, titulo, autor, categoria, anio_publicacion, ejemplares_disponibles.
 *       Mismas reglas que postgres/scripts/Proyecto/S14-carga-libros.sql. Las filas válidas se
 *       insertan en una sola transacción (libro + n ejemplares); las inválidas se devuelven con su motivo.
 *     tags: [Libros]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [contenido]
 *             properties:
 *               archivo: { type: string, example: "libros_semilla.csv" }
 *               contenido: { type: string, description: "Texto completo del CSV, con encabezado" }
 *     responses:
 *       200: { description: "Resumen: cargadas, ejemplares creados y rechazadas (línea, contenido, motivo)" }
 *       400: { description: Archivo vacío o con demasiadas filas }
 */
app.post('/api/libros/carga', autenticar(['bibliotecario']), async (req, res) => {
  const { archivo = 'archivo.csv', contenido } = req.body ?? {};
  if (!contenido?.trim()) return res.status(400).json({ error: 'El archivo está vacío' });
  try {
    const isbns = String(contenido).split(/\r?\n/).slice(1)
      .map(l => (l.split(',')[0] ?? '').trim().replace(/[- ]/g, '')).filter(Boolean);
    const { rows: existentes } = await pools.bibliotecario.query(
      'SELECT isbn FROM libro WHERE isbn = ANY($1::varchar[])', [isbns]
    );
    const filas = validarLibros(contenido, new Set(existentes.map(r => r.isbn)));
    if (filas.length === 0) return res.status(400).json({ error: 'El archivo no tiene filas de datos' });
    if (filas.length > MAX_FILAS) return res.status(400).json({ error: `Máximo ${MAX_FILAS} filas por archivo` });

    const validas = filas.filter(f => !f.motivo);
    let ejemplares = 0;
    if (validas.length > 0) {
      ejemplares = await enTransaccion(pools.bibliotecario, async (db) => {
        await db.query(
          `INSERT INTO libro (isbn, titulo, autor, categoria, anio_publicacion)
           SELECT x.isbn, x.titulo, x.autor, NULLIF(x.categoria, ''), x.anio
           FROM unnest($1::varchar[], $2::varchar[], $3::varchar[], $4::varchar[], $5::int[])
                AS x(isbn, titulo, autor, categoria, anio)`,
          [validas.map(f => f.isbn), validas.map(f => f.titulo), validas.map(f => f.autor),
           validas.map(f => f.categoria), validas.map(f => Number(f.anio))]
        );
        // ejemplares_disponibles = n  ->  copias 1..n
        const { rowCount } = await db.query(
          `INSERT INTO ejemplar (isbn, numero_ejemplar)
           SELECT x.isbn, g
           FROM unnest($1::varchar[], $2::int[]) AS x(isbn, n)
           CROSS JOIN LATERAL generate_series(1, x.n) AS g`,
          [validas.map(f => f.isbn), validas.map(f => Number(f.ejemplares))]
        );
        return rowCount;
      });
    }
    res.json(resumen(filas, { archivo, ejemplares }));
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/libros/{isbn}/ejemplares:
 *   post:
 *     summary: Agregar ejemplares (copias físicas) a un libro activo (g80_bibliotecario)
 *     tags: [Libros]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: isbn
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               cantidad: { type: integer, minimum: 1, maximum: 20, example: 1 }
 *     responses:
 *       201: { description: Ejemplares creados con su número consecutivo }
 *       400: { description: Cantidad inválida }
 *       404: { description: Libro no encontrado o dado de baja }
 */
app.post('/api/libros/:isbn/ejemplares', autenticar(['bibliotecario']), async (req, res) => {
  const cantidad = Number(req.body?.cantidad ?? 1);
  if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 20) {
    return res.status(400).json({ error: 'La cantidad debe ser un entero entre 1 y 20' });
  }
  try {
    const libro = await pools.bibliotecario.query(
      'SELECT 1 FROM libro WHERE isbn = $1 AND activo = true',
      [req.params.isbn]
    );
    if (libro.rowCount === 0) return res.status(404).json({ error: 'Libro no encontrado o dado de baja' });

    // Numeración consecutiva a partir del último ejemplar del libro
    const { rows } = await pools.bibliotecario.query(
      `INSERT INTO ejemplar (isbn, numero_ejemplar)
       SELECT $1::varchar, COALESCE((SELECT max(numero_ejemplar) FROM ejemplar WHERE isbn = $1::varchar), 0) + g
       FROM generate_series(1, $2::int) AS g
       RETURNING numero_ejemplar`,
      [req.params.isbn, cantidad]
    );
    res.status(201).json({
      mensaje: `${rows.length} ejemplar(es) agregado(s)`,
      numeros: rows.map(r => r.numero_ejemplar)
    });
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/libros/{isbn}:
 *   delete:
 *     summary: Baja lógica de un libro (activo = false) (g80_bibliotecario)
 *     tags: [Libros]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: isbn
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Libro desactivado }
 */
app.delete('/api/libros/:isbn', autenticar(['bibliotecario']), async (req, res) => {
  try {
    const { rows } = await pools.bibliotecario.query(
      'UPDATE libro SET activo = false WHERE isbn = $1 RETURNING isbn, titulo, activo',
      [req.params.isbn]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Libro no encontrado' });
    res.json({ mensaje: 'Libro dado de baja lógicamente', libro: rows[0] });
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

// =====================================================================
// LECTORES Y MIS PRÉSTAMOS
// =====================================================================

/**
 * @openapi
 * /api/mis-prestamos:
 *   get:
 *     summary: Consultar historial de préstamos del lector autenticado (g80_lector)
 *     tags: [Lectores]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Historial de préstamos propios }
 */
app.get('/api/mis-prestamos', autenticar(['lector']), async (req, res) => {
  try {
    const { rows } = await pools.lector.query('SELECT * FROM prestamos_de($1)', [req.usuario.id]);
    res.json(rows);
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/lectores:
 *   get:
 *     summary: Listar lectores registrados (g80_bibliotecario)
 *     tags: [Lectores]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Lista de lectores sin password_hash }
 */
app.get('/api/lectores', autenticar(['bibliotecario']), async (_req, res) => {
  try {
    const { rows } = await pools.bibliotecario.query(
      `SELECT u.id, u.documento, u.nombres, u.apellidos, u.correo, u.telefono, u.activo
       FROM usuario u
       JOIN rol r ON r.id = u.id_rol
       WHERE r.nombre = 'lector'
       ORDER BY u.apellidos, u.nombres`
    );
    res.json(rows);
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/lectores:
 *   post:
 *     summary: Registrar un nuevo lector (g80_bibliotecario)
 *     tags: [Lectores]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Lector creado }
 */
app.post('/api/lectores', autenticar(['bibliotecario']), async (req, res) => {
  const { documento, nombres, apellidos, correo, telefono, password } = req.body;
  try {
    const hash = await bcrypt.hash(password ?? documento, 10);
    const { rows } = await pools.bibliotecario.query(
      `INSERT INTO usuario (documento, nombres, apellidos, correo, telefono, password_hash, id_rol)
       VALUES ($1, $2, $3, lower(trim($4)), $5, $6, (SELECT id FROM rol WHERE nombre = 'lector'))
       RETURNING id, documento, nombres, apellidos, correo, telefono, activo`,
      [documento, nombres, apellidos, correo, telefono ?? null, hash]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/lectores/carga:
 *   post:
 *     summary: Carga masiva de lectores desde CSV (g80_bibliotecario)
 *     description: |
 *       Columnas: documento, nombres, apellidos, correo, telefono.
 *       Mismas reglas que postgres/scripts/Proyecto/S14-carga-lectores.sql. La contraseña inicial
 *       de cada lector es su documento, guardada con hash bcrypt (nunca en texto plano).
 *     tags: [Lectores]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [contenido]
 *             properties:
 *               archivo: { type: string, example: "lectores_semilla.csv" }
 *               contenido: { type: string, description: "Texto completo del CSV, con encabezado" }
 *     responses:
 *       200: { description: "Resumen: cargadas y rechazadas (línea, contenido, motivo)" }
 *       400: { description: Archivo vacío o con demasiadas filas }
 */
app.post('/api/lectores/carga', autenticar(['bibliotecario']), async (req, res) => {
  const { archivo = 'archivo.csv', contenido } = req.body ?? {};
  if (!contenido?.trim()) return res.status(400).json({ error: 'El archivo está vacío' });
  try {
    const lineas = String(contenido).split(/\r?\n/).slice(1).map(l => l.split(',').map(c => c.trim()));
    const { rows: existentes } = await pools.bibliotecario.query(
      `SELECT documento, correo FROM usuario
       WHERE documento = ANY($1::varchar[]) OR correo = ANY($2::varchar[])`,
      [lineas.map(c => c[0] ?? ''), lineas.map(c => (c[3] ?? '').toLowerCase())]
    );
    const filas = validarLectores(
      contenido,
      new Set(existentes.map(r => r.documento)),
      new Set(existentes.map(r => r.correo))
    );
    if (filas.length === 0) return res.status(400).json({ error: 'El archivo no tiene filas de datos' });
    if (filas.length > MAX_FILAS) return res.status(400).json({ error: `Máximo ${MAX_FILAS} filas por archivo` });

    const validas = filas.filter(f => !f.motivo);
    if (validas.length > 0) {
      // Contraseña inicial = documento, con hash bcrypt (igual que el script S14)
      const hashes = await Promise.all(validas.map(f => bcrypt.hash(f.documento, 10)));
      await enTransaccion(pools.bibliotecario, (db) => db.query(
        `INSERT INTO usuario (documento, nombres, apellidos, correo, telefono, password_hash, id_rol)
         SELECT x.documento, x.nombres, x.apellidos, x.correo, NULLIF(x.telefono, ''), x.hash,
                (SELECT id FROM rol WHERE nombre = 'lector')
         FROM unnest($1::varchar[], $2::varchar[], $3::varchar[], $4::varchar[], $5::varchar[], $6::varchar[])
              AS x(documento, nombres, apellidos, correo, telefono, hash)`,
        [validas.map(f => f.documento), validas.map(f => f.nombres), validas.map(f => f.apellidos),
         validas.map(f => f.correo), validas.map(f => f.telefono), hashes]
      ));
    }
    res.json(resumen(filas, { archivo }));
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/lectores/{id}:
 *   patch:
 *     summary: Actualizar datos de un lector (g80_bibliotecario)
 *     tags: [Lectores]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Lector actualizado }
 */
app.patch('/api/lectores/:id', autenticar(['bibliotecario']), async (req, res) => {
  const { nombres, apellidos, correo, telefono } = req.body;
  try {
    const { rows } = await pools.bibliotecario.query(
      `UPDATE usuario
       SET nombres = COALESCE($1, nombres),
           apellidos = COALESCE($2, apellidos),
           correo = COALESCE(lower(trim($3)), correo),
           telefono = COALESCE($4, telefono)
       WHERE id = $5 AND id_rol = (SELECT id FROM rol WHERE nombre = 'lector')
       RETURNING id, documento, nombres, apellidos, correo, telefono, activo`,
      [nombres ?? null, apellidos ?? null, correo ?? null, telefono ?? null, req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Lector no encontrado' });
    res.json(rows[0]);
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/lectores/{id}:
 *   delete:
 *     summary: Baja lógica de un lector (activo = false) (g80_bibliotecario)
 *     tags: [Lectores]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Lector desactivado }
 */
app.delete('/api/lectores/:id', autenticar(['bibliotecario']), async (req, res) => {
  try {
    const { rows } = await pools.bibliotecario.query(
      `UPDATE usuario SET activo = false
       WHERE id = $1 AND id_rol = (SELECT id FROM rol WHERE nombre = 'lector')
       RETURNING id, documento, nombres, apellidos, activo`,
      [req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Lector no encontrado' });
    res.json({ mensaje: 'Lector dado de baja lógicamente', lector: rows[0] });
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

// =====================================================================
// PRÉSTAMOS Y DEVOLUCIONES (g80_bibliotecario + CALL SECURITY DEFINER)
// =====================================================================

/**
 * @openapi
 * /api/prestamos:
 *   get:
 *     summary: Listar préstamos abiertos (activos y en mora) desde la vista prestamo_estado (g80_bibliotecario)
 *     tags: [Préstamos]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Préstamos sin devolución, los vencidos primero }
 */
app.get('/api/prestamos', autenticar(['bibliotecario']), async (_req, res) => {
  try {
    const { rows } = await pools.bibliotecario.query(
      `SELECT pe.id, pe.isbn, l.titulo, pe.numero_ejemplar,
              u.documento AS documento_lector,
              u.nombres || ' ' || u.apellidos AS lector,
              pe.fecha_prestamo, pe.fecha_esperada_devolucion, pe.estado
       FROM prestamo_estado pe
       JOIN libro l   ON l.isbn = pe.isbn
       JOIN usuario u ON u.id = pe.id_lector
       WHERE pe.estado <> 'devuelto'
       ORDER BY pe.fecha_esperada_devolucion, pe.id`
    );
    res.json(rows);
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/prestamos:
 *   post:
 *     summary: Registrar préstamo mediante CALL registrar_prestamo (g80_bibliotecario)
 *     tags: [Préstamos]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [documento_lector, isbn]
 *             properties:
 *               documento_lector: { type: string }
 *               isbn: { type: string }
 *     responses:
 *       201: { description: Préstamo registrado }
 *       422: { description: Regla de negocio incumplida (mora, límite de 3, sin stock) }
 */
app.post('/api/prestamos', autenticar(['bibliotecario']), async (req, res) => {
  const { documento_lector, isbn } = req.body;
  try {
    await pools.bibliotecario.query(
      'CALL registrar_prestamo($1, $2, $3)',
      [documento_lector, isbn, req.usuario.documento]
    );
    res.status(201).json({ mensaje: 'Préstamo registrado exitosamente' });
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/prestamos/{id}/devolucion:
 *   post:
 *     summary: Registrar devolución mediante CALL registrar_devolucion (g80_bibliotecario)
 *     tags: [Préstamos]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Devolución registrada }
 */
app.post('/api/prestamos/:id/devolucion', autenticar(['bibliotecario']), async (req, res) => {
  try {
    await pools.bibliotecario.query(
      'CALL registrar_devolucion($1, $2)',
      [Number(req.params.id), req.usuario.documento]
    );
    res.json({ mensaje: 'Devolución registrada exitosamente' });
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

// =====================================================================
// CUENTAS DE USUARIO (g80_administrador)
// =====================================================================

/**
 * @openapi
 * /api/cuentas:
 *   get:
 *     summary: Listar todas las cuentas de usuario (g80_administrador)
 *     tags: [Cuentas]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Lista de cuentas }
 */
app.get('/api/cuentas', autenticar(['administrador']), async (_req, res) => {
  try {
    const { rows } = await pools.administrador.query(
      `SELECT u.id, u.documento, u.nombres, u.apellidos, u.correo, u.telefono, u.activo, r.nombre AS perfil
       FROM usuario u
       JOIN rol r ON r.id = u.id_rol
       ORDER BY u.id`
    );
    res.json(rows);
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/cuentas:
 *   post:
 *     summary: Crear cuenta con perfil específico (g80_administrador)
 *     tags: [Cuentas]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Cuenta creada }
 */
app.post('/api/cuentas', autenticar(['administrador']), async (req, res) => {
  const { documento, nombres, apellidos, correo, telefono, password, perfil } = req.body;
  try {
    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pools.administrador.query(
      `INSERT INTO usuario (documento, nombres, apellidos, correo, telefono, password_hash, id_rol)
       VALUES ($1, $2, $3, lower(trim($4)), $5, $6, (SELECT id FROM rol WHERE nombre = $7))
       RETURNING id, documento, nombres, apellidos, correo, telefono, activo`,
      [documento, nombres, apellidos, correo, telefono ?? null, hash, perfil]
    );
    res.status(201).json({ ...rows[0], perfil });
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

/**
 * @openapi
 * /api/cuentas/{id}:
 *   patch:
 *     summary: Actualizar cuenta, estado o contraseña (g80_administrador)
 *     tags: [Cuentas]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Cuenta actualizada }
 */
app.patch('/api/cuentas/:id', autenticar(['administrador']), async (req, res) => {
  const { nombres, apellidos, correo, telefono, password, activo, perfil } = req.body;
  try {
    const hash = password ? await bcrypt.hash(password, 10) : null;
    const { rows } = await pools.administrador.query(
      `UPDATE usuario
       SET nombres = COALESCE($1, nombres),
           apellidos = COALESCE($2, apellidos),
           correo = COALESCE(lower(trim($3)), correo),
           telefono = COALESCE($4, telefono),
           password_hash = COALESCE($5, password_hash),
           activo = COALESCE($6, activo),
           id_rol = COALESCE((SELECT id FROM rol WHERE nombre = $7), id_rol)
       WHERE id = $8
       RETURNING id, documento, nombres, apellidos, correo, telefono, activo`,
      [nombres ?? null, apellidos ?? null, correo ?? null, telefono ?? null, hash, activo ?? null, perfil ?? null, req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Cuenta no encontrada' });
    res.json(rows[0]);
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

// =====================================================================
// REPORTES DE AUDITORÍA (g80_auditor)
// =====================================================================

/**
 * @openapi
 * /api/reportes/{tipo}:
 *   get:
 *     summary: Consultar vistas de reporte por lista blanca (g80_auditor)
 *     tags: [Reportes]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: tipo
 *         required: true
 *         schema:
 *           type: string
 *           enum: [mas-prestados, mas-leen, morosos, en-mora]
 *     responses:
 *       200: { description: Filas del reporte }
 *       404: { description: Reporte no válido }
 */
app.get('/api/reportes/:tipo', autenticar(['auditor']), async (req, res) => {
  const vistas = {
    'mas-prestados': 'reporte_libros_mas_prestados',
    'mas-leen':      'reporte_lectores_que_mas_leen',
    'morosos':       'reporte_lectores_morosos',
    'en-mora':       'reporte_prestamos_en_mora',
  };
  const vista = vistas[req.params.tipo];
  if (!vista) return res.status(404).json({ error: 'Reporte no válido' });

  try {
    const { rows } = await pools.auditor.query(`SELECT * FROM ${vista}`);
    res.json(rows);
  } catch (err) {
    manejarErrorPg(err, res);
  }
});

const puerto = Number(process.env.PORT ?? 3000);
app.listen(puerto, () => {
  console.log(`API Biblioteca Grupo 80 escuchando en http://localhost:${puerto}`);
  console.log(`Documentación OpenAPI disponible en http://localhost:${puerto}/docs`);
});