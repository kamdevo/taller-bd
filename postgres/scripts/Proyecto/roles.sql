-- =====================================================================
-- roles.sql · Roles de PostgreSQL, mínimo privilegio y puertas seguras
-- Grupo 80 · Proyecto Biblioteca
--
-- Uso manual (desde la raíz del repo, después de esquema/programación/reportes):
--   docker compose exec postgres psql -U curso -d curso -f /scripts/Proyecto/roles.sql
--
-- También se copia como postgres/init/05_roles.sql para arranque limpio.
-- No modifica 02_programacion.sql ni 03_reportes.sql.
--
-- Roles creados (ninguno es superusuario; contraseñas de desarrollo):
--   g80_lector        / lector_g80_2026
--   g80_bibliotecario / biblio_g80_2026
--   g80_administrador / admin_g80_2026
--   g80_auditor       / auditor_g80_2026
--   g80_autenticador  / login_g80_2026
-- =====================================================================
\set ON_ERROR_STOP on
SET search_path TO biblioteca, public;

-- 1. Idempotencia: borrar los roles si ya existen en el servidor
--    (DROP OWNED BY retira primero sus privilegios en esta base)
DO $$
DECLARE
    r text;
BEGIN
    FOREACH r IN ARRAY ARRAY[
        'g80_lector',
        'g80_bibliotecario',
        'g80_administrador',
        'g80_auditor',
        'g80_autenticador'
    ]
    LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
            EXECUTE format('DROP OWNED BY %I', r);
            EXECUTE format('DROP ROLE %I', r);
        END IF;
    END LOOP;
END;
$$;

-- 2. Crear los 5 roles con LOGIN (4 perfiles + rol técnico para verificar login)
CREATE ROLE g80_lector        LOGIN PASSWORD 'lector_g80_2026';
CREATE ROLE g80_bibliotecario LOGIN PASSWORD 'biblio_g80_2026';
CREATE ROLE g80_administrador LOGIN PASSWORD 'admin_g80_2026';
CREATE ROLE g80_auditor       LOGIN PASSWORD 'auditor_g80_2026';
CREATE ROLE g80_autenticador  LOGIN PASSWORD 'login_g80_2026';

-- 3. Objetos de apoyo necesarios para la API (sin modificar 02_programacion.sql ni 03_reportes.sql)

-- Catálogo con disponibilidad calculada desde ejemplar_estado
CREATE OR REPLACE VIEW biblioteca.catalogo AS
SELECT l.isbn,
       l.titulo,
       l.autor,
       l.categoria,
       l.anio_publicacion,
       count(e.numero_ejemplar) FILTER (WHERE e.activo)::integer               AS ejemplares,
       count(e.numero_ejemplar) FILTER (WHERE e.estado = 'disponible')::integer AS disponibles
FROM biblioteca.libro l
LEFT JOIN biblioteca.ejemplar_estado e ON e.isbn = l.isbn
WHERE l.activo = true
GROUP BY l.isbn, l.titulo, l.autor, l.categoria, l.anio_publicacion;

-- Funciones auxiliares de consulta de préstamos por lector
CREATE OR REPLACE FUNCTION biblioteca.prestamos_abiertos(p_id_lector integer)
RETURNS integer
LANGUAGE sql STABLE
AS $$
    SELECT count(*)::integer
    FROM biblioteca.prestamo p
    WHERE p.id_lector = p_id_lector
      AND NOT EXISTS (SELECT 1 FROM biblioteca.devolucion d WHERE d.id_prestamo = p.id);
$$;

CREATE OR REPLACE FUNCTION biblioteca.en_mora(p_id_lector integer)
RETURNS boolean
LANGUAGE sql STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM biblioteca.prestamo p
        WHERE p.id_lector = p_id_lector
          AND NOT EXISTS (SELECT 1 FROM biblioteca.devolucion d WHERE d.id_prestamo = p.id)
          AND p.fecha_esperada_devolucion < CURRENT_DATE
    );
$$;

-- Historial privado de un lector (evita darle SELECT sobre prestamo/prestamo_estado)
CREATE OR REPLACE FUNCTION biblioteca.prestamos_de(p_id_lector integer)
RETURNS TABLE (
    id                        integer,
    isbn                      varchar,
    titulo                    varchar,
    numero_ejemplar           integer,
    fecha_prestamo            date,
    fecha_esperada_devolucion date,
    fecha_devolucion          date,
    estado                    text,
    en_mora                   boolean
)
LANGUAGE sql STABLE
AS $$
    SELECT pe.id,
           pe.isbn,
           l.titulo,
           pe.numero_ejemplar,
           pe.fecha_prestamo,
           pe.fecha_esperada_devolucion,
           pe.fecha_devolucion,
           pe.estado,
           (pe.estado = 'en_mora') AS en_mora
    FROM biblioteca.prestamo_estado pe
    JOIN biblioteca.libro l ON l.isbn = pe.isbn
    WHERE pe.id_lector = p_id_lector
    ORDER BY pe.fecha_prestamo DESC, pe.id DESC;
$$;

