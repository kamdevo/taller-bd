-- =====================================================================
-- pruebas-permisos.sql · Verificación de privilegios por rol (Hito 5)
-- Grupo 80 · Proyecto Biblioteca
-- =====================================================================
SET search_path TO biblioteca, public;

-- 0. Verificar que NINGÚN rol de la aplicación es superusuario
SELECT rolname, rolsuper, rolcreaterole, rolcreatedb
FROM pg_roles
WHERE rolname LIKE 'g80_%'
ORDER BY rolname;

-- 1. Pruebas como g80_lector
SET ROLE g80_lector;
SELECT count(*) AS libros_catalogo FROM catalogo; -- PASA
SELECT * FROM prestamos_de(1);                   -- PASA

DO $$
BEGIN
    PERFORM * FROM usuario;
    RAISE EXCEPTION 'FALLO: g80_lector pudo leer usuario';
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK (42501): g80_lector bloqueado al leer tabla usuario';
END;
$$;

DO $$
BEGIN
    DELETE FROM libro WHERE isbn = '9780000000007';
    RAISE EXCEPTION 'FALLO: g80_lector pudo borrar en libro';
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK (42501): g80_lector bloqueado en DELETE sobre libro';
END;
$$;
RESET ROLE;

-- 2. Pruebas como g80_bibliotecario
SET ROLE g80_bibliotecario;
SELECT id, documento, nombres, correo FROM usuario LIMIT 2; -- PASA (columnas permitidas)

DO $$
BEGIN
    PERFORM password_hash FROM usuario LIMIT 1;
    RAISE EXCEPTION 'FALLO: g80_bibliotecario pudo leer password_hash';
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK (42501): g80_bibliotecario bloqueado al leer password_hash';
END;
$$;

DO $$
BEGIN
    INSERT INTO prestamo (id_lector, isbn, numero_ejemplar, id_bibliotecario)
    VALUES (1, '9780000000007', 1, 2);
    RAISE EXCEPTION 'FALLO: g80_bibliotecario insertó directo en prestamo';
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK (42501): g80_bibliotecario bloqueado en INSERT directo a prestamo (debe usar CALL)';
END;
$$;
RESET ROLE;

-- 3. Pruebas como g80_administrador
SET ROLE g80_administrador;
SELECT id, documento, nombres, activo FROM usuario LIMIT 2; -- PASA

DO $$
BEGIN
    PERFORM * FROM libro;
    RAISE EXCEPTION 'FALLO: g80_administrador pudo leer libro';
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK (42501): g80_administrador bloqueado en tabla libro';
END;
$$;
RESET ROLE;

-- 4. Pruebas como g80_auditor
SET ROLE g80_auditor;
SELECT count(*) AS total_morosos FROM reporte_lectores_morosos; -- PASA

DO $$
BEGIN
    PERFORM * FROM prestamo;
    RAISE EXCEPTION 'FALLO: g80_auditor pudo leer prestamo';
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK (42501): g80_auditor bloqueado en tabla base prestamo';
END;
$$;
RESET ROLE;

-- 5. Pruebas como g80_autenticador
SET ROLE g80_autenticador;
SELECT count(*) AS encontrado FROM cuenta_para_login('no_existe@biblioteca.local'); -- PASA

DO $$
BEGIN
    PERFORM * FROM catalogo;
    RAISE EXCEPTION 'FALLO: g80_autenticador pudo leer catalogo';
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK (42501): g80_autenticador bloqueado en catalogo';
END;
$$;
RESET ROLE;