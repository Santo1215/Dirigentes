import { Router } from 'express';
import pool from '../db/db.js';
import { auth } from '../middlewares/auth.js';
import {
  obtenerComiteDeMulta,
  puedeUsuarioCrearMulta,
  puedeUsuarioEliminarMulta,
} from '../utils/multasPermisos.js';

const router = Router();

async function obtenerCatalogoComites() {
  const res = await pool.query('SELECT nombre FROM comite');
  return res.rows.map((r) => r.nombre);
}

/* GET /multas */
router.get('/multas', auth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT m.id_multa, m.fecha, m.monto, m.motivo, m.detalle, m.comite_origen, m.id_dirigente, d.nombre, d.apellido, d.comite 
       FROM multa m 
       JOIN dirigente d ON m.id_dirigente = d.id_dirigente 
       WHERE LOWER(TRIM(COALESCE(d.rol, ''))) NOT IN ('asesoría', 'asesoria')
       ORDER BY m.fecha DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Error al obtener multas:', err);
    res.status(500).json({ error: 'Error al obtener multas' });
  }
});

/* GET /multas/dirigente/:id */
router.get('/multas/dirigente/:id', auth, async (req, res) => {
  const { id } = req.params;

  try {
    const result = await pool.query(
      `SELECT id_multa, fecha, monto, motivo, detalle, comite_origen, id_dirigente
       FROM multa
       WHERE id_dirigente = $1
         AND id_dirigente IN (
           SELECT id_dirigente FROM dirigente WHERE LOWER(TRIM(COALESCE(rol, ''))) NOT IN ('asesoría', 'asesoria')
         )
       ORDER BY fecha DESC`,
      [id]
    );

    res.json(result.rows);
  } catch (err) {
    console.error('Error al obtener multas del dirigente:', err);
    res.status(500).json({ error: 'Error al obtener multas del dirigente' });
  }
});

/* POST /multas */
router.post('/multas', auth, async (req, res) => {
  const { id_dirigente, Detalle, monto, motivo } = req.body;

  if (!id_dirigente || !monto || !motivo) {
    return res.status(400).json({ error: 'Datos incompletos' });
  }

  try {
    const idAutor = req.user.id_dirigente;
    const [checkRes, comitesCatalogo] = await Promise.all([
      pool.query(
        `SELECT d.rol, d.comite, COALESCE(c.puede_poner_multas, false) AS puede_poner_multas
         FROM dirigente d
         LEFT JOIN comite c ON LOWER(TRIM(c.nombre)) = LOWER(TRIM(d.comite))
         WHERE d.id_dirigente = $1`,
        [idAutor]
      ),
      obtenerCatalogoComites(),
    ]);

    const autor = checkRes.rows[0];
    if (!puedeUsuarioCrearMulta(autor, motivo, comitesCatalogo)) {
      return res.status(403).json({
        error: 'No tienes permisos para asignar multas de este comité o motivo',
      });
    }

    const comiteOrigen = obtenerComiteDeMulta({ motivo }, comitesCatalogo);

    const result = await pool.query(
      `INSERT INTO multa (id_dirigente, detalle, monto, motivo, comite_origen)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [id_dirigente, Detalle || null, monto, motivo, comiteOrigen]
    );

    res.json({
      mensaje: 'Multa registrada correctamente',
      multa: result.rows[0],
    });
  } catch (err) {
    console.error('Error al registrar multa:', err);
    res.status(500).json({ error: 'Error al registrar multa' });
  }
});

/* DELETE /multa/:id */
router.delete('/multa/:id', auth, async (req, res) => {
  const { id } = req.params;
  try {
    const idAutor = req.user.id_dirigente;
    const [checkRes, multaRes, comitesCatalogo] = await Promise.all([
      pool.query(
        `SELECT d.rol, d.comite, COALESCE(c.puede_poner_multas, false) AS puede_poner_multas
         FROM dirigente d
         LEFT JOIN comite c ON LOWER(TRIM(c.nombre)) = LOWER(TRIM(d.comite))
         WHERE d.id_dirigente = $1`,
        [idAutor]
      ),
      pool.query(
        `SELECT id_multa, motivo, comite_origen FROM multa WHERE id_multa = $1`,
        [id]
      ),
      obtenerCatalogoComites(),
    ]);

    if (multaRes.rows.length === 0) {
      return res.status(404).json({ error: 'Multa no encontrada' });
    }

    const autor = checkRes.rows[0];
    const multa = multaRes.rows[0];

    if (!puedeUsuarioEliminarMulta(autor, multa, comitesCatalogo)) {
      return res.status(403).json({
        error: 'Solo los usuarios pertenecientes al comité correspondiente pueden eliminar esta multa',
      });
    }

    const result = await pool.query(
      `DELETE FROM multa WHERE id_multa = $1 RETURNING *`,
      [id]
    );

    res.json({
      mensaje: 'Multa eliminada correctamente',
      multa: result.rows[0],
    });
  } catch (err) {
    console.error('Error al eliminar multa:', err);
    res.status(500).json({ error: 'Error al eliminar multa' });
  }
});

export default router;
