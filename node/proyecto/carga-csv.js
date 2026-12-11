// =====================================================================
// carga-csv.js · Lectura y validación de CSV para la carga masiva
// Grupo 80 · Proyecto Biblioteca
//
// Replica las reglas de postgres/scripts/Proyecto/S14-carga-libros.sql y
// S14-carga-lectores.sql, para que la carga desde la web rechace exactamente
// las mismas líneas (y con el mismo motivo) que la carga por psql.
//
// Formato: separador coma, sin comillas (igual que los scripts S14).
// La línea 1 es el encabezado; las líneas en blanco se omiten, pero el número
// de línea original se conserva para poder reportar el error.
// =====================================================================

export const MAX_FILAS = 1000;

// Parte el texto en líneas numeradas (desde 2, la 1 es el encabezado)
function lineasDeDatos(texto) {
  return String(texto ?? '')
    .replace(/^﻿/, '')          // BOM que agrega Excel al guardar como CSV UTF-8
    .split(/\r?\n/)
    .map((contenido, i) => ({ linea: i + 1, contenido }))
    .filter(l => l.linea > 1 && l.contenido.trim() !== '');
}

const campos = contenido => contenido.split(',').map(c => c.trim());

// Marca como rechazada toda fila válida cuya clave ya apareció antes en el archivo
function marcarRepetidos(filas, clave, nombre) {
  const primera = new Map();
  for (const f of filas) {
    if (f.motivo) continue;
    const valor = f[clave];
    if (primera.has(valor)) {
      f.motivo = `${nombre} repetido en el archivo (primera aparición en la línea ${primera.get(valor)})`;
    } else {
      primera.set(valor, f.linea);
    }
  }
}

// ---------------------------------------------------------------------
// LIBROS: isbn, titulo, autor, categoria, anio_publicacion, ejemplares_disponibles
// ---------------------------------------------------------------------
export function validarLibros(texto, isbnExistentes) {
  const anioActual = new Date().getFullYear();
  const filas = lineasDeDatos(texto).map(({ linea, contenido }) => {
    const c = campos(contenido);
    const f = {
      linea, contenido,
      isbn: (c[0] ?? '').replace(/[- ]/g, ''),   // corrección mecánica: sin guiones ni espacios
      titulo: c[1] ?? '', autor: c[2] ?? '', categoria: c[3] ?? '',
      anio: c[4] ?? '', ejemplares: c[5] ?? '',
      motivo: null
    };
    f.motivo =
      c.length !== 6                               ? `tiene ${c.length} columnas, se esperaban 6` :
      f.isbn === ''                                ? 'isbn vacío' :
      !/^[0-9]{13}$/.test(f.isbn)                  ? 'isbn no tiene 13 dígitos' :
      f.titulo === ''                              ? 'título vacío' :
      f.autor === ''                               ? 'autor vacío' :
      f.titulo.length > 200                        ? 'título supera 200 caracteres' :
      f.autor.length > 150                         ? 'autor supera 150 caracteres' :
      f.categoria.length > 80                      ? 'categoría supera 80 caracteres' :
      !/^[0-9]{1,4}$/.test(f.anio)                 ? 'año no numérico' :
      (+f.anio < 1450 || +f.anio > anioActual)     ? 'año fuera de rango' :
      !/^-?[0-9]{1,4}$/.test(f.ejemplares)         ? 'ejemplares no numérico' :
      +f.ejemplares < 0                            ? 'ejemplares negativo' :
      isbnExistentes.has(f.isbn)                   ? 'isbn ya existe en el catálogo' :
      null;
    return f;
  });
  marcarRepetidos(filas, 'isbn', 'isbn');
  return filas;
}

// ---------------------------------------------------------------------
// LECTORES: documento, nombres, apellidos, correo, telefono
// ---------------------------------------------------------------------
export function validarLectores(texto, documentosExistentes, correosExistentes) {
  const filas = lineasDeDatos(texto).map(({ linea, contenido }) => {
    const c = campos(contenido);
    const f = {
      linea, contenido,
      documento: c[0] ?? '', nombres: c[1] ?? '', apellidos: c[2] ?? '',
      correo: (c[3] ?? '').toLowerCase(), telefono: c[4] ?? '',
      motivo: null
    };
    f.motivo =
      c.length !== 5                                         ? `tiene ${c.length} columnas, se esperaban 5` :
      f.documento === ''                                     ? 'documento vacío' :
      !/^[A-Za-z0-9]{4,20}$/.test(f.documento)               ? 'documento con formato inválido' :
      f.nombres === ''                                       ? 'nombres vacío' :
      f.apellidos === ''                                     ? 'apellidos vacío' :
      (f.nombres.length > 100 || f.apellidos.length > 100)   ? 'nombre o apellido supera 100 caracteres' :
      f.correo === ''                                        ? 'correo vacío' :
      !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.correo)           ? 'correo inválido' :
      f.correo.length > 150                                  ? 'correo supera 150 caracteres' :
      (f.telefono !== '' && !/^[0-9+() -]{7,20}$/.test(f.telefono)) ? 'teléfono con formato inválido' :
      documentosExistentes.has(f.documento)                  ? 'documento ya existe en usuarios' :
      correosExistentes.has(f.correo)                        ? 'correo ya existe en usuarios' :
      null;
    return f;
  });
  marcarRepetidos(filas, 'documento', 'documento');
  marcarRepetidos(filas, 'correo', 'correo');
  return filas;
}

// Resumen que devuelve la API (solo las rechazadas llevan detalle)
export function resumen(filas, extra = {}) {
  const rechazadas = filas.filter(f => f.motivo)
    .map(({ linea, contenido, motivo }) => ({ linea, contenido, motivo }));
  return { cargadas: filas.length - rechazadas.length, rechazadas, ...extra };
}
