# Sistema de Gestión Bibliotecaria
**Proyecto Final · Bases de Datos (750006C)**  
**Universidad del Valle · Grupo 80**

### Integrantes
- **Andres Felipe Rengifo Rodriguez** — 202519613
- **Jose Manuel Cardona Gil** — 202521653
- **Juan Camilo Morales** — 202515391
- **Jorge Luis Castro** — 202517065

---

## 1. Descripción del Sistema y Arquitectura

Sistema web de gestión bibliotecaria diseñado bajo arquitectura en tres capas (**GUI Web → API REST → PostgreSQL**), donde la interfaz nunca se conecta directamente a la base de datos y cada perfil de usuario opera respaldado por su propio rol de PostgreSQL bajo el principio de mínimo privilegio.

| Capa / Servicio | Tecnología / Imagen | Función en el Proyecto | Acceso Local |
|---|---|---|---|
| **Base de datos** (`postgres`) | `postgres:16` | Motor relacional (esquema `biblioteca` en FNBC, PL/pgSQL y RBAC `g80_*`) | `localhost:5432` |
| **Backend / API + GUI** (`node`) | `node:26-alpine` (Express 5 + `pg`) | API REST, autenticación (`bcryptjs` + JWT), OpenAPI (`/docs`) y GUI estática | `http://localhost:3000` |
| **Administración BD** (`pgadmin`) | `dpage/pgadmin4:8` | Cliente gráfico opcional para inspeccionar tablas y vistas | `http://localhost:5050` |

---

## 2. Puesta en Marcha (Desde Cero con Docker)

**Requisitos:** **Docker Desktop** iniciado y puertos `3000`, `5432` y `5050` libres.

### Arranque rápido (con la base ya inicializada o primera vez)
```powershell
# 1. Levantar PostgreSQL, Node.js (API + GUI) y pgAdmin en segundo plano
docker compose up -d

# 2. Verificar que el servidor Express arrancó correctamente
docker compose logs -f node
```

### Apagar los contenedores (los datos persisten)
```powershell
docker compose down
```

### Reiniciar e inicializar la base de datos limpia desde cero
Ejecuta los 5 scripts de `postgres/init/` automáticamente (`01_esquema.sql` → `02_programacion.sql` → `03_reportes.sql` → `04_datos_semilla.sql` → `05_roles.sql`):

```powershell
docker compose down
Remove-Item -Recurse -Force postgres/data/pgdata
docker compose up -d
```

> **Nota sobre datos iniciales:** Al iniciar desde cero se cargan **32 libros**, **20 lectores semilla** y las cuentas base del personal, dejando `prestamo` y `devolucion` en **0**.  
> Si deseas poblar inmediatamente 100 préstamos y devoluciones de ejemplo para visualizar los reportes del auditor con históricos y moras, ejecuta:
> ```powershell
> docker compose exec postgres psql -U curso -d curso -f /scripts/Proyecto/datos-prueba.sql
> ```

### Accesos del sistema
- **Aplicación Web (Login y Panel):** `http://localhost:3000` (redirige a `/login`)
- **Documentación Interactiva API (OpenAPI / Scalar):** `http://localhost:3000/docs` (JSON en `http://localhost:3000/openapi.json`)
- **pgAdmin (opcional):** `http://localhost:5050` (`estudiante@curso.edu.co` / `curso`)

---

## 3. Usuarios de Prueba (Login de los 4 Perfiles)

Se puede iniciar sesión con el **correo electrónico** o el **número de documento**:

| Perfil | Correo | Documento | Contraseña | Rol PostgreSQL asociado |
|---|---|---|---|---|
| **Administrador** | `admin@biblioteca.edu.co` | `9000000002` | `admin2026` | `g80_administrador` |
| **Bibliotecario** | `bibliotecario.prueba@correo-ejemplo.edu.co` | `9000000001` | `9000000001` | `g80_bibliotecario` |
| **Auditor** | `auditor@biblioteca.edu.co` | `9000000003` | `auditor2026` | `g80_auditor` |
| **Lector (ejemplo)** | `mariana.gomez@correo-ejemplo.edu.co` | `1000000001` | `1000000001` | `g80_lector` |

