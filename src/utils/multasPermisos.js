const MOTIVOS_GENERALES = [
  'retraso',
  'inasistencia injustificada',
  'simbolos',
  'incumplimiento de tareas',
];

export function normalizarTexto(texto) {
  return (texto || '')
    .toString()
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Determina el comité normalizado al que pertenece una multa
 * usando `comite_origen` si existe, o infiriéndolo de `motivo`.
 */
export function obtenerComiteDeMulta(multa, comitesCatalogo = []) {
  if (multa?.comite_origen && normalizarTexto(multa.comite_origen)) {
    return normalizarTexto(multa.comite_origen);
  }

  const motivoNorm = normalizarTexto(multa?.motivo);
  if (!motivoNorm) return 'economico';

  if (MOTIVOS_GENERALES.includes(motivoNorm)) {
    return 'economico';
  }

  for (const comiteNombre of comitesCatalogo) {
    const cNorm = normalizarTexto(comiteNombre);
    if (cNorm && motivoNorm.includes(cNorm)) {
      return cNorm;
    }
  }

  if (motivoNorm.startsWith('incumplimiento de ')) {
    return motivoNorm.slice('incumplimiento de '.length).trim();
  }
  if (motivoNorm.startsWith('incumplimiento ')) {
    return motivoNorm.slice('incumplimiento '.length).trim();
  }

  return 'economico';
}

export function esCoordinacionOAdmin(rol) {
  const rolNorm = normalizarTexto(rol);
  return rolNorm === 'coordinacion' || rolNorm === 'admin';
}

/**
 * Valida si un usuario (`autor` con rol, comite y puede_poner_multas)
 * tiene autorización para eliminar una multa relacionada a un comité.
 */
export function puedeUsuarioEliminarMulta(autor, multa, comitesCatalogo = []) {
  if (!autor) return false;
  if (esCoordinacionOAdmin(autor.rol)) return true;

  if (!autor.puede_poner_multas) return false;

  const rolNorm = normalizarTexto(autor.rol);
  const comiteAutor = normalizarTexto(
    autor.comite || (rolNorm === 'integracion' ? 'integracion' : '')
  );
  if (!comiteAutor) return false;

  const comiteMulta = obtenerComiteDeMulta(multa, comitesCatalogo);
  return comiteAutor === comiteMulta;
}

/**
 * Valida si un usuario puede crear una multa con determinado motivo.
 */
export function puedeUsuarioCrearMulta(autor, motivo, comitesCatalogo = []) {
  if (!autor) return false;
  if (esCoordinacionOAdmin(autor.rol)) return true;

  if (!autor.puede_poner_multas) return false;

  const rolNorm = normalizarTexto(autor.rol);
  const comiteAutor = normalizarTexto(
    autor.comite || (rolNorm === 'integracion' ? 'integracion' : '')
  );
  if (!comiteAutor) return false;

  const comiteDestino = obtenerComiteDeMulta({ motivo }, comitesCatalogo);
  return comiteAutor === comiteDestino;
}