-- Puerta única de autenticación: busca usuario activo por correo o documento
CREATE OR REPLACE FUNCTION biblioteca.cuenta_para_login(p_identificador varchar)
RETURNS TABLE (
    id            integer,
    documento     varchar,
    nombres       varchar,
    apellidos     varchar,
    correo        varchar,
    password_hash varchar,
    perfil        varchar
)
LANGUAGE sql STABLE
AS $$
    SELECT u.id,
           u.documento,
           u.nombres,
           u.apellidos,
           u.correo,
           u.password_hash,
           r.nombre AS perfil
    FROM biblioteca.usuario u
    JOIN biblioteca.rol r ON r.id = u.id_rol
    WHERE (u.correo = lower(trim(p_identificador)) OR u.documento = trim(p_identificador))
      AND u.activo = true;
$$;

-- 4. Segunda puerta: acceso al esquema biblioteca
GRANT USAGE ON SCHEMA biblioteca
    TO g80_lector, g80_bibliotecario, g80_administrador, g80_auditor, g80_autenticador;

-- 5. Cerrar ejecución por defecto a PUBLIC sobre todas las rutinas del esquema
REVOKE EXECUTE ON ALL ROUTINES IN SCHEMA biblioteca FROM PUBLIC;

-- 6. Blindar procedimientos y funciones puerta como SECURITY DEFINER
--    (se fija search_path para seguridad; incluye public porque pgcrypto vive ahí)
ALTER PROCEDURE biblioteca.registrar_prestamo(varchar, varchar, varchar)
    SECURITY DEFINER SET search_path = biblioteca, public, pg_temp;

ALTER PROCEDURE biblioteca.registrar_devolucion(integer, varchar)
    SECURITY DEFINER SET search_path = biblioteca, public, pg_temp;

ALTER FUNCTION biblioteca.fn_validar_prestamo()
    SECURITY DEFINER SET search_path = biblioteca, public, pg_temp;

ALTER FUNCTION biblioteca.prestamos_de(integer)
    SECURITY DEFINER SET search_path = biblioteca, public, pg_temp;

ALTER FUNCTION biblioteca.cuenta_para_login(varchar)
    SECURITY DEFINER SET search_path = biblioteca, public, pg_temp;

-- 7. Permisos por perfil (principio de mínimo privilegio)

-- 7.1 Lector: solo consulta el catálogo y su propio historial de préstamos
GRANT SELECT ON biblioteca.catalogo TO g80_lector;
GRANT EXECUTE ON FUNCTION biblioteca.prestamos_de(integer) TO g80_lector;

-- 7.2 Bibliotecario: gestiona libros, ejemplares y lectores (sin DELETE ni lectura de password_hash);
--     consulta préstamos/devoluciones y registra préstamos/devoluciones SOLO vía procedimientos
GRANT SELECT, INSERT, UPDATE ON biblioteca.libro, biblioteca.ejemplar TO g80_bibliotecario;
GRANT SELECT ON biblioteca.catalogo,
                 biblioteca.ejemplar_estado,
                 biblioteca.prestamo,
                 biblioteca.devolucion,
                 biblioteca.prestamo_estado,
                 biblioteca.rol
    TO g80_bibliotecario;

GRANT SELECT (id, documento, nombres, apellidos, correo, telefono, activo, id_rol)
    ON biblioteca.usuario TO g80_bibliotecario;
GRANT INSERT (documento, nombres, apellidos, correo, telefono, password_hash, id_rol)
    ON biblioteca.usuario TO g80_bibliotecario;
GRANT UPDATE (documento, nombres, apellidos, correo, telefono, activo)
    ON biblioteca.usuario TO g80_bibliotecario;

GRANT EXECUTE ON PROCEDURE biblioteca.registrar_prestamo(varchar, varchar, varchar),
                           biblioteca.registrar_devolucion(integer, varchar)
    TO g80_bibliotecario;
GRANT EXECUTE ON FUNCTION biblioteca.prestamos_de(integer),
                          biblioteca.en_mora(integer),
                          biblioteca.prestamos_abiertos(integer)
    TO g80_bibliotecario;

-- 7.3 Administrador: gestiona cuentas de usuario (puede escribir password_hash, nunca leerlo);
--     sin acceso a libros, ejemplares, préstamos ni reportes
GRANT SELECT ON biblioteca.rol TO g80_administrador;
GRANT SELECT (id, documento, nombres, apellidos, correo, telefono, activo, id_rol)
    ON biblioteca.usuario TO g80_administrador;
GRANT INSERT (documento, nombres, apellidos, correo, telefono, password_hash, id_rol)
    ON biblioteca.usuario TO g80_administrador;
GRANT UPDATE (documento, nombres, apellidos, correo, telefono, password_hash, activo, id_rol)
    ON biblioteca.usuario TO g80_administrador;

-- 7.4 Auditor: estrictamente lectura sobre las 4 vistas de reportes
GRANT SELECT ON biblioteca.reporte_libros_mas_prestados,
                 biblioteca.reporte_lectores_que_mas_leen,
                 biblioteca.reporte_lectores_morosos,
                 biblioteca.reporte_prestamos_en_mora
    TO g80_auditor;

-- 7.5 Autenticador: únicamente verifica credenciales al hacer login
GRANT EXECUTE ON FUNCTION biblioteca.cuenta_para_login(varchar) TO g80_autenticador;

-- 8. Resumen de verificación de privilegios en tablas y vistas
SELECT grantee AS rol,
       table_name AS objeto,
       string_agg(privilege_type, ', ' ORDER BY privilege_type) AS privilegios
FROM information_schema.role_table_grants
WHERE table_schema = 'biblioteca' AND grantee LIKE 'g80_%'
GROUP BY grantee, table_name
ORDER BY grantee, table_name;
