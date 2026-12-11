-- =====================================================================
-- 04_datos_semilla.sql · Carga inicial limpia para el proyecto
-- Se ejecuta automáticamente después de 01_esquema.sql, 02_programacion.sql
-- y 03_reportes.sql cuando postgres/data/ está vacía.
--
-- Carga libros, ejemplares, lectores y las cuentas iniciales de los
-- perfiles administrativos (bibliotecario, administrador y auditor),
-- dejando las tablas prestamo y devolucion vacías (0 préstamos).
-- =====================================================================
\set ON_ERROR_STOP on
SET search_path TO biblioteca, public;

-- 1. Cargar libros y ejemplares semilla (32 libros + sus copias)
\set archivo '/scripts/datos/libros_semilla.csv'
\i /scripts/Proyecto/S14-carga-libros.sql

-- 2. Cargar lectores semilla (20 lectores; contraseña inicial = su documento)
\set archivo '/scripts/datos/lectores_semilla.csv'
\i /scripts/Proyecto/S14-carga-lectores.sql
\unset archivo

-- 3. Insertar cuentas iniciales de Bibliotecario, Administrador y Auditor
--    (hashes bcrypt generados con pgcrypto, compatibles con bcryptjs en Node.js)
INSERT INTO usuario (documento, nombres, apellidos, correo, telefono, password_hash, id_rol)
VALUES
  (
    '9000000001',
    'Bibliotecario',
    'De Prueba',
    'bibliotecario.prueba@correo-ejemplo.edu.co',
    '3009000001',
    crypt('9000000001', gen_salt('bf', 10)),
    (SELECT id FROM rol WHERE nombre = 'bibliotecario')
  ),
  (
    '9000000002',
    'Jorge',
    'Administrador Sistema',
    'admin@biblioteca.edu.co',
    '3009000002',
    crypt('admin2026', gen_salt('bf', 10)),
    (SELECT id FROM rol WHERE nombre = 'administrador')
  ),
  (
    '9000000003',
    'Lucia',
    'Auditora Reportes',
    'auditor@biblioteca.edu.co',
    '3009000003',
    crypt('auditor2026', gen_salt('bf', 10)),
    (SELECT id FROM rol WHERE nombre = 'auditor')
  )
ON CONFLICT (documento) DO NOTHING;