*(Los 20 lectores semilla `1000000001` a `1000000020` tienen como contraseña inicial su número de documento, almacenada con hash bcrypt).*

---

## 4. Seguridad, Roles PostgreSQL y Reglas de Negocio

### Matriz de roles (`g80_*`, ninguno superusuario)
| Rol PostgreSQL | Qué puede hacer | Qué tiene bloqueado (`42501 permission denied`) |
|---|---|---|
| `g80_autenticador` | Ejecutar `cuenta_para_login(identificador)` (`SECURITY DEFINER`) para validar login. | Acceso directo a cualquier tabla o vista. |
| `g80_lector` | Consultar vista `catalogo` y ejecutar `prestamos_de(id)` (`SECURITY DEFINER`) usando su propio ID de sesión. | Leer `usuario`, `prestamo`, `devolucion` o reportes; modificar datos; consultar historial de otros lectores. |
| `g80_bibliotecario` | CRUD sin `DELETE` en `libro` y `ejemplar`; gestionar lectores en `usuario` (sin leer `password_hash` ni cambiar `id_rol`); consultar préstamos y ejecutar `CALL registrar_prestamo(...)` y `CALL registrar_devolucion(...)`. | `DELETE` en tablas; `INSERT`/`UPDATE` directo en `prestamo` o `devolucion`; leer `password_hash`; consultar los 4 reportes. |
| `g80_administrador` | Consultar `rol` y administrar cuentas en `usuario` (`SELECT` sin `password_hash`; `INSERT`/`UPDATE` con hash nuevo, estado e `id_rol`). | Leer hashes existentes; tocar libros, ejemplares, préstamos o reportes. |
| `g80_auditor` | `SELECT` exclusivamente sobre las 4 vistas de reportes (`reporte_*`). | Modificar cualquier dato o leer tablas base (`usuario`, `prestamo`, etc.). |

### Reglas de negocio (préstamos y devoluciones)
- El lector y el bibliotecario deben estar activos y tener el rol correspondiente.
- Un lector con préstamos en mora no puede recibir nuevos préstamos.
- Cada lector puede tener máximo **3 préstamos activos** simultáneos.
- Se asigna una copia física activa y libre, con un plazo de **14 días**.
- Un préstamo no se puede devolver dos veces; si hay mora, se informan los días de retraso.
- El trigger `validar_prestamo` aplica estas protecciones sobre el lector y la copia también ante `INSERT` directos en `prestamo`.

### Verificación de permisos en `psql`
```powershell
docker compose exec postgres psql -U curso -d curso -f /scripts/Proyecto/pruebas-permisos.sql
```

### Pruebas de procedimientos y trigger
```powershell
docker compose exec postgres psql -U curso -d curso -f /scripts/Proyecto/pruebas-programacion.sql
```

---

## 5. API REST y Endpoints Principales

Implementada en `node/proyecto/servidor.js` con 5 pools independientes (`node/proyecto/pools.js`), consultas parametrizadas (`$1, $2...`) contra inyección SQL y traducción de códigos `SQLSTATE` a HTTP (`P0001` → `422`, `23505`/`23503` → `409`, `42501` → `403`, `23514`/`22P02` → `400`).

