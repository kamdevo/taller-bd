import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { pools } from './pools.js';

const app = express();
app.use(express.json()); // Necesario para leer JSON en los POST/PUT

const JWT_SECRET = process.env.JWT_SECRET ?? 'clave_secreta_grupo_80';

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
      req.usuario = usuario; // { id, documento, perfil }
      next();
    } catch {
      return res.status(401).json({ error: 'Token inválido o expirado' });
    }
  };
}

// --- 1. LOGIN (usa g80_autenticador) ---
app.post('/api/login', async (req, res) => {
  const { identificador, password } = req.body;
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
    res.status(500).json({ error: err.message });
  }
});

// --- 2. CATÁLOGO PÚBLICO O DE LECTOR (usa g80_lector) ---
app.get('/api/catalogo', async (req, res) => {
  try {
    const { rows } = await pools.lector.query('SELECT * FROM catalogo ORDER BY titulo');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/libros/:isbn', async (req, res) => {
  try {
    const { rows } = await pools.lector.query(
      'SELECT * FROM catalogo WHERE isbn = $1',
      [req.params.isbn]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Libro no encontrado' });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- 3. HISTORIAL DEL LECTOR (usa g80_lector) ---
app.get('/api/mis-prestamos', autenticar(['lector']), async (req, res) => {
  try {
    const { rows } = await pools.lector.query(
      'SELECT * FROM prestamos_de($1)',
      [req.usuario.id]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- 4. PRÉSTAMOS Y DEVOLUCIONES (usa g80_bibliotecario + CALL) ---
app.post('/api/prestamos', autenticar(['bibliotecario']), async (req, res) => {
  const { documento_lector, isbn } = req.body;
  try {
    // Llamamos a tu procedimiento almacenado; el documento del bibliotecario sale del token
    await pools.bibliotecario.query(
      'CALL registrar_prestamo($1, $2, $3)',
      [documento_lector, isbn, req.usuario.documento]
    );
    res.status(201).json({ mensaje: 'Préstamo registrado exitosamente' });
  } catch (err) {
    // Aquí llegan los RAISE EXCEPTION de tu SQL (mora, límite de 3, sin ejemplares, etc.)
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/devoluciones', autenticar(['bibliotecario']), async (req, res) => {
  const { id_prestamo } = req.body;
  try {
    await pools.bibliotecario.query(
      'CALL registrar_devolucion($1, $2)',
      [id_prestamo, req.usuario.documento]
    );
    res.json({ mensaje: 'Devolución registrada exitosamente' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- 5. REPORTES DE AUDITORÍA (usa g80_auditor) ---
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
    res.status(500).json({ error: err.message });
  }
});

const puerto = Number(process.env.PORT ?? 3000);
app.listen(puerto, () => {
  console.log(`API Biblioteca Grupo 80 escuchando en http://localhost:${puerto}`);
});
