import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import swaggerJsdoc from 'swagger-jsdoc';
import { apiReference } from '@scalar/express-api-reference';
import { pools } from './pools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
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