| Método y Ruta | Perfil | Acción en PostgreSQL |
|---|---|---|
| `POST /api/login` | Público | `cuenta_para_login` (`g80_autenticador`) + `bcrypt.compare` + JWT |
| `GET /api/catalogo`, `GET /api/libros/:isbn` | Lector / Bibliotecario | `SELECT` sobre vista `catalogo` |
| `POST /api/libros`, `PATCH /api/libros/:isbn`, `DELETE /api/libros/:isbn` | Bibliotecario | Alta, edición y baja lógica (`activo = false`) |
| `POST /api/libros/:isbn/ejemplares` | Bibliotecario | Creación consecutiva de copias físicas |
| `POST /api/libros/carga`, `POST /api/lectores/carga` | Bibliotecario | Carga masiva CSV transaccional (`BEGIN/COMMIT/ROLLBACK`) |
| `GET /api/lectores`, `POST /api/lectores`, `PATCH /api/lectores/:id`, `DELETE /api/lectores/:id` | Bibliotecario | Gestión y baja lógica de lectores |
| `GET /api/mis-prestamos` | Lector | `prestamos_de(req.usuario.id)` |
| `GET /api/prestamos`, `POST /api/prestamos`, `POST /api/prestamos/:id/devolucion` | Bibliotecario | Vista `prestamo_estado`, `CALL registrar_prestamo`, `CALL registrar_devolucion` |
| `GET /api/cuentas`, `POST /api/cuentas`, `PATCH /api/cuentas/:id` | Administrador | Gestión de cuentas y roles con hash `bcrypt` |
| `GET /api/reportes/:tipo` (`mas-prestados`, `mas-leen`, `morosos`, `en-mora`) | Auditor | Lista blanca hacia las 4 vistas `reporte_*` |

---

## 6. Estructura del Repositorio

```text
taller-bd/
├── docker-compose.yml                # Orquestación: postgres:16, pgadmin4:8, node:26-alpine
├── README.md                         # Documentación principal del proyecto
├── postgres/
│   ├── init/                         # Scripts automáticos en base vacía (01 al 05)
│   │   ├── 01_esquema.sql            # Esquema FNBC, checks, FKs, índices y vistas de estado
│   │   ├── 02_programacion.sql       # Procedimientos y trigger validar_prestamo (Hito 4)
│   │   ├── 03_reportes.sql           # Vistas de los 4 reportes obligatorios
│   │   ├── 04_datos_semilla.sql      # 32 libros, 20 lectores y cuentas iniciales
│   │   └── 05_roles.sql              # 5 roles g80_*, SECURITY DEFINER y GRANT/REVOKE
│   └── scripts/
│       ├── Proyecto/                 # Scripts de carga CSV, normalización, datos-prueba, roles y pruebas
│       └── datos/                    # CSV semilla y archivos de prueba con errores
├── node/proyecto/                    # Backend Express + Frontend Web
│   ├── package.json                  # express, pg, bcryptjs, jsonwebtoken, swagger-jsdoc, scalar
│   ├── pools.js                      # 5 pools de conexión (uno por rol g80_*)
│   ├── carga-csv.js                  # Validación y resumen de carga masiva CSV
│   ├── servidor.js                   # API REST + documentación OpenAPI (/docs)
│   └── public/
│       ├── login.html                # Pantalla de autenticación
│       └── index.html                # Interfaz web adaptativa por perfil
└── entregas/                         # Evidencias y documentos de hitos anteriores (S14–S22)
```

---

## 7. Historial de Entregas

| Hito / Sesión | Contenido | Archivos y evidencias |
|---|---|---|
| **Hito 2** (S14) | Esquema con restricciones `CHECK` y carga masiva con bitácora de rechazos | [Mapeo y criterios](entregas/docs/S14-mapeo-y-criterios.md) · [Capturas](entregas/assets/Entrega_S14/) |
| **S16** | 4 reportes analíticos como vistas | [Consultas](entregas/SQL/s16/consultas.sql) · [Capturas](entregas/assets/Entrega_S16/) |
| **S19** | Diagnóstico y migración de 4 esquemas mal diseñados | [Casos](entregas/SQL/s19/casos.sql) |
| **Hito 3** (S20) | Normalización a FNBC e índices sobre claves foráneas | [Documento](entregas/SQL/S20/Entrega.MD) · [Migración](postgres/scripts/Proyecto/normalizacion.sql) |
| **Hito 4** (S22) | Procedimientos almacenados y trigger de negocio | [Pruebas](postgres/scripts/Proyecto/pruebas-programacion.sql) · [Capturas](entregas/assets/Entrega_S22/) |
